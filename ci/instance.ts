import { JOBS, type CleJob } from './jobs.js';

export const SHA_RE = /^[0-9a-f]{40}$/;
export const UNITE_RE = /^aid-ci-job@[0-9a-f]{40}-[a-z0-9-]+\.service$/;

export function lireInstance(texte: string): { sha: string; cle: CleJob } | null {
  if (!UNITE_RE.test(`aid-ci-job@${texte}.service`)) return null;
  const sha = texte.slice(0, 40);
  const job = JOBS.find(({ cle }) => cle === texte.slice(41));
  return job ? { sha, cle: job.cle } : null;
}

export function nomInstance(sha: string, cle: CleJob): string {
  const instance = `${sha}-${cle}`;
  if (!lireInstance(instance)) throw new Error('Instance de CI invalide');
  return instance;
}

export function nomUnite(instance: string): string {
  if (!lireInstance(instance)) throw new Error('Instance de CI invalide');
  return `aid-ci-job@${instance}.service`;
}

export const LONGUEUR_MAX_UNITE = 166;
export const UNITE_DEPOT_RE =
  /^aid-ci-job@[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{40}-[0-9a-f]{40}-[a-z0-9]+(-[a-z0-9]+)*\.service$/;

const LONGUEUR_MAX_SEGMENT_DEPOT = 32;
const INSTANCE_DEPOT_RE =
  /^([a-z0-9]+(?:-[a-z0-9]+)*)-([0-9a-f]{40})-([0-9a-f]{40})-([a-z0-9]+(?:-[a-z0-9]+)*)$/;

export function lireInstanceDepot(
  texte: string,
): { depot: string; tete: string; main: string; job: string } | null {
  const correspondance = INSTANCE_DEPOT_RE.exec(texte);
  if (!correspondance) return null;
  const [, depot, tete, main, job] = correspondance;
  if (depot!.length > LONGUEUR_MAX_SEGMENT_DEPOT || job!.length > LONGUEUR_MAX_SEGMENT_DEPOT) {
    return null;
  }
  return { depot: depot!, tete: tete!, main: main!, job: job! };
}

export function nomInstanceDepot(params: {
  depot: string;
  tete: string;
  main: string;
  job: string;
}): string {
  const instance = `${params.depot}-${params.tete}-${params.main}-${params.job}`;
  if (!lireInstanceDepot(instance)) throw new Error('Instance de dépôt CI invalide');
  return instance;
}

export function nomUniteDepot(instance: string): string {
  if (!lireInstanceDepot(instance)) throw new Error('Instance de dépôt CI invalide');
  return `aid-ci-job@${instance}.service`;
}
