import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import type { ConversationEvent } from '../../src/shared/conversation.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from './temoin-git.js';

const sujet = 'tp_1';
const session = 'session-fictive';

let dossier: string;
let db: ReturnType<typeof openDb>;
let boucle: ServiceBoucle;

beforeEach(async () => {
  dossier = await mkdtemp(join(tmpdir(), 'aid-mesures-quotas-'));
  vi.stubEnv('AID_HOME', join(dossier, 'aid-home'));
  const { clone: depot } = makeOriginAndClone(dossier);
  commitFile(depot, 'agent.yml', 'project: { namespace: aid }\nphases: [plan, dev, review]\n');
  sh(depot, 'push', '-q', 'origin', 'main');
  poserOrigineBoucle(depot);
  vi.stubEnv('PATH', poserTemoinGitBoucle(dossier, depot).chemin);
  db = openDb(join(dossier, 'state.db'));
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('UPDATE topics SET worktree = ? WHERE id = ?').run(depot, sujet);
  const miroir = new MemoryMirror(join(dossier, 'memory'));
  vi.spyOn(miroir, 'scheduleCommit').mockImplementation(() => {});
  boucle = new ServiceBoucle({
    db,
    memory: new MemoryService({
      store: new MemoryStore(db),
      mirror: miroir,
      events: new EventStore(db),
      queue: new WorkspaceQueue(),
    }),
    agents: {
      lancer: async ({ genre, role }) => ({ genre, role, modele: 'fictif', sessionId: session }),
      ecrire: async () => {},
      arreter: async () => {},
    },
  });
});

afterEach(async () => {
  await boucle?.fermer();
  db?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dossier) await rm(dossier, { recursive: true, force: true });
});

type SignalQuota = Extract<ConversationEvent, { type: 'quota' }>;

function lireQuotasPlan() {
  const ligne = db.prepare("SELECT donnees FROM boucle_etapes WHERE type = 'plan'").get() as {
    donnees: string;
  };
  const etape = JSON.parse(ligne.donnees) as { mesures: { quotas: unknown } };
  return etape.mesures.quotas;
}

test.each<{ pilote: string; statut: SignalQuota['statut']; kind: string }>([
  { pilote: 'Codex', statut: 'rejected', kind: 'rate_limit_reached' },
  { pilote: 'Claude', statut: 'allowed_warning', kind: 'five_hour' },
])('$pilote compte une fois chaque échéance de quota dans une étape', async ({ statut, kind }) => {
  await boucle.lancer(sujet);
  const premiere = 2_000_000_123;
  const suivante = 2_000_000_456;

  for (const resetsAt of [premiere, premiere, suivante, premiere, suivante]) {
    await boucle.traiterEvenementAgent(session, { type: 'quota', statut, kind, resetsAt });
  }

  expect(lireQuotasPlan()).toStrictEqual({
    [statut]: { [kind]: { nombre: 2, resetsAt: suivante } },
  });
});
