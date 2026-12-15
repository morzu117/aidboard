import { SHA_RE } from './instance.js';
import { LIMITE_JOURNAL } from './journal.js';
import { INVOCATION_RE } from './verdict.js';

type ConclusionDepot = 'success' | 'failure' | 'cancelled' | 'action_required';

export interface ResultatDepot {
  schema: 'aid-ci-resultat-depot/1';
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  job: string;
  conclusion: ConclusionDepot;
  raison: string;
  debut: string;
  fin: string;
  invocation: string | null;
  journal: string;
}

const CHAMPS = [
  'schema',
  'depot',
  'tete',
  'main',
  'empreinte',
  'job',
  'conclusion',
  'raison',
  'debut',
  'fin',
  'invocation',
  'journal',
] as const satisfies readonly (keyof ResultatDepot)[];

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const LONGUEUR_MAX_ID = 32;

function idValide(valeur: unknown): valeur is string {
  return typeof valeur === 'string' && valeur.length <= LONGUEUR_MAX_ID && ID_RE.test(valeur);
}

function estConclusionDepot(valeur: unknown): valeur is ConclusionDepot {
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

export function validerResultatDepot(entree: unknown): ResultatDepot | null {
  if (!entree || typeof entree !== 'object' || Array.isArray(entree)) return null;
  if (
    Reflect.ownKeys(entree).length !== CHAMPS.length ||
    !CHAMPS.every((champ) => Object.hasOwn(entree, champ))
  )
    return null;

  const {
    schema,
    depot,
    tete,
    main,
    empreinte,
    job,
    conclusion,
    raison,
    debut,
    fin,
    invocation,
    journal,
  } = entree as Record<string, unknown>;
  if (
    schema !== 'aid-ci-resultat-depot/1' ||
    !idValide(depot) ||
    typeof tete !== 'string' ||
    !SHA_RE.test(tete) ||
    typeof main !== 'string' ||
    !SHA_RE.test(main) ||
    typeof empreinte !== 'string' ||
    !SHA_RE.test(empreinte) ||
    !idValide(job) ||
    !estConclusionDepot(conclusion) ||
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
    depot,
    tete,
    main,
    empreinte,
    job,
    conclusion,
    raison,
    debut,
    fin,
    invocation,
    journal,
  };
}
