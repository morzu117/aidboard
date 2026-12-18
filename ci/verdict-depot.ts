import { maskSecrets } from '../src/daemon/secrets.js';
import { nomInstanceDepot, nomUniteDepot, SHA_RE } from './instance.js';
import { finJournal, LIMITE_JOURNAL } from './journal.js';
import type { ResultatDepot } from './resultat-depot.js';
import { conclusionBilan, RAISON_PLACE_DISQUE, type BilanDepot } from './superviseur.js';
import { INVOCATION_RE } from './verdict.js';

type ConclusionJobVerdict = 'success' | 'failure' | 'cancelled' | 'action_required';
type ConclusionVerdict = 'success' | 'failure' | 'action_required';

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
 * Schéma strict : toute clé inconnue est refusée, `refus` compris (D77.4-y). Le 77.5
 * ajoutera `refus` en passant à `aid-ci-verdict/2`.
 */
export interface VerdictDepot {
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

export const JUGE_PAR = 'aid-ci-locale-morzu';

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

function uniteAttendue(identite: {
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

/** Accepte un verdict strictement conforme à `aid-ci-verdict/1` et en rend une copie. */
export function validerVerdictDepot(entree: unknown): VerdictDepot | null {
  if (!champsExacts(entree, CHAMPS_VERDICT)) return null;
  const { schema, depot, tete, main, empreinte, conclusion, jobs, juge_le, juge_par } = entree;
  if (
    schema !== 'aid-ci-verdict/1' ||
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

/** Un résultat définitif n'est ni annulé ni en attente de place disque : il peut être publié. */
function resultatPubliable(resultat: ResultatDepot): boolean {
  if (resultat.conclusion === 'cancelled') return false;
  return !(resultat.conclusion === 'action_required' && resultat.raison === RAISON_PLACE_DISQUE);
}

/**
 * Construit le verdict d'une tête à partir de son bilan et des résultats de ses jobs.
 * Rend `null` si un job manque, si un résultat sort de l'identité du bilan, s'il n'est pas
 * définitif, si la conclusion recalculée diffère de celle du bilan, ou si le verdict obtenu
 * n'est pas valide : rien n'est publié dans ce cas.
 */
export function construireVerdictDepot(
  bilan: BilanDepot,
  resultats: readonly ResultatDepot[],
  jugeLe: string,
): VerdictDepot | null {
  const { depot, tete, main, empreinte } = bilan;
  const retenus: ResultatDepot[] = [];
  const jobs: JobVerdict[] = [];

  for (const nom of bilan.jobs) {
    const resultat = resultats.find((candidat) => candidat.job === nom);
    if (
      !resultat ||
      resultat.depot !== depot ||
      resultat.tete !== tete ||
      resultat.main !== main ||
      resultat.empreinte !== empreinte ||
      !resultatPubliable(resultat)
    ) {
      return null;
    }
    const unite = uniteAttendue({ depot, tete, main, job: nom });
    if (!unite) return null;
    retenus.push(resultat);
    jobs.push({
      nom,
      unite,
      conclusion: resultat.conclusion,
      raison: maskSecrets(resultat.raison),
      debut: resultat.debut,
      fin: resultat.fin,
      invocation: resultat.invocation,
      journal: finJournal(resultat.journal),
    });
  }

  if (conclusionBilan(retenus) !== bilan.conclusion) return null;

  return validerVerdictDepot({
    schema: 'aid-ci-verdict/1',
    depot,
    tete,
    main,
    empreinte,
    conclusion: bilan.conclusion,
    jobs,
    juge_le: jugeLe,
    juge_par: JUGE_PAR,
  });
}
