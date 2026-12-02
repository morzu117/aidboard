import { posix } from 'node:path';

interface GroupesMerge {
  livraison: { phase: string; categories: readonly string[]; planIntact: boolean };
  gate: { tete: string; issue: string };
  acceptation: { ok: boolean; points: readonly string[] };
  revue: { tete: string; verdicts: readonly string[]; findings: readonly unknown[] };
  fournisseurs: { dev: string | null; revue: string | null };
  perimetre: { chemins: readonly string[]; motifs: readonly string[] };
  controles: {
    fichiersBloquants: readonly string[];
    environnementIntact: boolean;
    gitIntact: boolean;
  };
  tetes: { locale: string; poussee: string; pr: string; propre: boolean };
  base: { sha: string; incluse: boolean };
  ci: {
    headRefOid: string;
    mergeable: string;
    checks: readonly { status: string; conclusion: string | null }[];
  };
  arret: { demande: boolean };
  pr: { brouillon: boolean; base: string; baseAttendue: string; fork: boolean };
  protection: { strict: boolean };
  isolation: { active: boolean };
}

type ValeursMerge = {
  [Nom in keyof GroupesMerge]: GroupesMerge[Nom] | null;
};

export type FaitsMerge = { tete: string } & ValeursMerge;

type Raison = 'illisible' | 'attendre';
type Evaluation = boolean | Raison;

export interface ConditionMerge {
  nom: keyof GroupesMerge;
  vraie: boolean;
  valeur: GroupesMerge[keyof GroupesMerge] | null;
  raison?: Raison;
}

function fournisseur(modele: string | null) {
  if (typeof modele !== 'string') return;
  if (/^claude-\S+$/.test(modele)) return 'claude';
  if (/^(?:codex-|gpt-\d)\S*$/.test(modele)) return 'codex';
}

function shaLisible(sha: unknown): sha is string {
  return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha);
}

function texteLisible(texte: unknown): texte is string {
  return typeof texte === 'string' && texte.trim() !== '';
}

function listeLisible(liste: readonly unknown[]) {
  return Array.isArray(liste) && liste.every(texteLisible);
}

function memeTete(attendue: string, ...tetes: string[]): Evaluation {
  if (!shaLisible(attendue) || !tetes.every(shaLisible)) return 'illisible';
  return tetes.every((tete) => tete === attendue);
}

function evaluerCi(ci: GroupesMerge['ci'], tete: string): Evaluation {
  const teteConforme = memeTete(tete, ci.headRefOid);
  if (teteConforme !== true) return teteConforme;
  if (!texteLisible(ci.mergeable) || !Array.isArray(ci.checks)) return 'illisible';
  if (ci.mergeable !== 'MERGEABLE' || ci.checks.length === 0) return false;
  let attendre = false;
  for (const check of ci.checks) {
    if (check?.status === 'COMPLETED' && texteLisible(check.conclusion)) {
      if (check.conclusion !== 'SUCCESS') return false;
    } else if (
      ['EXPECTED', 'REQUESTED', 'QUEUED', 'PENDING', 'WAITING', 'IN_PROGRESS'].includes(
        check?.status,
      ) &&
      check.conclusion === null
    ) {
      attendre = true;
    } else {
      return 'illisible';
    }
  }
  return attendre ? 'attendre' : true;
}

export function conditionsMerge(faits: FaitsMerge): ConditionMerge[] {
  const valeurs: ValeursMerge = faits;

  function condition<Nom extends keyof GroupesMerge>(
    nom: Nom,
    evaluer: (valeur: GroupesMerge[Nom]) => Evaluation,
  ): ConditionMerge {
    const valeur = valeurs[nom] ?? null;
    const issue = valeur === null ? 'illisible' : evaluer(valeur);
    return {
      nom,
      vraie: issue === true,
      valeur,
      ...(typeof issue === 'string' && { raison: issue }),
    };
  }

  return [
    condition('livraison', ({ phase, categories, planIntact }) =>
      texteLisible(phase) && listeLisible(categories) && typeof planIntact === 'boolean'
        ? phase === 'livraison_prete' && categories.length === 0 && planIntact
        : 'illisible',
    ),
    condition('gate', ({ tete, issue }) =>
      texteLisible(issue) ? issue === 'pass' && memeTete(faits.tete, tete) : 'illisible',
    ),
    condition('acceptation', ({ ok, points }) =>
      typeof ok === 'boolean' && listeLisible(points) ? ok && points.length > 0 : 'illisible',
    ),
    condition('revue', ({ tete, verdicts, findings }) =>
      listeLisible(verdicts) && Array.isArray(findings)
        ? verdicts.length > 0 &&
          verdicts.every((verdict) => verdict === 'pass') &&
          findings.length === 0 &&
          memeTete(faits.tete, tete)
        : 'illisible',
    ),
    condition('fournisseurs', ({ dev, revue }) => {
      const fournisseurDev = fournisseur(dev);
      const fournisseurRevue = fournisseur(revue);
      return fournisseurDev && fournisseurRevue ? fournisseurDev !== fournisseurRevue : 'illisible';
    }),
    condition('perimetre', ({ chemins, motifs }) =>
      listeLisible(chemins) && listeLisible(motifs)
        ? chemins.every((chemin) => motifs.some((motif) => posix.matchesGlob(chemin, motif)))
        : 'illisible',
    ),
    condition('controles', ({ fichiersBloquants, environnementIntact, gitIntact }) =>
      listeLisible(fichiersBloquants) &&
      typeof environnementIntact === 'boolean' &&
      typeof gitIntact === 'boolean'
        ? fichiersBloquants.length === 0 && environnementIntact && gitIntact
        : 'illisible',
    ),
    condition('tetes', ({ locale, poussee, pr, propre }) =>
      typeof propre === 'boolean'
        ? propre && memeTete(faits.tete, locale, poussee, pr)
        : 'illisible',
    ),
    condition('base', ({ sha, incluse }) =>
      shaLisible(sha) && typeof incluse === 'boolean' ? incluse : 'illisible',
    ),
    condition('ci', (ci) => evaluerCi(ci, faits.tete)),
    condition('arret', ({ demande }) => (typeof demande === 'boolean' ? !demande : 'illisible')),
    condition('pr', ({ brouillon, base, baseAttendue, fork }) =>
      typeof brouillon === 'boolean' &&
      texteLisible(base) &&
      texteLisible(baseAttendue) &&
      typeof fork === 'boolean'
        ? !brouillon && base === baseAttendue && !fork
        : 'illisible',
    ),
    condition('protection', ({ strict }) => (typeof strict === 'boolean' ? strict : 'illisible')),
    condition('isolation', ({ active }) => (typeof active === 'boolean' ? active : 'illisible')),
  ];
}
