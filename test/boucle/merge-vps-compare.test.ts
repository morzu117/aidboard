import { describe, expect, test } from 'vitest';
import { analyserCompare } from '../../src/daemon/boucle/mergeur.js';

/*
 * 77.6.3a, re-dev 1 de la relecture du lab (tri-lab-254.md, D77.6-bj) : l'analyse de la sortie
 * de `gh api repos/<owner>/<repo>/compare/<main>...<tête>` est testée directement.
 *
 * Choix du testeur (nom qui engage le dev) : la fonction est
 *   `export function analyserCompare(sortie: string, main: string): boolean`
 * exportée de `src/daemon/boucle/mergeur.ts`. `sortie` est la sortie standard de `gh` telle que
 * `gh()` la rend (après `--jq`, rognée) ; `main` est le SHA du main relu. Elle rend `true` si et
 * seulement si la sortie est un objet JSON avec `behind_by === 0` (le nombre) et
 * `merge_base_commit.sha === main` (même casse) ; `false` pour tout le reste, sans lever.
 * `ascendanceConfirmee` l'emploie sur la sortie de `gh`.
 */

const main = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

describe('analyse de la sortie compare (D77.6-bj)', () => {
  test('D77.6-bj behind_by: 0 et merge_base_commit.sha = main : accepté', () => {
    expect(
      analyserCompare(JSON.stringify({ behind_by: 0, merge_base_commit: { sha: main } }), main),
    ).toBe(true);
  });

  test.each([
    ['sortie vide', ''],
    ['JSON invalide', '{"behind_by":0,'],
    ['JSON null', 'null'],
    ['un tableau', JSON.stringify([{ behind_by: 0, merge_base_commit: { sha: main } }])],
    [
      'behind_by: "0" (chaîne)',
      JSON.stringify({ behind_by: '0', merge_base_commit: { sha: main } }),
    ],
    ['behind_by absent', JSON.stringify({ merge_base_commit: { sha: main } })],
    ['behind_by: null', JSON.stringify({ behind_by: null, merge_base_commit: { sha: main } })],
    ['behind_by: 2', JSON.stringify({ behind_by: 2, merge_base_commit: { sha: main } })],
    [
      'SHA en majuscules',
      JSON.stringify({ behind_by: 0, merge_base_commit: { sha: main.toUpperCase() } }),
    ],
    ['merge_base_commit nul', JSON.stringify({ behind_by: 0, merge_base_commit: null })],
    [
      'merge_base_commit.sha nul (forme rendue par --jq)',
      JSON.stringify({ behind_by: 0, merge_base_commit: { sha: null } }),
    ],
    ['merge_base_commit absent', JSON.stringify({ behind_by: 0 })],
    [
      'merge_base_commit d’un autre commit',
      JSON.stringify({ behind_by: 0, merge_base_commit: { sha: 'e'.repeat(40) } }),
    ],
  ])('D77.6-bj %s : refusé', (_cas, sortie) => {
    expect(analyserCompare(sortie, main)).toBe(false);
  });
});
