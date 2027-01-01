import { describe, expect, test } from 'vitest';
import { conditionsMerge, type FaitsMerge } from '../../src/daemon/boucle/conditions-merge.js';

/*
 * 77.6.3a, conditions pures en mode vps (D77.6-n, D77.6-o, §7 « Ruleset »).
 *
 * Choix du testeur :
 * - `sources` en mode vps : la condition reste dans la liste (les 15 noms, la preuve
 *   aid-preuve/1 et l'écran ne changent pas), avec le fait `{ source: 'vps' }` : vraie, sans
 *   raison ni check, quels que soient les checksAttendus.
 * - `protection` en garde ruleset : le fait `{ garde: 'ruleset', regles, required_approving_review_count }`,
 *   `regles` = les types des règles actives de `rules/branches/<base>`, et
 *   `required_approving_review_count` = celui de la règle `pull_request` (null sans elle). Vraie si
 *   et seulement si `regles` contient deletion, non_fast_forward et pull_request. Le nombre
 *   d'approbations est persisté, jamais exigé.
 * - Le fait `{ strict }` du mode gh est évalué comme aujourd'hui.
 */

const tete = 'a'.repeat(40);
const base = 'd'.repeat(40);
const TROIS = ['deletion', 'non_fast_forward', 'pull_request'] as const;

type Protection = FaitsMerge['protection'];
type Sources = FaitsMerge['sources'];

function faits(protection: Protection, sources: Sources = { source: 'vps' }): FaitsMerge {
  return {
    tete,
    livraison: { phase: 'livraison_prete', categories: [], planIntact: true },
    gate: { tete, issue: 'pass' },
    acceptation: { ok: true, points: ['77.6'] },
    revue: { tete, verdicts: ['pass'], findings: [] },
    fournisseurs: { dev: 'claude-modele-fictif', revue: 'codex-modele-fictif' },
    perimetre: { chemins: ['src/note.ts'], motifs: ['src/**'] },
    controles: { fichiersBloquants: [], environnementIntact: true, gitIntact: true },
    tetes: { locale: tete, poussee: tete, pr: tete, propre: true },
    base: { sha: base, incluse: true },
    ci: { headRefOid: tete, mergeable: 'MERGEABLE', checks: [] },
    sources,
    arret: { demande: false },
    pr: { brouillon: false, base: 'main', baseAttendue: 'main', fork: false },
    protection,
    isolation: { active: true },
  };
}

const ruleset = (regles: readonly string[], approbations: number | null = 0) =>
  ({
    garde: 'ruleset',
    regles,
    required_approving_review_count: approbations,
  }) as unknown as Protection;

function condition(liste: ReturnType<typeof conditionsMerge>, nom: string) {
  const trouvee = liste.find((entree) => entree.nom === nom);
  expect(trouvee, nom).toBeDefined();
  return trouvee!;
}

const NOMS = [
  'livraison',
  'gate',
  'acceptation',
  'revue',
  'fournisseurs',
  'perimetre',
  'controles',
  'tetes',
  'base',
  'ci',
  'sources',
  'arret',
  'pr',
  'protection',
  'isolation',
];

describe('sources en mode vps (D77.6-n)', () => {
  test('marquée vps : vraie, sans raison ni check, et la liste des conditions inchangée', () => {
    const liste = conditionsMerge(faits(ruleset(TROIS), { source: 'vps' } as unknown as Sources));
    expect(liste.map(({ nom }) => nom)).toEqual(NOMS);
    expect(condition(liste, 'sources')).toEqual({
      nom: 'sources',
      vraie: true,
      valeur: { source: 'vps' },
    });
  });

  test('checksAttendus sans effet en mode vps', () => {
    const liste = conditionsMerge(faits(ruleset(TROIS), { source: 'vps' } as unknown as Sources), [
      'gate-24',
      'check-absent-de-github',
    ]);
    expect(condition(liste, 'sources')).toEqual({
      nom: 'sources',
      vraie: true,
      valeur: { source: 'vps' },
    });
  });

  test('témoin : en mode gh, un check attendu absent des exigences reste refusé', () => {
    const sources = {
      exigences: [{ context: 'check-fictif', appId: 3 }],
      checkRuns: [
        { name: 'check-fictif', app: { id: 3 }, status: 'completed', conclusion: 'success' },
      ],
      statuts: [],
    };
    const liste = conditionsMerge(faits({ strict: true }, sources), ['gate-24']);
    expect(condition(liste, 'sources')).toMatchObject({
      vraie: false,
      raison: 'non requis',
      check: 'gate-24',
    });
  });
});

describe('protection en garde ruleset (D77.6-o)', () => {
  test('vraie avec les trois règles, required_approving_review_count persisté', () => {
    const liste = conditionsMerge(faits(ruleset(TROIS, 1)));
    expect(condition(liste, 'protection')).toEqual({
      nom: 'protection',
      vraie: true,
      valeur: {
        garde: 'ruleset',
        regles: [...TROIS],
        required_approving_review_count: 1,
      },
    });
  });

  test('vraie avec les trois règles parmi d’autres, sans strict', () => {
    const liste = conditionsMerge(
      faits(
        ruleset([
          'creation',
          'pull_request',
          'deletion',
          'required_signatures',
          'non_fast_forward',
        ]),
      ),
    );
    expect(condition(liste, 'protection')).toMatchObject({ vraie: true });
    expect(condition(liste, 'protection').raison).toBeUndefined();
  });

  test.each(TROIS)('fausse sans la règle %s, sans raison', (manquante) => {
    const liste = conditionsMerge(faits(ruleset(TROIS.filter((type) => type !== manquante))));
    const protection = condition(liste, 'protection');
    expect(protection).toMatchObject({ vraie: false });
    expect(protection.raison).toBeUndefined();
  });

  test('fausse sans aucune règle', () => {
    expect(condition(conditionsMerge(faits(ruleset([]))), 'protection')).toMatchObject({
      vraie: false,
    });
  });

  test('le nombre d’approbations n’est pas exigé : 0, 2 ou null laissent la condition vraie', () => {
    for (const approbations of [0, 2, null])
      expect(
        condition(conditionsMerge(faits(ruleset(TROIS, approbations))), 'protection'),
        String(approbations),
      ).toMatchObject({ vraie: true, valeur: { required_approving_review_count: approbations } });
  });

  test('une lecture impossible (fait nul) rend illisible', () => {
    expect(condition(conditionsMerge(faits(null)), 'protection')).toMatchObject({
      vraie: false,
      raison: 'illisible',
    });
  });

  test('témoin : en mode gh, strict reste exigé', () => {
    expect(
      condition(
        conditionsMerge(faits({ strict: false }, { exigences: [], checkRuns: [], statuts: [] })),
        'protection',
      ),
    ).toMatchObject({ vraie: false });
    expect(
      condition(
        conditionsMerge(faits({ strict: true }, { exigences: [], checkRuns: [], statuts: [] })),
        'protection',
      ),
    ).toMatchObject({ vraie: true });
  });
});
