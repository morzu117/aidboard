import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { creer } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle, Tentative } from '../../src/daemon/boucle/etat.js';
import { seedTopic, startTestDaemon, type TestDaemon } from '../helpers/daemon.js';

const sujet = 'tp_1';
const inconnu = 'tp_inconnu';
const cli = join(import.meta.dirname, '../../dist/cli/aid.js');
const tete = 'a'.repeat(40);
const etatsVides = { livrees: 0, arretees: 0, escalades: 0 };
let home: string;
let daemon: TestDaemon | undefined;

const compteur = (somme: number, inconnues = 0) => ({ somme, inconnues });
const quotas = { allowed_warning: { five_hour: { nombre: 1, resetsAt: 2_000_000_002 } } };

function etape(type: Tentative['type'], debut: number, dureeMs: number, entree: number) {
  return {
    type,
    tentative: 1,
    agentId: null,
    debut,
    fin: debut + dureeMs,
    echeance: null,
    teteDepart: tete,
    teteArrivee: tete,
    issue: 'pass' as const,
    mesures: {
      dureeMs,
      tours: 1,
      tempsActifMs: { cli: dureeMs, daemon: null },
      jetons: {
        inputTokens: compteur(entree),
        outputTokens: compteur(13),
        cacheReadInputTokens: compteur(7),
        cacheWriteInputTokens: compteur(5),
      },
      coutUsd: compteur(0.25),
      quotas,
    },
  };
}

function enregistrer(id: string, phase: EtatBoucle['phase'], etapes: Tentative[], sujetId = sujet) {
  creer(daemon!.db, {
    id,
    sujetId,
    etat: {
      phase,
      tete,
      acceptation: false,
      redevCap: 1,
      redevs: 0,
      empreintePlan: null,
      gate: phase === 'livraison_prete' ? { tete, issue: 'pass' } : null,
      revue: phase === 'livraison_prete' ? { tete, issue: 'pass' } : null,
      etapes,
    },
  });
}

function lire(id = sujet, authentifie = true, suffixe = '/mesures') {
  return fetch(`http://127.0.0.1:${daemon!.d.port}/api/topics/${id}/boucle${suffixe}`, {
    headers: authentifie ? daemon!.headers : undefined,
  });
}

function commande(id: string, ...options: string[]) {
  return new Promise<{ code: number | string; sortie: string; erreur: string }>((resoudre) => {
    execFile(
      process.execPath,
      [cli, 'boucle', 'mesures', id, ...options],
      {
        env: {
          ...process.env,
          HOME: home,
          AID_HOME: home,
          AID_URL: `http://127.0.0.1:${daemon!.d.port}`,
          AID_TOKEN: daemon!.d.auth.adminToken,
          AID_NO_BROWSER: '1',
        },
        timeout: 10_000,
      },
      (erreur, sortie, stderr) =>
        resoudre({ code: erreur ? (erreur.code ?? 1) : 0, sortie, erreur: stderr }),
    );
  });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'aid-mesures-sujet-'));
  vi.stubEnv('HOME', home);
  daemon = await startTestDaemon(home);
  seedTopic(daemon.db);
});

afterEach(async () => {
  try {
    await daemon?.d.stop();
  } finally {
    daemon = undefined;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

describe('GET /api/topics/:id/boucle/mesures', () => {
  test('additionne les boucles du sujet, compte leurs états et détaille leurs étapes', async () => {
    const plan = etape('plan', 100, 100, 41);
    const dev = etape('dev', 200, 200, 61);
    const arret = etape('plan', 500, 300, 81);
    const escalade = etape('plan', 900, 400, 101);
    enregistrer('b_livree', 'livraison_prete', [plan, dev]);
    enregistrer('b_arretee', 'arretee', [arret]);
    enregistrer('b_escalade', 'escalade', [escalade]);
    daemon!.db
      .prepare(
        `INSERT INTO topics (id, workspace_id, slug, title, type, branch, base, worktree, state, index_state, created_at, updated_at)
      SELECT 'tp_autre', workspace_id, 'autre', 'Autre sujet fictif', type, 'feat/autre', base,
        worktree, state, index_state, created_at, updated_at FROM topics WHERE id = ?`,
      )
      .run(sujet);
    enregistrer('b_autre', 'arretee', [etape('plan', 100, 500, 997)], 'tp_autre');

    const resultat = await lire();
    expect(resultat.status).toBe(200);
    const mesures = await resultat.json();
    expect(mesures).toMatchObject({
      cumul: {
        tours: compteur(4),
        tempsMachineMs: compteur(1000),
        tempsActifMs: { cli: compteur(1000) },
        jetons: {
          inputTokens: compteur(284),
          outputTokens: compteur(52),
          cacheReadInputTokens: compteur(28),
          cacheWriteInputTokens: compteur(20),
        },
        coutUsd: compteur(1),
        quotas: { allowed_warning: { five_hour: { nombre: 4, resetsAt: 2_000_000_002 } } },
      },
      etats: { livrees: 1, arretees: 1, escalades: 1 },
    });
    expect(mesures.boucles).toHaveLength(3);
    expect(mesures.boucles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'b_livree',
          phase: 'livraison_prete',
          mesures: expect.objectContaining({ tempsMachineMs: 300 }),
          etapes: [plan, dev].map(({ type, tentative, mesures }) =>
            expect.objectContaining({ type, tentative, mesures }),
          ),
        }),
        expect.objectContaining({
          id: 'b_arretee',
          phase: 'arretee',
          etapes: [expect.objectContaining({ type: arret.type, mesures: arret.mesures })],
        }),
        expect.objectContaining({
          id: 'b_escalade',
          phase: 'escalade',
          etapes: [expect.objectContaining({ type: escalade.type, mesures: escalade.mesures })],
        }),
      ]),
    );
  });

  test('un champ de jetons inconnu conserve la valeur connue de l’autre boucle', async () => {
    const connue = etape('plan', 100, 200, 41);
    const base = etape('plan', 400, 200, 61);
    const partielle = {
      ...base,
      mesures: {
        ...base.mesures,
        jetons: {
          ...base.mesures.jetons,
          inputTokens: null,
          cacheReadInputTokens: compteur(0, 1),
        },
      },
    };
    enregistrer('b_connue', 'arretee', [connue]);
    enregistrer('b_partielle', 'arretee', [partielle]);
    const resultat = await lire();
    expect(resultat.status).toBe(200);
    expect(await resultat.json()).toMatchObject({
      cumul: {
        jetons: {
          inputTokens: compteur(41, 1),
          cacheReadInputTokens: compteur(7, 1),
          outputTokens: compteur(26),
        },
      },
    });
  });

  test('un sujet sans boucle renvoie un cumul vide', async () => {
    const resultat = await lire();
    expect(resultat.status).toBe(200);
    expect(await resultat.json()).toEqual({ cumul: {}, etats: etatsVides, boucles: [] });
  });

  test('un sujet inconnu renvoie une erreur de sujet', async () => {
    const resultat = await lire(inconnu);
    expect(resultat.status).toBe(404);
    expect(await resultat.json()).toMatchObject({ error: expect.stringMatching(/sujet inconnu/i) });
  });

  test('la route exige la même authentification que la lecture de la boucle', async () => {
    const boucle = await lire(sujet, false, '');
    expect(boucle.status).toBe(401);
    const resultat = await lire(sujet, false);
    expect(resultat.status).toBe(boucle.status);
    expect(await resultat.text()).toBe(await boucle.text());
    expect((await lire()).status).toBe(200);
  });
});

describe('aid boucle mesures', () => {
  test('affiche le cumul des deux boucles et le détail de leurs étapes', async () => {
    enregistrer('b_plan', 'arretee', [etape('plan', 100, 200, 41)]);
    enregistrer('b_dev', 'livraison_prete', [etape('dev', 400, 300, 61)]);
    const resultat = await commande(sujet);
    expect(resultat.code, resultat.erreur).toBe(0);
    expect(resultat.sortie).toMatch(/ce sujet/i);
    expect(resultat.sortie).toMatch(/\b102\b/);
    expect(resultat.sortie).toMatch(/\bplan\b/i);
    expect(resultat.sortie).toMatch(/\b41\b/);
    expect(resultat.sortie).toMatch(/\bdev\b/i);
    expect(resultat.sortie).toMatch(/\b61\b/);
  });

  test('--json rend la même projection que l’API', async () => {
    enregistrer('b_livree', 'livraison_prete', [etape('plan', 100, 200, 41)]);
    const resultat = await commande(sujet, '--json');
    expect(resultat.code).toBe(0);
    const api = await lire();
    expect(api.status).toBe(200);
    expect(JSON.parse(resultat.sortie)).toEqual(await api.json());
  });

  test('un sujet inconnu produit un code non nul et un message clair', async () => {
    const resultat = await commande(inconnu);
    expect(resultat.code).not.toBe(0);
    expect(resultat.erreur).toMatch(/sujet[^\n]*(?:inconnu|introuvable|n.existe pas)/i);
  });
});
