/// <reference types="vite/client" />

import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';

const tete = 'a'.repeat(40);
const autreTete = 'b'.repeat(40);

function faitsValides() {
  return {
    tete,
    livraison: { phase: 'livraison_prete', categories: [] as string[], planIntact: true },
    gate: { tete, issue: 'pass' },
    acceptation: { ok: true, points: ['71.3'] },
    revue: { tete, verdicts: ['pass'], findings: [] as string[] },
    fournisseurs: {
      dev: 'claude-modele-fictif' as string | null,
      revue: 'codex-modele-fictif' as string | null,
    },
    perimetre: { chemins: ['src/note.ts'], motifs: ['src/**'] },
    controles: { fichiersBloquants: [] as string[], environnementIntact: true, gitIntact: true },
    tetes: { locale: tete, poussee: tete, pr: tete, propre: true },
    base: { sha: autreTete, incluse: true },
    ci: {
      headRefOid: tete,
      mergeable: 'MERGEABLE',
      checks: [{ status: 'COMPLETED', conclusion: 'SUCCESS' as string | null }],
    },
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

type FaitsValides = ReturnType<typeof faitsValides>;
type Nom = Exclude<keyof FaitsValides, 'tete'>;
type Faits = { tete: string } & { [K in Nom]: FaitsValides[K] | null };
type Condition = { nom: Nom; vraie: boolean; valeur: unknown; raison?: string };

const noms: Nom[] = [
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

// Le chargement différé permet une assertion explicite pendant la phase rouge.
const modules = import.meta.glob<{ conditionsMerge: (faits: Faits) => Condition[] }>(
  '../../src/daemon/boucle/conditions-merge.ts',
);

async function evaluer(faits: Faits) {
  const charger = modules['../../src/daemon/boucle/conditions-merge.ts'];
  assert(charger, 'Le module conditions-merge doit fournir conditionsMerge');
  const { conditionsMerge } = await charger();
  expect(conditionsMerge).toBeTypeOf('function');
  return conditionsMerge(faits);
}

describe('conditions du merge sur preuves (DM82)', () => {
  it('rend les conditions de DM82 et sources vraies, avec leur valeur', async () => {
    const resultat = await evaluer(faitsValides());
    expect(resultat.map(({ nom, vraie }) => [nom, vraie])).toEqual(noms.map((nom) => [nom, true]));
    for (const condition of resultat) expect(condition.valeur).toBeDefined();
  });

  async function verifierRefus(nom: Nom, modifier: (faits: FaitsValides) => void) {
    const faits = faitsValides();
    modifier(faits);
    const conditionsFausses = (await evaluer(faits)).filter(({ vraie }) => !vraie);
    expect(conditionsFausses.map((condition) => condition.nom)).toEqual([nom]);
    expect(conditionsFausses[0]?.raison).not.toBe('attendre');
  }

  const refus: [Nom, string, (faits: FaitsValides) => void][] = [
    [
      'livraison',
      'plan modifié',
      (faits) => {
        faits.livraison.planIntact = false;
      },
    ],
    [
      'gate',
      'gate sur une autre tête',
      (faits) => {
        faits.gate.tete = autreTete;
      },
    ],
    [
      'acceptation',
      'aucun point vérifié',
      (faits) => {
        faits.acceptation.points = [];
      },
    ],
    [
      'revue',
      'finding nit ouvert',
      (faits) => {
        faits.revue.findings = ['nit'];
      },
    ],
    [
      'fournisseurs',
      'fournisseur identique',
      (faits) => {
        faits.fournisseurs.revue = faits.fournisseurs.dev;
      },
    ],
    [
      'fournisseurs',
      'modèle servi absent',
      (faits) => {
        faits.fournisseurs.revue = null;
      },
    ],
    [
      'fournisseurs',
      'modèle servi inconnu',
      (faits) => {
        faits.fournisseurs.revue = 'inconnu';
      },
    ],
    [
      'perimetre',
      'chemin hors périmètre',
      (faits) => {
        faits.perimetre.chemins.push('kernel/note.yml');
      },
    ],
    [
      'controles',
      'métadonnées git modifiées',
      (faits) => {
        faits.controles.gitIntact = false;
      },
    ],
    [
      'tetes',
      'tête poussée différente',
      (faits) => {
        faits.tetes.poussee = autreTete;
      },
    ],
    [
      'base',
      'base exacte absente de la branche',
      (faits) => {
        faits.base.incluse = false;
      },
    ],
    [
      'ci',
      'rollup vide',
      (faits) => {
        faits.ci.checks = [];
      },
    ],
    [
      'ci',
      'CI sur une autre tête',
      (faits) => {
        faits.ci.headRefOid = autreTete;
      },
    ],
    [
      'ci',
      'PR non fusionnable',
      (faits) => {
        faits.ci.mergeable = 'CONFLICTING';
      },
    ],
    [
      'arret',
      'arrêt demandé',
      (faits) => {
        faits.arret.demande = true;
      },
    ],
    [
      'pr',
      'PR en brouillon',
      (faits) => {
        faits.pr.brouillon = true;
      },
    ],
    [
      'pr',
      'PR reciblée',
      (faits) => {
        faits.pr.base = 'autre-base';
      },
    ],
    [
      'pr',
      'PR issue d’un fork',
      (faits) => {
        faits.pr.fork = true;
      },
    ],
    [
      'protection',
      'protection sans mode strict',
      (faits) => {
        faits.protection.strict = false;
      },
    ],
    [
      'isolation',
      'isolation inactive',
      (faits) => {
        faits.isolation.active = false;
      },
    ],
  ];

  it.each(refus)('%s seule est fausse si %s', (nom, _cas, modifier) =>
    verifierRefus(nom, modifier),
  );

  it.each(['SKIPPED', 'NEUTRAL', 'CANCELLED', 'FAILURE'])(
    'refuse un check %s parmi des checks réussis',
    (conclusion) =>
      verifierRefus('ci', (faits) => {
        faits.ci.checks.push({ status: 'COMPLETED', conclusion });
      }),
  );

  it('attend si un check est en cours et que les autres sont en succès', async () => {
    const faits = faitsValides();
    faits.ci.checks.push({ status: 'IN_PROGRESS', conclusion: null });
    expect((await evaluer(faits)).filter(({ vraie }) => !vraie)).toMatchObject([
      { nom: 'ci', vraie: false, raison: 'attendre' },
    ]);
  });

  it('refuse un échec même si un autre check est en cours', () =>
    verifierRefus('ci', (faits) => {
      faits.ci.checks.push(
        { status: 'IN_PROGRESS', conclusion: null },
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      );
    }));

  it.each(noms)('rend %s seule fausse avec la raison illisible', async (nom) => {
    const faits = { ...faitsValides(), [nom]: null };
    expect((await evaluer(faits)).filter(({ vraie }) => !vraie)).toMatchObject([
      { nom, vraie: false, raison: 'illisible' },
    ]);
  });
});
