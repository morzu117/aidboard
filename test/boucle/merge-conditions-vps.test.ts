import { describe, expect, test } from 'vitest';
import { conditionsMerge, type FaitsMerge } from '../../src/daemon/boucle/conditions-merge.js';
import type { ResumeVerdict } from '../../src/daemon/boucle/verdict-vps.js';

const tete = 'a'.repeat(40);
const autreTete = 'b'.repeat(40);
const main = 'd'.repeat(40);
const empreinte = 'c'.repeat(40);
const autreEmpreinte = 'e'.repeat(40);

type Lecture = 'absent' | 'illisible' | 'lu';
type Conclusion = 'success' | 'failure' | 'action_required';

function resume(modif: { tete?: string; empreinte?: string; conclusion?: Conclusion } = {}) {
  const conclusion = modif.conclusion ?? 'success';
  return {
    depot: 'mon-depot',
    tete: modif.tete ?? tete,
    main,
    empreinte: modif.empreinte ?? empreinte,
    conclusion,
    juge_le: '2026-12-18T10:02:00.000Z',
    jobs: [{ nom: 'gate-24', conclusion, raison: 'sortie 0' }],
  } satisfies ResumeVerdict;
}

function ciVps(
  lecture: Lecture,
  verdict: ResumeVerdict | null,
  empreinteMain: string | null = empreinte,
) {
  return { source: 'vps' as const, lecture, verdict, empreinteMain };
}

function faits(ci: FaitsMerge['ci']): FaitsMerge {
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
    base: { sha: autreTete, incluse: true },
    ci,
    sources: {
      exigences: [{ context: 'check-fictif', appId: 3 }],
      checkRuns: [
        { name: 'check-fictif', app: { id: 3 }, status: 'completed', conclusion: 'success' },
      ],
      statuts: [],
    },
    arret: { demande: false },
    pr: { brouillon: false, base: 'main', baseAttendue: 'main', fork: false },
    protection: { strict: true },
    isolation: { active: true },
  };
}

const noms = [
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

function evaluer(ci: FaitsMerge['ci']) {
  const conditions = conditionsMerge(faits(ci));
  // Seule la condition ci varie : les autres restent vraies.
  expect(conditions.filter(({ nom, vraie }) => nom !== 'ci' && !vraie)).toEqual([]);
  return conditions.find(({ nom }) => nom === 'ci');
}

describe('condition ci lue dans le verdict du VPS (D77.6-d)', () => {
  test('verdict success, même tête, même empreinte : ci vraie', () => {
    const ci = ciVps('lu', resume());
    const conditions = conditionsMerge(faits(ci));
    expect(conditions.map(({ nom, vraie }) => [nom, vraie])).toEqual(
      noms.map((nom) => [nom, true]),
    );
    const condition = conditions.find(({ nom }) => nom === 'ci');
    expect(condition).toEqual({ nom: 'ci', vraie: true, valeur: ci });
  });

  test('aucun nom de condition ajouté en mode vps', () => {
    expect(conditionsMerge(faits(ciVps('absent', null))).map(({ nom }) => nom)).toEqual(noms);
  });

  test('verdict absent : attendre', () => {
    expect(evaluer(ciVps('absent', null))).toMatchObject({
      nom: 'ci',
      vraie: false,
      raison: 'attendre',
    });
  });

  test('verdict illisible : illisible', () => {
    expect(evaluer(ciVps('illisible', null))).toMatchObject({
      nom: 'ci',
      vraie: false,
      raison: 'illisible',
    });
  });

  test('lecture lu sans verdict : illisible', () => {
    expect(evaluer(ciVps('lu', null))).toMatchObject({ vraie: false, raison: 'illisible' });
  });

  test('verdict d’une autre tête : illisible, même s’il est vert', () => {
    expect(evaluer(ciVps('lu', resume({ tete: autreTete })))).toMatchObject({
      vraie: false,
      raison: 'illisible',
    });
  });

  test('empreinte de main illisible : illisible', () => {
    expect(evaluer(ciVps('lu', resume(), null))).toMatchObject({
      vraie: false,
      raison: 'illisible',
    });
  });

  test('empreinte de main différente : attendre que le VPS rejuge (DM157)', () => {
    expect(evaluer(ciVps('lu', resume({ empreinte: autreEmpreinte })))).toMatchObject({
      vraie: false,
      raison: 'attendre',
    });
  });

  test('empreinte différente : attendre, même si le verdict est rouge', () => {
    expect(
      evaluer(ciVps('lu', resume({ empreinte: autreEmpreinte, conclusion: 'failure' }))),
    ).toMatchObject({ vraie: false, raison: 'attendre' });
  });

  test('autre tête : illisible, même si l’empreinte diffère aussi', () => {
    expect(
      evaluer(ciVps('lu', resume({ tete: autreTete, empreinte: autreEmpreinte }))),
    ).toMatchObject({ vraie: false, raison: 'illisible' });
  });

  test.each(['failure', 'action_required'] as const)(
    'verdict %s : ci fausse, sans attendre',
    (conclusion) => {
      const condition = evaluer(ciVps('lu', resume({ conclusion })));
      expect(condition).toMatchObject({ nom: 'ci', vraie: false });
      expect(condition?.raison).toBeUndefined();
    },
  );

  test('le mode vps ignore mergeable et le rollup : il n’en a pas', () => {
    const ci = ciVps('lu', resume());
    expect(ci).not.toHaveProperty('headRefOid');
    expect(evaluer(ci)).toMatchObject({ vraie: true });
  });
});

describe('les faits ci sans source restent évalués comme avant', () => {
  const ciGh = (checks: { status: string; conclusion: string | null }[], headRefOid = tete) => ({
    headRefOid,
    mergeable: 'MERGEABLE',
    checks,
  });

  test.each([
    { cas: 'rollup vert', ci: ciGh([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]), vraie: true },
    { cas: 'rollup vide', ci: ciGh([]), vraie: false },
    {
      cas: 'check en cours',
      ci: ciGh([{ status: 'IN_PROGRESS', conclusion: null }]),
      vraie: false,
      raison: 'attendre',
    },
    {
      cas: 'check rouge',
      ci: ciGh([{ status: 'COMPLETED', conclusion: 'FAILURE' }]),
      vraie: false,
    },
    {
      cas: 'autre tête',
      ci: ciGh([{ status: 'COMPLETED', conclusion: 'SUCCESS' }], autreTete),
      vraie: false,
    },
    { cas: 'faits absents', ci: null, vraie: false, raison: 'illisible' },
  ])('$cas', ({ ci, vraie, raison }) => {
    const condition = evaluer(ci);
    expect(condition).toEqual({
      nom: 'ci',
      vraie,
      valeur: ci,
      ...(raison && { raison }),
    });
  });
});
