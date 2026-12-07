import { SHA_RE } from './instance.js';
import { JOBS, type CleJob } from './jobs.js';
import { LIMITE_JOURNAL } from './journal.js';
import { INVOCATION_RE, type Verdict } from './verdict.js';

type Conclusion = Verdict['conclusion'] | 'cancelled';

export interface Resultat {
  schema: 'aid-ci-resultat/1';
  sha: string;
  cle: CleJob;
  nomCheck: string;
  conclusion: Conclusion;
  raison: string;
  debut: string;
  fin: string;
  invocation: string | null;
  journal: string;
}

const CHAMPS = [
  'schema',
  'sha',
  'cle',
  'nomCheck',
  'conclusion',
  'raison',
  'debut',
  'fin',
  'invocation',
  'journal',
] as const satisfies readonly (keyof Resultat)[];

function estConclusion(valeur: unknown): valeur is Conclusion {
  return (
    valeur === 'success' ||
    valeur === 'failure' ||
    valeur === 'cancelled' ||
    valeur === 'action_required'
  );
}

function dateValide(valeur: unknown): valeur is string {
  if (typeof valeur !== 'string') return false;
  const date = new Date(valeur);
  return Number.isFinite(date.getTime()) && date.toISOString() === valeur;
}

export function validerResultat(entree: unknown): Resultat | null {
  if (!entree || typeof entree !== 'object' || Array.isArray(entree)) return null;
  if (
    Reflect.ownKeys(entree).length !== CHAMPS.length ||
    !CHAMPS.every((champ) => Object.hasOwn(entree, champ))
  )
    return null;

  const { schema, sha, cle, nomCheck, conclusion, raison, debut, fin, invocation, journal } =
    entree as Record<string, unknown>;
  const job = JOBS.find((job) => job.cle === cle);
  if (
    schema !== 'aid-ci-resultat/1' ||
    typeof sha !== 'string' ||
    !SHA_RE.test(sha) ||
    !job ||
    typeof nomCheck !== 'string' ||
    nomCheck !== job.nomCheck ||
    !estConclusion(conclusion) ||
    typeof raison !== 'string' ||
    !dateValide(debut) ||
    !dateValide(fin) ||
    Date.parse(fin) < Date.parse(debut) ||
    typeof journal !== 'string' ||
    journal.length > LIMITE_JOURNAL
  )
    return null;
  if (invocation === null) {
    if (conclusion === 'success') return null;
  } else if (typeof invocation !== 'string' || !INVOCATION_RE.test(invocation)) {
    return null;
  }
  return {
    schema,
    sha,
    cle: job.cle,
    nomCheck,
    conclusion,
    raison,
    debut,
    fin,
    invocation,
    journal,
  };
}
