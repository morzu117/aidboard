import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { creerReglage } from '../../src/daemon/confirmations/reglage.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { resolvePaths } from '../../src/daemon/paths.js';
import { AgentManager } from '../../src/daemon/pty/manager.js';
import { createAuthState, issueRunToken } from '../../src/daemon/security.js';
import { buildServer } from '../../src/daemon/server.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, sh } from '../helpers/git.js';

const routeSuivant = '/api/boucle/suivant';
const routePreparation = '/api/boucle/preparation';
const routeLancement = '/api/topics/tp_1/boucle';
const vide = { sujetId: null, tentatives: 0, raisonArret: null, brouillon: null };
const premier = { ...vide, sujetId: 'tp_1' };
const second = { ...vide, sujetId: 'tp_2' };

const mesuresParDefaut = {
  enCours: false,
  tempsAgentMs: 0,
  budgetAgentMs: 1_800_000,
  mesures: [],
  dernierePreemptionMs: null,
};
const projectionVide = { ...vide, ...mesuresParDefaut };
const projectionPremier = { ...premier, ...mesuresParDefaut };
const projectionSecond = { ...second, ...mesuresParDefaut };

interface EtatPreparation {
  sujetId: string | null;
  tentatives: number;
  raisonArret: string | null;
  brouillon: string | null;
}

// Contrat du point 72.2, dont les méthodes sont encore à implémenter.
type ServiceAvecPreparation = ServiceBoucle & {
  designerSuivant(sujetId: string | null): Promise<EtatPreparation>;
  lirePreparation(): EtatPreparation;
};

let dossier: string;
let db: ReturnType<typeof openDb>;
let store: EventStore;
let service: ServiceAvecPreparation;
let app: Awaited<ReturnType<typeof buildServer>>;
let auth: ReturnType<typeof createAuthState>;
const config = structuredClone(DEFAULT_CONFIG);
config.structural.engine = 'off';

beforeEach(async () => {
  dossier = mkdtempSync(join(tmpdir(), 'aid-preparation-designation-'));
  vi.stubEnv('AID_HOME', dossier);
  sh(dossier, 'init', '-qb', 'main');
  commitFile(dossier, 'agent.yml', '{}\n');
  sh(dossier, 'switch', '-qc', 'feat/s');
  db = openDb(join(dossier, 'etat.db'));
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare("UPDATE workspaces SET root = ?, worktrees_dir = ? WHERE id = 'ws_1'").run(
    dossier,
    dossier,
  );
  db.prepare("UPDATE topics SET worktree = ? WHERE id = 'tp_1'").run(dossier);
  db.exec(`
    INSERT INTO topics
      SELECT 'tp_2', workspace_id, 'autre', 'Autre sujet', type, 'feat/autre', base,
             worktree, state, phase, index_state, created_at, updated_at, pr_number,
             pr_url, stash_ref
      FROM topics WHERE id = 'tp_1';
  `);
  store = new EventStore(db);
  const mirror = new MemoryMirror(join(dossier, 'memory'));
  vi.spyOn(mirror, 'scheduleCommit').mockImplementation(() => {});
  const memory = new MemoryService({
    store: new MemoryStore(db),
    mirror,
    events: store,
    queue: new WorkspaceQueue(),
  });
  service = new ServiceBoucle({
    db,
    memory,
    evenements: store,
    agents: {
      lancer: async ({ role, genre }) => ({
        sessionId: 'session-fictive',
        modele: 'fictif',
        role,
        genre,
      }),
      ecrire: async () => {},
      arreter: async () => {},
    },
  }) as ServiceAvecPreparation;

  auth = createAuthState();
  const paths = resolvePaths(dossier);
  const agents = new AgentManager({ db, store, config, auth, paths, port: () => 0 });
  vi.spyOn(agents, 'spawn').mockImplementation(() => {
    throw new Error('Le test utilise le lanceur injecté');
  });
  app = await buildServer({
    config,
    auth,
    db,
    store,
    agents,
    paths,
    memory,
    webRoot: null,
    boucle: service,
  });
});

afterEach(async () => {
  try {
    await app?.close();
  } finally {
    db?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dossier) rmSync(dossier, { recursive: true, force: true });
  }
});

function requete(method: 'GET' | 'POST', url: string, payload?: object, jeton = auth.adminToken) {
  return app.inject({
    method,
    url,
    headers: { host: `127.0.0.1:${config.port}`, authorization: `Bearer ${jeton}` },
    payload,
  });
}

async function lire() {
  const reponse = await requete('GET', routePreparation);
  expect(reponse.statusCode).toBe(200);
  return reponse.json();
}

async function designer(sujetId: string | null) {
  const reponse = await requete('POST', routeSuivant, { sujetId });
  expect(reponse.statusCode).toBe(200);
  return reponse.json();
}

function changerEtat(sujetId: string, state: 'review' | 'active') {
  store.append({
    source: 'daemon',
    type: 'topic.state',
    workspaceId: 'ws_1',
    topicId: sujetId,
    data: { state },
  });
}

function insererBoucle(phase: string) {
  db.prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)').run(
    'boucle-exemple',
    'tp_2',
    phase,
    'a'.repeat(40),
    '{}',
  );
}

it('désigne, remplace et retire le sujet suivant dans le service', async () => {
  expect(service.lirePreparation).toBeTypeOf('function');
  expect(service.designerSuivant).toBeTypeOf('function');
  expect(service.lirePreparation()).toEqual(projectionVide);
  expect(await service.designerSuivant('tp_1')).toEqual(premier);
  expect(await service.designerSuivant('tp_2')).toEqual(second);
  expect(service.lirePreparation()).toEqual(projectionSecond);
  expect(await service.designerSuivant(null)).toEqual(vide);
  expect(service.lirePreparation()).toEqual(projectionVide);
});

it('désigne, remplace et retire par HTTP même lorsque la porte est armée', async () => {
  expect(await lire()).toEqual(projectionVide);
  creerReglage(db).armer();
  expect(await designer('tp_1')).toEqual(premier);
  expect(await lire()).toEqual(projectionPremier);
  expect(await designer('tp_2')).toEqual(second);
  expect(await lire()).toEqual(projectionSecond);
  expect(await designer(null)).toEqual(vide);
  expect(await lire()).toEqual(projectionVide);
});

it.each(['tp_2', null])(
  'refuse la mutation %s au principal de run comme le lancement',
  async (sujetId) => {
    await designer('tp_1');
    const jeton = issueRunToken(auth, 'run_1');
    const lancement = await requete('POST', routeLancement, {}, jeton);
    expect(lancement.statusCode).toBe(403);
    const refus = await requete('POST', routeSuivant, { sujetId }, jeton);
    expect(refus.statusCode).toBe(403);
    expect(await lire()).toEqual(projectionPremier);
  },
);

it.each([
  ['tp_absent', 404, 'sujet_inconnu'],
  ['tp_2', 409, 'sujet_non_actif'],
  ['tp_2', 409, 'boucle_non_terminale'],
])(
  'refuse %s avec HTTP %s et la raison %s, en conservant la désignation',
  async (sujetId, statut, raison) => {
    if (raison === 'sujet_non_actif') changerEtat('tp_2', 'review');
    if (raison === 'boucle_non_terminale') insererBoucle('attente_go');

    await designer('tp_1');
    const reponse = await requete('POST', routeSuivant, { sujetId });
    expect(reponse.statusCode).toBe(statut);
    expect(reponse.json()).toMatchObject({ error: raison });
    expect(await lire()).toEqual(projectionPremier);
  },
);

it.each(['arretee', 'livraison_prete', 'mergee'])(
  'accepte un sujet dont la boucle est %s',
  async (phase) => {
    insererBoucle(phase);
    expect(await designer('tp_2')).toEqual(second);
  },
);

it('retire la désignation au lancement de la boucle du sujet', async () => {
  expect(await designer('tp_1')).toEqual(premier);
  const lancement = await requete('POST', routeLancement, {});
  expect(lancement.statusCode).toBe(200);
  expect(lancement.json()).toMatchObject({ phase: 'plan' });
  expect(await lire()).toEqual(projectionVide);
});

it('conserve la désignation au lancement de la boucle d’un autre sujet', async () => {
  expect(await designer('tp_2')).toEqual(second);
  const lancement = await requete('POST', routeLancement, {});
  expect(lancement.statusCode).toBe(200);
  expect(lancement.json()).toMatchObject({ phase: 'plan' });
  expect(await lire()).toEqual(projectionSecond);
});

it('retire la désignation au changement d’état du sujet, même s’il redevient actif', async () => {
  expect(await designer('tp_1')).toEqual(premier);
  changerEtat('tp_2', 'review');
  expect(await lire()).toEqual(projectionPremier);
  changerEtat('tp_1', 'review');
  expect(await lire()).toEqual(projectionVide);
  changerEtat('tp_1', 'active');
  expect(await lire()).toEqual(projectionVide);

  expect(await designer('tp_1')).toEqual(premier);
  changerEtat('tp_1', 'review');
  changerEtat('tp_1', 'active');
  expect(await lire()).toEqual(projectionVide);
});

it('relit le brouillon, la raison et le nombre de tentatives enregistrés', async () => {
  await designer('tp_1');
  const brouillon = '# Plan fictif\n\nUne proposition.';
  db.prepare(
    `
    UPDATE boucle_preparation
    SET tentatives = ?, brouillon = ?, tete_base = ?, raison_arret = ?
    WHERE sujet_id = ?
  `,
  ).run(2, brouillon, 'a'.repeat(40), 'quota_inconnu', 'tp_1');
  expect(await lire()).toEqual({
    ...projectionPremier,
    tentatives: 2,
    brouillon,
    raisonArret: 'quota_inconnu',
  });

  expect(await designer('tp_2')).toEqual(second);
  expect(await lire()).toEqual(projectionSecond);
});
