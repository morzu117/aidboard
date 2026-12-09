import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDb } from '../src/daemon/db.js';
import { StructuralService } from '../src/daemon/structural/service.js';
import { sh } from './helpers/git.js';

test('mémorise la tête avant init et sync, uniquement après succès, dans la base du daemon', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-index-commit-'));
  const racine = join(dossier, 'depot');
  const base = join(dossier, 'etat.db');
  const journal = openSync(join(dossier, 'index.log'), 'w');
  let db = openDb(base);
  try {
    mkdirSync(racine);
    sh(racine, 'init', '-q');
    sh(racine, 'commit', '-q', '--allow-empty', '-m', 'Initial');
    const initial = sh(racine, 'rev-parse', 'HEAD');
    vi.stubEnv('FAKE_CODEGRAPH_FIXTURES', dossier);
    vi.stubEnv('FAKE_CODEGRAPH_EXIT', '0');
    writeFileSync(join(dossier, 'status.json'), JSON.stringify({ initialized: true }));
    const creerService = () =>
      new StructuralService({
        engine: 'codegraph',
        bin: join(import.meta.dirname, 'fixtures/fake-codegraph.sh'),
        db,
      });
    let index = creerService();
    expect((await index.status(racine)).commit).toBeNull();
    const init = once(index.init(racine, journal), 'close');
    expect(await init).toEqual([0, null]);
    expect((await index.status(racine)).commit).toBe(initial);

    sh(racine, 'commit', '-q', '--allow-empty', '-m', 'Avant le sync');
    const avant = sh(racine, 'rev-parse', 'HEAD');
    const sync = once(index.sync(racine, journal), 'close');
    sh(racine, 'commit', '-q', '--allow-empty', '-m', 'Après le lancement');
    expect(await sync).toEqual([0, null]);
    expect((await index.status(racine)).commit).toBe(avant);

    vi.stubEnv('FAKE_CODEGRAPH_EXIT', '1');
    expect(await once(index.sync(racine, journal), 'close')).toEqual([1, null]);
    expect((await index.status(racine)).commit).toBe(avant);
    db.close();
    db = openDb(base);
    index = creerService();
    expect((await index.status(racine)).commit).toBe(avant);
    expect(sh(racine, 'ls-files')).toBe('');
  } finally {
    vi.unstubAllEnvs();
    db.close();
    closeSync(journal);
    rmSync(dossier, { recursive: true, force: true });
  }
});
