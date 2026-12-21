import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, expectTypeOf, it } from 'vitest';
import * as schema from '../../ci/verdict-depot-schema.js';
import * as depot from '../../ci/verdict-depot.js';

const racine = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MODULE = join(racine, 'ci/verdict-depot-schema.ts');
const INTERDITS = ['ci/superviseur.ts', 'ci/resultat-depot.ts'];

/** Les spécificateurs importés ou réexportés par un fichier source, statiques et dynamiques. */
function imports(fichier: string): string[] {
  const texte = readFileSync(fichier, 'utf8');
  const motifs = [
    /\b(?:import|export)\s[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return motifs.flatMap((motif) => [...texte.matchAll(motif)].map(([, specifiant]) => specifiant!));
}

/** Les fichiers du dépôt atteints depuis `depart` en suivant les imports relatifs. */
function fermeture(depart: string): string[] {
  const vus = new Set<string>();
  const pile = [depart];
  while (pile.length) {
    const fichier = pile.pop()!;
    if (vus.has(fichier)) continue;
    vus.add(fichier);
    for (const specifiant of imports(fichier)) {
      if (!specifiant.startsWith('.')) continue;
      const cible = resolve(dirname(fichier), specifiant.replace(/\.js$/, '.ts'));
      expect(existsSync(cible), `${relative(racine, fichier)} importe ${specifiant}`).toBe(true);
      pile.push(cible);
    }
  }
  return [...vus].map((fichier) => relative(racine, fichier));
}

it('le module de schéma ne tire ni superviseur.ts ni resultat-depot.ts, même indirectement', () => {
  const atteints = fermeture(MODULE);
  expect(atteints).toContain('ci/verdict-depot-schema.ts');
  for (const interdit of INTERDITS) expect(atteints).not.toContain(interdit);
});

it('le module de schéma n’importe pas ci/verdict-depot.ts', () => {
  expect(fermeture(MODULE)).not.toContain('ci/verdict-depot.ts');
});

it('ci/verdict-depot.ts réexporte les mêmes valeurs', () => {
  expect(schema.JUGE_PAR).toBe('aid-ci-locale-morzu');
  expect(depot.JUGE_PAR).toBe(schema.JUGE_PAR);
  expect(schema.validerVerdictDepot).toBeTypeOf('function');
  expect(depot.validerVerdictDepot).toBe(schema.validerVerdictDepot);
});

it('ci/verdict-depot.ts réexporte les mêmes types', () => {
  expectTypeOf<depot.VerdictDepot>().toEqualTypeOf<schema.VerdictDepot>();
  expectTypeOf<depot.JobVerdict>().toEqualTypeOf<schema.JobVerdict>();
  expectTypeOf<depot.ConclusionVerdict>().toEqualTypeOf<schema.ConclusionVerdict>();
  expectTypeOf<schema.ConclusionVerdict>().toEqualTypeOf<
    'success' | 'failure' | 'action_required'
  >();
});

it('le validateur du module de schéma juge comme avant', () => {
  expect(schema.validerVerdictDepot({ schema: 'aid-ci-verdict/1' })).toBeNull();
  expect(schema.validerVerdictDepot(null)).toBeNull();
});
