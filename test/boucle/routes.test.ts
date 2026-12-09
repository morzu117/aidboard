import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { creer as creerBoucle } from '../../src/daemon/boucle/depot.js';
import type { Tentative } from '../../src/daemon/boucle/etat.js';
import type { AidPassage } from '../../src/shared/aid-passage.js';
import { passageDev, passageEscalade, passagePlan } from '../helpers/passages-boucle.js';
import { creerReglage } from '../../src/daemon/confirmations/reglage.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { seedTopic, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from './temoin-git.js';

const route = '/api/topics/tp_1/boucle';
let dossier: string;
let daemon: TestDaemon;

beforeEach(async () => {
  dossier = mkdtempSync(join(tmpdir(), 'aid-boucle-routes-'));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  const { clone } = makeOriginAndClone(dossier, { name: 'depot-fictif' });
  commitFile(clone, 'agent.yml', 'phases: [plan, dev, review]\n', 'Manifeste');
  sh(clone, 'push', '-q', 'origin', 'main');
  sh(clone, 'switch', '-qc', 'feat/s');
  const bin = join(import.meta.dirname, '../fixtures/bin-stream');
  vi.stubEnv('PATH', [bin, process.env.PATH].filter(Boolean).join(delimiter));
  // Le contrôle de la base distante attend un transport HTTPS.
  poserOrigineBoucle(clone);
  vi.stubEnv('PATH', poserTemoinGitBoucle(dossier, clone).chemin);
  daemon = await startTestDaemon(join(dossier, 'aid-home'));
  seedTopic(daemon.db);
  daemon.db.prepare('DELETE FROM agents').run();
  daemon.db.prepare('DELETE FROM runs').run();
  daemon.db.prepare('UPDATE workspaces SET root = ?, worktrees_dir = ?').run(clone, dossier);
  daemon.db.prepare('UPDATE topics SET worktree = ?').run(clone);
});

afterEach(async () => {
  try {
    await daemon?.d.stop();
  } finally {
    vi.unstubAllEnvs();
    if (dossier) rmSync(dossier, { recursive: true, force: true });
  }
});

test('GET boucle rend la projection vide pour un sujet connu', async () => {
  const resultat = await fetch(`http://127.0.0.1:${daemon.d.port}${route}`, {
    headers: daemon.headers,
  });
  expect(resultat.status).toBe(200);
  expect(await resultat.json()).toEqual({
    livraison: 'humain',
    phase: null,
    etapeCourante: null,
    historique: [],
    passages: [],
    plan: null,
    escalade: null,
    mesures: { tempsParEtapeMs: {}, interventionsHumaines: 0, redevs: 0 },
  });
}, 20_000);

test.each(['', '/go', '/reponse', '/arreter'])(
  'POST boucle%s est refusé quand la porte est armée et le PDA indisponible',
  async (suffixe) => {
    creerReglage(daemon.db).armer();
    const resultat = await fetch(`http://127.0.0.1:${daemon.d.port}${route}${suffixe}`, {
      method: 'POST',
      headers: { ...daemon.headers, 'content-type': 'application/json' },
      body: JSON.stringify(suffixe === '/reponse' ? { reponse: 'Texte' } : {}),
    });
    expect(resultat.status).toBe(409);
    if (suffixe === '') {
      expect(await resultat.json()).toMatchObject({ error: 'confirmation_impossible' });
    }
    expect(daemon.db.prepare('SELECT count(*) AS nombre FROM boucles').get()).toEqual({
      nombre: 0,
    });
  },
);

async function lireBoucle() {
  const reponse = await fetch(`http://127.0.0.1:${daemon.d.port}${route}`, {
    headers: daemon.headers,
  });
  expect(reponse.status).toBe(200);
  return reponse.json();
}

const tentative = {
  agentId: null,
  tentative: 1,
  issue: 'pass',
  echeance: null,
} as const;

function persisterBoucle(etapes: Tentative[], passagesEscalade?: AidPassage[]) {
  creerBoucle(daemon.db, {
    id: 'boucle-fictive',
    sujetId: 'tp_1',
    etat: {
      phase: 'livraison_prete',
      tete: passageDev.tete,
      acceptation: false,
      empreintePlan: null,
      redevCap: 1,
      redevs: 0,
      gate: null,
      revue: null,
      etapes,
      ...(passagesEscalade && {
        passagesEscalade,
        // Attente du GO, puis suspension du dev avant la réponse humaine.
        chronologie: {
          attentes: [
            [20, 30],
            [35, 40],
          ],
          fin: 60,
        },
      }),
    },
  });
}

test('GET boucle intercale une escalade avant les passages qui suivent la reprise', async () => {
  persisterBoucle(
    [
      { ...tentative, type: 'plan', debut: 10, fin: 20, passage: passagePlan },
      { ...tentative, type: 'dev', debut: 30, fin: 50, passage: passageDev },
      { ...tentative, type: 'gate', debut: 50, fin: 60 },
    ],
    [passageEscalade],
  );
  const vue = await lireBoucle();
  expect(vue).toMatchObject({
    historique: [{ passage: passagePlan }, { passage: passageDev }, { type: 'gate' }],
  });
  expect(vue.passages).toEqual([passagePlan, passageEscalade, passageDev]);
}, 20_000);

test('GET boucle rend une liste vide pour une boucle persistée sans enveloppe', async () => {
  persisterBoucle([{ ...tentative, type: 'plan', debut: 10, fin: 20 }]);
  const vue = await lireBoucle();
  expect(vue).toMatchObject({ phase: 'livraison_prete', historique: [{ type: 'plan' }] });
  expect(vue.passages).toEqual([]);
}, 20_000);

function lancerBoucle(corps?: Record<string, unknown>) {
  return daemon.d.app.inject({
    method: 'POST',
    url: route,
    headers: daemon.headers,
    ...(corps === undefined ? {} : { payload: corps }),
  });
}

test.each([
  ['sans corps', undefined],
  ['sans demande', {}],
  ['avec une clé inconnue', { exemple: true }],
] as const)('POST boucle conserve le lancement %s', async (_, corps) => {
  expect((await lancerBoucle(corps)).statusCode).toBe(200);
  const vue = await lireBoucle();
  expect(vue.phase).not.toBeNull();
  expect(vue.demande ?? null).toBeNull();
  expect(vue.empreinteDemande ?? null).toBeNull();
});

test.each([
  ['vide après trim', ' \t\n '],
  ['trop longue après trim', 'x'.repeat(4001)],
  ['numérique', 42],
  ['nulle', null],
  ['objet', { texte: 'Une note' }],
])('POST boucle refuse une demande %s sans créer de boucle', async (_, demande) => {
  const resultat = await lancerBoucle({ demande });
  expect.soft(resultat.statusCode).toBe(400);
  expect.soft(resultat.json()).toMatchObject({ erreur: 'demande_invalide' });
  expect(daemon.db.prepare('SELECT count(*) AS nombre FROM boucles').get()).toEqual({
    nombre: 0,
  });
});

test.each([1, 4000])('POST boucle accepte %i caractères après trim', async (longueur) => {
  const demande = 'é'.repeat(longueur);
  expect((await lancerBoucle({ demande: ` \n${demande}\t ` })).statusCode).toBe(200);
  expect((await lireBoucle()).demande).toBe(demande);
});

test('la demande et son SHA-256 restent lisibles après une tentative de remplacement et un redémarrage', async () => {
  const demande = 'Préciser le format de la note.';
  const empreinteDemande = createHash('sha256').update(demande).digest('hex');
  expect((await lancerBoucle({ demande })).statusCode).toBe(200);
  expect.soft(await lireBoucle()).toMatchObject({ demande, empreinteDemande });

  expect((await lancerBoucle({ demande: 'Une autre demande.' })).statusCode).toBe(409);
  expect.soft(await lireBoucle()).toMatchObject({ demande, empreinteDemande });

  await daemon.d.stop();
  daemon = await startTestDaemon(join(dossier, 'aid-home'));
  expect(await lireBoucle()).toMatchObject({ demande, empreinteDemande });
}, 20_000);
