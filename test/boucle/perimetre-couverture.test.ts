/// <reference types="vite/client" />
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commitFile, sh } from '../helpers/git.js';

type CouvrirDiff = (diff: string, perimetre: string[], cheminsAcceptation: string[]) => string[];

const modules = import.meta.glob<{ couvrirDiff: CouvrirDiff }>(
  '../../src/daemon/boucle/perimetre.ts',
);

test('contrôle les deux chemins du déplacement, les suppressions et les chemins d’acceptation', async () => {
  const depot = mkdtempSync(join(tmpdir(), 'aid-perimetre-git-'));
  try {
    sh(depot, 'init', '-q');
    for (const dossier of ['src', 'hors', 'test']) mkdirSync(join(depot, dossier));
    writeFileSync(join(depot, 'src', 'sortie.ts'), 'Contenu du fichier qui sort.\n');
    writeFileSync(join(depot, 'hors', 'entree.ts'), 'Contenu du fichier qui entre.\n');
    writeFileSync(join(depot, 'hors', 'supprime.ts'), 'Contenu du fichier supprimé.\n');
    sh(depot, 'add', '.');
    sh(depot, 'commit', '-qm', 'Plan approuvé');
    const go = sh(depot, 'rev-parse', 'HEAD');

    sh(depot, 'mv', 'src/sortie.ts', 'hors/sortie.ts');
    sh(depot, 'mv', 'hors/entree.ts', 'src/entree.ts');
    sh(depot, 'rm', '-q', 'hors/supprime.ts');
    commitFile(depot, 'test/note.test.ts', 'Test fictif.\n');
    const tete = sh(depot, 'rev-parse', 'HEAD');
    const diff = sh(depot, 'diff', '--name-status', '--no-renames', `${go}..${tete}`);

    expect(diff.split('\n').sort()).toEqual([
      'A\thors/sortie.ts',
      'A\tsrc/entree.ts',
      'A\ttest/note.test.ts',
      'D\thors/entree.ts',
      'D\thors/supprime.ts',
      'D\tsrc/sortie.ts',
    ]);
    const module = await modules['../../src/daemon/boucle/perimetre.ts']?.();
    expect(module?.couvrirDiff(diff, ['src/**'], ['test/']).sort()).toEqual([
      'hors/entree.ts',
      'hors/sortie.ts',
      'hors/supprime.ts',
    ]);
  } finally {
    rmSync(depot, { recursive: true, force: true });
  }
});
