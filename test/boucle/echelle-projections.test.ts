import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';
import { creer } from '../../src/daemon/boucle/depot.js';
import type { Tentative } from '../../src/daemon/boucle/etat.js';
import { seedTopic, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';

const sujet = 'tp_1';
const tete = 'a'.repeat(40);
const selection = { rang: 2, fournisseur: 'codex', modele: 'modele-demande' } as const;
const dev = {
  type: 'dev',
  tentative: 3,
  agentId: 'dev-fictif',
  debut: 10,
  fin: 20,
  echeance: null,
  issue: 'pass',
  echelle: selection,
  modeleServi: 'modele-servi',
} satisfies Tentative & { echelle: typeof selection };
const revue = {
  type: 'revue',
  tentative: 1,
  agentId: 'revue-fictive',
  debut: 20,
  echeance: null,
  issue: null,
  echelle: null,
} satisfies Tentative & { echelle: null };

let home: string;
let daemon: TestDaemon | undefined;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'aid-echelle-projections-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', home);
  daemon = await startTestDaemon(home);
  seedTopic(daemon.db);
  creer(daemon.db, {
    id: 'boucle-fictive',
    sujetId: sujet,
    etat: {
      phase: 'revue',
      tete,
      acceptation: false,
      redevCap: 1,
      redevs: 2,
      empreintePlan: null,
      gate: { tete, issue: 'pass' },
      revue: null,
      etapes: [dev, revue],
    },
  });
});

afterEach(async () => {
  try {
    await daemon?.d.stop();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

test('la mesure du sujet expose le modèle servi et l’échelon distinct du modèle demandé', async () => {
  const reponse = await daemon!.d.app.inject({
    url: `/api/topics/${sujet}/boucle/mesures`,
    headers: daemon!.headers,
  });
  expect(reponse.statusCode).toBe(200);
  expect(reponse.json()).toMatchObject({
    boucles: [
      {
        etapes: [
          { type: 'dev', tentative: 3, echelle: selection, modeleServi: 'modele-servi' },
          { type: 'revue', tentative: 1, echelle: null },
        ],
      },
    ],
  });
});

test('statut --json donne la même vue des échelons que le daemon', async () => {
  vi.stubEnv('AID_URL', `http://127.0.0.1:${daemon!.d.port}`);
  vi.stubEnv('AID_TOKEN', daemon!.d.auth.adminToken);
  const sortie = vi.spyOn(console, 'log').mockImplementation(() => {});
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await runBoucle(['statut', sujet, '--json']), 'La commande statut doit réussir').toBe(0);
  expect(erreur).not.toHaveBeenCalled();
  expect(sortie).toHaveBeenCalledTimes(1);
  const reponse = await daemon!.d.app.inject({
    url: `/api/topics/${sujet}/boucle`,
    headers: daemon!.headers,
  });
  expect(reponse.statusCode).toBe(200);
  const json = JSON.parse(sortie.mock.calls[0]![0] as string);
  expect(json).toEqual(reponse.json());
  expect(json).toMatchObject({
    etapeCourante: { type: 'revue', echelle: null },
    historique: [{ type: 'dev', echelle: selection, modeleServi: 'modele-servi' }],
  });
});
