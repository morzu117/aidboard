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

it('retourne une liste vide si le manifeste ne nomme aucun check', async () => {
  expect((await lireReglagesBoucle(depot, enregistrer('{}'))).checksAttendus).toEqual([]);
});

it('lit les noms et leur ordre au GO malgré un manifeste différent à la tête', async () => {
  const noms = ['contrat-cli', 'x'.repeat(100)];
  const go = enregistrer(`boucle: { checks_attendus: ${JSON.stringify(noms)} }`);
  enregistrer('boucle: { checks_attendus: [e2e] }');
  expect((await lireReglagesBoucle(depot, go)).checksAttendus).toEqual(noms);
});

it.each(
  [
    null,
    false,
    'nom-fictif',
    {},
    [],
    Array.from({ length: 21 }, (_, i) => `check-${i}`),
    ['doublon', 'doublon'],
    [42],
    [''],
    ['x'.repeat(101)],
    ['nom\ninterdit'],
    ['nom\u0085interdit'],
  ].map((valeur) => ({ valeur })),
)('refuse checks_attendus invalide (%j)', async ({ valeur }) => {
  const go = enregistrer(`boucle: { checks_attendus: ${JSON.stringify(valeur)} }`);
  await expect(lireReglagesBoucle(depot, go)).rejects.toThrow(
    /^boucle\.checks_attendus : liste de 1 à 20 noms distincts de 1 à 100 caractères sans contrôle attendue$/,
  );
});
