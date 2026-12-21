import { nomInstanceDepot, nomUniteDepot, SHA_RE } from './instance.js';
import { LIMITE_JOURNAL } from './journal.js';
import { INVOCATION_RE } from './verdict.js';

/*
 * Le schéma `aid-ci-verdict/1` et son validateur, sans la construction du verdict (D77.6-a).
 * Le daemon d'AID le lit : il ne doit tirer ni `superviseur.ts`, ni `resultat-depot.ts`.
 */

export type ConclusionJobVerdict = 'success' | 'failure' | 'cancelled' | 'action_required';
export type ConclusionVerdict = 'success' | 'failure' | 'action_required';

/** Le jugement d'un job tel qu'il est publié dans `verdict.json`. */
export interface JobVerdict {
  readonly nom: string;
  readonly unite: string;
  readonly conclusion: ConclusionJobVerdict;
  readonly raison: string;
  readonly debut: string;
  readonly fin: string;
  readonly invocation: string | null;
  readonly journal: string;
}

/**
 * Le verdict d'une tête de dépôt inscrit, publié dans `refs/aid-ci/<tête>` (77.4.4).
 * Schéma strict : toute clé inconnue est refusée. La v2 (77.5.1, D77.5-c) ajoute `revue`,
 * `refus` et `fusion` ; le validateur accepte les deux versions.
 */
export interface VerdictDepotV1 {
  readonly schema: 'aid-ci-verdict/1';
  readonly depot: string;
  readonly tete: string;
  readonly main: string;
  readonly empreinte: string;
  readonly conclusion: ConclusionVerdict;
  readonly jobs: readonly JobVerdict[];
  readonly juge_le: string;
  readonly juge_par: 'aid-ci-locale-morzu';
}

/**
 * La revue d'une tête (D77.5-b) : les chemins de la liste fermée touchés par la branche,
 * triés et sans doublon. `trop_large` (B3) et `illisible` (D77.5-m) imposent des chemins vides.
 */
export interface RevueVerdict {
  readonly chemins: readonly string[];
  readonly trop_large: boolean;
  readonly illisible: boolean;
}

/** Le verdict `aid-ci-verdict/2` : `refus` et `fusion` valent `null` au 77.5.1. */
export interface VerdictDepotV2 extends Omit<VerdictDepotV1, 'schema'> {
  readonly schema: 'aid-ci-verdict/2';
  readonly revue: RevueVerdict;
  readonly refus: null;
  readonly fusion: null;
}

export type VerdictDepot = VerdictDepotV1 | VerdictDepotV2;

export const JUGE_PAR = 'aid-ci-locale-morzu';

/** B3 : au-delà, la revue est `trop_large`, jamais tronquée. */
export const MAX_CHEMINS_REVUE = 50;
export const MAX_OCTETS_CHEMIN_REVUE = 1024;

const CHAMPS_REVUE = [
  'chemins',
  'trop_large',
  'illisible',
] as const satisfies readonly (keyof RevueVerdict)[];

const CHAMPS_VERDICT = [
  'schema',
  'depot',
  'tete',
  'main',
  'empreinte',
  'conclusion',
  'jobs',
  'juge_le',
  'juge_par',
] as const satisfies readonly (keyof VerdictDepot)[];

const CHAMPS_VERDICT_V2 = [
  ...CHAMPS_VERDICT,
  'revue',
  'refus',
  'fusion',
] as const satisfies readonly (keyof VerdictDepotV2)[];

const CHAMPS_JOB = [
  'nom',
  'unite',
  'conclusion',
  'raison',
  'debut',
  'fin',
  'invocation',
  'journal',
] as const satisfies readonly (keyof JobVerdict)[];

function champsExacts(
  entree: unknown,
  champs: readonly string[],
): entree is Record<string, unknown> {
  if (!entree || typeof entree !== 'object' || Array.isArray(entree)) return false;
  return (
    Reflect.ownKeys(entree).length === champs.length &&
    champs.every((champ) => Object.hasOwn(entree, champ))
  );
}

function estConclusionJob(valeur: unknown): valeur is ConclusionJobVerdict {
  return (
    valeur === 'success' ||
    valeur === 'failure' ||
    valeur === 'cancelled' ||
    valeur === 'action_required'
  );
}

function estConclusionVerdict(valeur: unknown): valeur is ConclusionVerdict {
  return valeur === 'success' || valeur === 'failure' || valeur === 'action_required';
}

function dateValide(valeur: unknown): valeur is string {
  if (typeof valeur !== 'string') return false;
  const date = new Date(valeur);
  return Number.isFinite(date.getTime()) && date.toISOString() === valeur;
}

export function uniteAttendue(identite: {
  depot: string;
  tete: string;
  main: string;
  job: string;
}): string | null {
  try {
    return nomUniteDepot(nomInstanceDepot(identite));
  } catch {
    return null;
  }
}

function validerJob(
  entree: unknown,
  identite: { depot: string; tete: string; main: string },
): JobVerdict | null {
  if (!champsExacts(entree, CHAMPS_JOB)) return null;
  const { nom, unite, conclusion, raison, debut, fin, invocation, journal } = entree;
  if (typeof nom !== 'string' || typeof unite !== 'string') return null;
  if (unite !== uniteAttendue({ ...identite, job: nom })) return null;
  if (
    !estConclusionJob(conclusion) ||
    typeof raison !== 'string' ||
    !dateValide(debut) ||
    !dateValide(fin) ||
    Date.parse(fin) < Date.parse(debut) ||
    typeof journal !== 'string' ||
    journal.length > LIMITE_JOURNAL
  ) {
    return null;
  }
  if (invocation === null) {
    if (conclusion === 'success') return null;
  } else if (typeof invocation !== 'string' || !INVOCATION_RE.test(invocation)) {
    return null;
  }
  return { nom, unite, conclusion, raison, debut, fin, invocation, journal };
}

/**
 * Accepte une revue strictement conforme et en rend une copie : clés exactes, au plus 50
 * chemins non vides, sans NUL, d'au plus 1 024 octets UTF-8, triés strictement ; `trop_large`
 * et `illisible` imposent des chemins vides, et ne vont pas ensemble.
 */
export function validerRevue(entree: unknown): RevueVerdict | null {
  if (!champsExacts(entree, CHAMPS_REVUE)) return null;
  const { chemins, trop_large, illisible } = entree;
  if (
    !Array.isArray(chemins) ||
    chemins.length > MAX_CHEMINS_REVUE ||
    typeof trop_large !== 'boolean' ||
    typeof illisible !== 'boolean' ||
    ((trop_large || illisible) && chemins.length > 0) ||
    (trop_large && illisible)
  ) {
    return null;
  }
  const copie: string[] = [];
  for (const chemin of chemins as readonly unknown[]) {
    if (
      typeof chemin !== 'string' ||
      chemin.length === 0 ||
      chemin.includes('\0') ||
      Buffer.byteLength(chemin, 'utf8') > MAX_OCTETS_CHEMIN_REVUE
    ) {
      return null;
    }
    // Ordre de `Array.prototype.sort` (unités UTF-16), strict : ni désordre ni doublon.
    const precedent = copie.at(-1);
    if (precedent !== undefined && !(precedent < chemin)) return null;
    copie.push(chemin);
  }
  return { chemins: copie, trop_large, illisible };
}

/** Vrai si la revue ne demande rien : ni chemin, ni dépassement, ni panne de lecture. */
export function revueVide(revue: RevueVerdict): boolean {
  return revue.chemins.length === 0 && !revue.trop_large && !revue.illisible;
}

/** Accepte un verdict strictement conforme à `aid-ci-verdict/1` ou `/2` et en rend une copie. */
export function validerVerdictDepot(entree: unknown): VerdictDepot | null {
  const v2 =
    !!entree &&
    typeof entree === 'object' &&
    (entree as Record<string, unknown>).schema === 'aid-ci-verdict/2';
  if (!champsExacts(entree, v2 ? CHAMPS_VERDICT_V2 : CHAMPS_VERDICT)) return null;
  const { schema, depot, tete, main, empreinte, conclusion, jobs, juge_le, juge_par } = entree;
  if (
    (schema !== 'aid-ci-verdict/1' && schema !== 'aid-ci-verdict/2') ||
    typeof depot !== 'string' ||
    typeof tete !== 'string' ||
    !SHA_RE.test(tete) ||
    typeof main !== 'string' ||
    !SHA_RE.test(main) ||
    typeof empreinte !== 'string' ||
    !SHA_RE.test(empreinte) ||
    !estConclusionVerdict(conclusion) ||
    !Array.isArray(jobs) ||
    jobs.length === 0 ||
    !dateValide(juge_le) ||
    juge_par !== JUGE_PAR
  ) {
    return null;
  }

  const valides: JobVerdict[] = [];
  const noms = new Set<string>();
  for (const job of jobs as readonly unknown[]) {
    const valide = validerJob(job, { depot, tete, main });
    if (!valide || noms.has(valide.nom)) return null;
    noms.add(valide.nom);
    valides.push(valide);
  }

  if (schema === 'aid-ci-verdict/2') {
    const revue = validerRevue(entree.revue);
    if (!revue || entree.refus !== null || entree.fusion !== null) return null;
    // D77.5-b : une revue non vide n'est jamais verte.
    if (conclusion === 'success' && !revueVide(revue)) return null;
    return {
      schema,
      depot,
      tete,
      main,
      empreinte,
      conclusion,
      jobs: valides,
      juge_le,
      juge_par,
      revue,
      refus: null,
      fusion: null,
    };
  }

  return {
    schema,
    depot,
    tete,
    main,
    empreinte,
    conclusion,
    jobs: valides,
    juge_le,
    juge_par,
  };
}
