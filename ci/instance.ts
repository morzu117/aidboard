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
