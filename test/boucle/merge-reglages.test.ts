import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lireReglagesBoucle } from '../../src/daemon/boucle/reglages.js';
import { commitFile, sh } from '../helpers/git.js';

let depot: string;

beforeEach(() => {
  depot = mkdtempSync(join(tmpdir(), 'aid-merge-reglages-'));
  sh(depot, 'init', '-q');
});

afterEach(() => rmSync(depot, { recursive: true, force: true }));

function enregistrer(manifeste: string) {
  commitFile(depot, 'agent.yml', manifeste);
  return sh(depot, 'rev-parse', 'HEAD');
}

it.each(['{}', 'boucle: { livraison: inconnue }'])(
  'applique les réglages de merge par défaut pour %s',
  async (manifeste) => {
    expect(await lireReglagesBoucle(depot, enregistrer(manifeste))).toMatchObject({
      livraison: 'humain',
      strategieMerge: 'merge',
      delais: { merge: 10, ci: 60 },
    });
  },
);

it('lit le mode, la stratégie et les délais au GO malgré un autre HEAD et un worktree modifié', async () => {
  const go = enregistrer(
    'boucle: { livraison: preuves, strategie_merge: squash, delais: { merge: 0, ci: 23 } }',
  );
  enregistrer(
    'boucle: { livraison: humain, strategie_merge: merge, delais: { merge: 9, ci: 45 } }',
  );
  writeFileSync(
    join(depot, 'agent.yml'),
    'boucle: { livraison: humain, strategie_merge: rebase, delais: { merge: 7, ci: 50 } }',
  );
  expect(await lireReglagesBoucle(depot, go)).toMatchObject({
    livraison: 'preuves',
    strategieMerge: 'squash',
    delais: { merge: 0, ci: 23 },
  });
});

it('refuse la stratégie rebase', async () => {
  const go = enregistrer('boucle: { livraison: preuves, strategie_merge: rebase }');
  await expect(lireReglagesBoucle(depot, go)).rejects.toThrow(/rebase/);
});
