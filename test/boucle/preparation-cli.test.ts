import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
