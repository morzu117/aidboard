import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { issueRunToken } from '../../src/daemon/security.js';
import { seedTopic, startTestDaemon } from '../helpers/daemon.js';

test('74.3 : une session hors boucle peut écrire et relire son handoff en prose', async () => {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-handoff-hors-boucle-'));
  const url = '/api/memory/pages/aid/dev-handoff/s';
  const prose = '## Livraison fictive\nLa note fictive est prête.';
  try {
    const { d, db, headers } = await startTestDaemon(dossier);
    try {
      seedTopic(db);
      db.prepare("UPDATE workspaces SET namespace = 'aid' WHERE id = 'ws_1'").run();
      const authentification = {
        ...headers,
        authorization: `Bearer ${issueRunToken(d.auth, 'run_1')}`,
      };
      const ecriture = await d.app.inject({
        method: 'PUT',
        url,
        headers: authentification,
        payload: { text: prose },
      });
      expect(ecriture.statusCode).toBe(201);
      const lecture = await d.app.inject({ method: 'GET', url, headers: authentification });
      expect(lecture.statusCode).toBe(200);
      expect(lecture.json()).toMatchObject({ body: prose });
    } finally {
      await d.stop();
    }
  } finally {
    await rm(dossier, { recursive: true, force: true });
  }
}, 20_000);
