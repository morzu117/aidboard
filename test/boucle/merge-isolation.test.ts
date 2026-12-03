import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone } from '../helpers/git.js';

it('expose le mode humain dès le lancement si les preuves ont été demandées sans isolation', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-merge-isolation-'));
  try {
    const { clone } = makeOriginAndClone(dossier, { local: true });
    commitFile(clone, 'agent.yml', 'boucle: { livraison: preuves }');
    const db = openDb(join(dossier, 'etat.db'));
    try {
      seedTopic(db);
      db.prepare('DELETE FROM agents').run();
      db.prepare('DELETE FROM runs').run();
      db.prepare('UPDATE workspaces SET root = ?, worktrees_dir = ?').run(clone, dossier);
      db.prepare("UPDATE topics SET worktree = ? WHERE id = 'tp_1'").run(clone);

      const service = new ServiceBoucle({
        db,
        memory: new MemoryService({
          store: new MemoryStore(db),
          mirror: new MemoryMirror(join(dossier, 'memoire')),
          events: new EventStore(db),
          queue: new WorkspaceQueue(),
        }),
        agents: {
          lancer: vi.fn(async ({ genre, role }) => ({
            sessionId: 'session-fictive',
            modele: 'modele-fictif',
            genre,
            role,
          })),
          ecrire: vi.fn(async () => {}),
          arreter: vi.fn(async () => {}),
        },
        isolationGate: () => undefined,
      });

      await service.lancer('tp_1');
      expect(service.lire('tp_1')).toMatchObject({ phase: 'plan', livraison: 'humain' });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
