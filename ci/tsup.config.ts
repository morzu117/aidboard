import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { lanceur: 'ci/entree-lanceur.ts', statut: 'ci/entree-statut.ts' },
  format: 'esm',
  target: 'node22',
  platform: 'node',
  outDir: 'dist-ci',
  outExtension: () => ({ js: '.mjs' }),
  clean: true,
  splitting: false,
});
