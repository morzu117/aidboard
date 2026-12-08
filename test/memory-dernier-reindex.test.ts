import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../src/daemon/actions/queue.js';
import { openDb } from '../src/daemon/db.js';
import { EventStore } from '../src/daemon/events/store.js';
import { MemoryMirror } from '../src/daemon/memory/mirror.js';
import { MemoryService } from '../src/daemon/memory/service.js';
import { MemoryStore } from '../src/daemon/memory/store.js';

test('date la fin du réindex réussi et conserve cette date après un échec et un redémarrage', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-date-reindex-'));
  const fichier = join(dossier, 'etat.db');
  let db = openDb(fichier);
  const miroir = new MemoryMirror(join(dossier, 'memory'));
  const creerService = () =>
    new MemoryService({
      mirror: miroir,
      store: new MemoryStore(db),
      events: new EventStore(db),
      queue: new WorkspaceQueue(),
    });
  try {
    await miroir.init();
    let memoire = creerService();
    expect((await memoire.health()).dernierReindex).toBeNull();
    const justeAvantLaFin = new Date('2026-01-24T12:00:00.000Z');
    const dateFin = new Date('2026-01-24T12:01:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(justeAvantLaFin);
    const lecture = vi.spyOn(miroir, 'readAll').mockImplementation(async function* () {
      yield { slug: 'exemple/carnet', text: 'Observations.' };
      vi.setSystemTime(dateFin);
    });
    await expect(memoire.reindex()).resolves.toEqual({ pages: 1 });
    expect((await memoire.health()).dernierReindex).toBe(dateFin.toISOString());

    lecture.mockImplementation(() => {
      throw new Error('Lecture interrompue');
    });
    vi.setSystemTime(new Date('2026-01-24T12:02:00.000Z'));
    await expect(memoire.reindex()).rejects.toThrow('Lecture interrompue');
    db.close();
    db = openDb(fichier);
    memoire = creerService();
    expect((await memoire.health()).dernierReindex).toBe(dateFin.toISOString());
    expect(await memoire.health('reindex')).toEqual({ dernierReindex: dateFin.toISOString() });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    db.close();
    rmSync(dossier, { recursive: true, force: true });
  }
});
