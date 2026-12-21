import { posix } from 'node:path';
import type { ResumeVerdict } from './verdict-vps.js';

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
  ci:
    | {
        headRefOid: string;
        mergeable: string;
        checks: readonly { status: string; conclusion: string | null }[];
      }
    | CiVps;
  sources: SourcesMerge;
  arret: { demande: boolean };
  pr: { brouillon: boolean; base: string; baseAttendue: string; fork: boolean };
  protection: { strict: boolean };
  isolation: { active: boolean };
}

/** La condition `ci` lue dans le verdict du VPS (D77.6-d) ; sans `source`, c'est le rollup de gh. */
export interface CiVps {
  source: 'vps';
  lecture: 'absent' | 'illisible' | 'lu';
  verdict: ResumeVerdict | null;
  empreinteMain: string | null;
}

export interface SourcesMerge {
  exigences: readonly { context: string; appId?: number | null }[];
  checkRuns: readonly {
    name: string;
    app: { id: number } | null;
    status: string;
    conclusion: string | null;
  }[];
  statuts: readonly { context: string; state: string }[];
}

type ValeursMerge = {
  [Nom in keyof GroupesMerge]: GroupesMerge[Nom] | null;
};

export type FaitsMerge = { tete: string } & ValeursMerge;

type Raison = 'illisible' | 'attendre' | 'non requis';
type Evaluation = boolean | Raison;

export interface ConditionMerge {
  nom: keyof GroupesMerge;
  vraie: boolean;
  valeur: GroupesMerge[keyof GroupesMerge] | null;
  raison?: Raison;
  check?: string;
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

function evaluerCiVps(ci: CiVps, tete: string): Evaluation {
  if (ci.lecture === 'absent') return 'attendre';
  if (ci.lecture !== 'lu' || !ci.verdict) return 'illisible';
  if (!shaLisible(tete) || ci.verdict.tete !== tete) return 'illisible';
  if (!shaLisible(ci.empreinteMain)) return 'illisible';
  // DM157 : la déclaration de main a changé, le VPS rejugera la tête.
  if (ci.empreinteMain !== ci.verdict.empreinte) return 'attendre';
  if (ci.verdict.conclusion === 'success') return true;
  if (ci.verdict.conclusion === 'failure' || ci.verdict.conclusion === 'action_required')
    return false;
  return 'illisible';
}

function evaluerCi(ci: GroupesMerge['ci'], tete: string): Evaluation {
  if ('source' in ci) return evaluerCiVps(ci, tete);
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

function idAppLisible(id: number) {
  return Number.isSafeInteger(id) && id > 0;
}

const etatsCheckEnCours = ['expected', 'requested', 'queued', 'pending', 'waiting', 'in_progress'];

export function evaluerSources(
  sources: SourcesMerge | null,
  checksAttendus: readonly string[] = [],
): {
  issue: Evaluation;
  check?: string;
  raison?: 'non requis';
} {
  if (
    !Array.isArray(sources?.exigences) ||
    !Array.isArray(sources.checkRuns) ||
    !Array.isArray(sources.statuts)
  )
    return { issue: 'illisible' };

  const manquant = checksAttendus.find(
    (nom) => !sources.exigences.some((exigence) => exigence?.context === nom),
  );
  if (manquant !== undefined) return { issue: false, raison: 'non requis', check: manquant };
  if (sources.exigences.length === 0) return { issue: 'illisible' };

  const apps = new Map<string, number>();
  let conflit: string | undefined;
  for (const exigence of sources.exigences) {
    if (!texteLisible(exigence?.context)) return { issue: 'illisible' };
    const { context, appId } = exigence;
    if (appId == null || appId === -1) return { issue: false, check: context };
    if (!idAppLisible(appId)) return { issue: 'illisible', check: context };
    if (apps.has(context) && apps.get(context) !== appId) conflit ??= context;
    apps.set(context, appId);
  }

  for (const run of sources.checkRuns) {
    if (!texteLisible(run?.name)) return { issue: 'illisible' };
    if (
      (run.app !== null && !idAppLisible(run.app?.id)) ||
      (run.status === 'completed'
        ? !texteLisible(run.conclusion)
        : !etatsCheckEnCours.includes(run.status) || run.conclusion !== null)
    )
      return { issue: 'illisible', check: run.name };
  }
  for (const statut of sources.statuts) {
    if (!texteLisible(statut?.context)) return { issue: 'illisible' };
    if (!['success', 'pending', 'failure', 'error', 'expected'].includes(statut.state))
      return { issue: 'illisible', check: statut.context };
  }

  if (conflit) return { issue: false, check: conflit };
  let attendu: string | undefined;
  for (const [check, appId] of apps) {
    const runs = sources.checkRuns.filter(({ name }) => name === check);
    if (
      sources.statuts.some(({ context }) => context === check) ||
      runs.some(
        (run) =>
          run.app?.id !== appId || (run.status === 'completed' && run.conclusion !== 'success'),
      )
    )
      return { issue: false, check };
    if (!runs.length || runs.some(({ status }) => status !== 'completed')) attendu ??= check;
  }
  return attendu ? { issue: 'attendre', check: attendu } : { issue: true };
}

export function conditionsMerge(
  faits: FaitsMerge,
  checksAttendus: readonly string[] = [],
): ConditionMerge[] {
  const valeurs: ValeursMerge = faits;
  const sources = evaluerSources(faits.sources, checksAttendus);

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
    {
      ...condition('sources', () => sources.issue),
      ...(sources.raison && { raison: sources.raison, check: sources.check }),
    },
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
