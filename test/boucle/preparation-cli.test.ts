import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';

const url = 'https://example.com';
const routeSuivant = url + '/api/boucle/suivant';
const routePreparation = url + '/api/boucle/preparation';
const vide = { sujetId: null, tentatives: 0, raisonArret: null, brouillon: null };
const etat = {
  sujetId: 'tp_1',
  tentatives: 2,
  raisonArret: 'quota_inconnu',
  brouillon: '# Plan fictif\n\nUne proposition.',
};

beforeEach(() => {
  vi.stubEnv('AID_URL', url);
  vi.stubEnv('AID_TOKEN', 'jeton-fictif');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function repondre(corps: object, status = 200) {
  const appel = vi.fn(() => Promise.resolve(Response.json(corps, { status })));
  vi.stubGlobal('fetch', appel);
  const sortie = vi.spyOn(console, 'log').mockImplementation(() => {});
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { appel, sortie, erreur };
}

it.each([
  { argumentsCli: ['tp_1'], sujetId: 'tp_1' },
  { argumentsCli: ['--aucun'], sujetId: null },
])(
  'suivant $argumentsCli transmet la désignation ou son retrait',
  async ({ argumentsCli, sujetId }) => {
    const { appel } = repondre({ ...vide, sujetId });
    expect(await runBoucle(['suivant', ...argumentsCli])).toBe(0);
    expect(appel).toHaveBeenCalledExactlyOnceWith(
      routeSuivant,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ sujetId }) }),
    );
  },
);

it('suivant restitue le refus nommé du daemon', async () => {
  const { appel, erreur } = repondre({ error: 'sujet_non_actif' }, 409);
  expect(await runBoucle(['suivant', 'tp_1'])).not.toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    routeSuivant,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ sujetId: 'tp_1' }) }),
  );
  expect(erreur.mock.calls.flat().join('\n')).toContain('sujet_non_actif');
});

it.each([vide, { ...etat, champSupplementaire: { valeur: 7 } }])(
  'preparation --json relaie le corps de la réponse avec sujet $sujetId',
  async (corps) => {
    const { appel, sortie } = repondre(corps);
    expect(await runBoucle(['preparation', '--json'])).toBe(0);
    expect(appel).toHaveBeenCalledExactlyOnceWith(
      routePreparation,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(sortie.mock.calls.flat().join('\n'))).toEqual(corps);
  },
);

it('preparation affiche le sujet, les tentatives, la raison et le brouillon', async () => {
  const { appel, sortie } = repondre(etat);
  expect(await runBoucle(['preparation'])).toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    routePreparation,
    expect.objectContaining({ method: 'GET' }),
  );
  const texte = sortie.mock.calls.flat().join('\n');
  expect(texte).toContain(etat.sujetId);
  expect(texte).toMatch(/\b2\b/);
  expect(texte).toContain(etat.raisonArret);
  expect(texte).toContain(etat.brouillon);
});

const routeLancer = url + '/api/topics/tp_1/boucle';
const demande = 'Préciser le format de la note.';

it('lancer --demande transmet le texte au daemon', async () => {
  const { appel } = repondre({ phase: 'plan' });
  expect(await runBoucle(['lancer', 'tp_1', '--demande', demande])).toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    routeLancer,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ demande }) }),
  );
});

function fichierDemande(texte?: string) {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-demande-cli-'));
  onTestFinished(() => rmSync(dossier, { recursive: true, force: true }));
  const fichier = join(dossier, 'demande.txt');
  if (texte !== undefined) writeFileSync(fichier, texte);
  return fichier;
}

it('lancer --demande-fichier transmet le contenu UTF-8 au daemon', async () => {
  const { appel } = repondre({ phase: 'plan' });
  const fichier = fichierDemande(demande);
  expect(await runBoucle(['lancer', 'tp_1', '--demande-fichier', fichier])).toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    routeLancer,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ demande }) }),
  );
});

it('lancer refuse les deux options ensemble sans appeler le daemon', async () => {
  const { appel, erreur } = repondre({});
  const fichier = fichierDemande(demande);
  expect(
    await runBoucle(['lancer', 'tp_1', '--demande', demande, '--demande-fichier', fichier]),
  ).not.toBe(0);
  expect(appel).not.toHaveBeenCalled();
  const diagnostic = erreur.mock.calls.flat().join('\n');
  expect(diagnostic).toContain('--demande');
  expect(diagnostic).toContain('--demande-fichier');
  expect(diagnostic).toMatch(/usage|incompatibl|mutuellement|ensemble|exclus|choisi|une seule/i);
});

it.each([
  ['absent', undefined, /introuvable|absent|inexistant|ENOENT/i],
  ['trop long', 'x'.repeat(4001), /trop long|4[\s\u00a0\u202f]?000/i],
] as const)('lancer refuse un fichier %s sans appeler le daemon', async (_, texte, diagnostic) => {
  const { appel, erreur } = repondre({});
  const fichier = fichierDemande(texte);
  expect(await runBoucle(['lancer', 'tp_1', '--demande-fichier', fichier])).not.toBe(0);
  expect(appel).not.toHaveBeenCalled();
  expect(erreur.mock.calls.flat().join('\n')).toMatch(diagnostic);
});
