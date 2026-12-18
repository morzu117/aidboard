import { createHash, randomUUID, sign } from 'node:crypto';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { maskSecrets } from '../src/daemon/secrets.js';
import { SHA_RE } from './instance.js';
import { JOBS } from './jobs.js';
import { finJournal } from './journal.js';
import { validerResultat, type Resultat } from './resultat.js';

export interface ConfigPublieur {
  api: string;
  depot: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  essai?: boolean;
  intervalleMs?: number;
  maintenant?: () => number;
}

interface Jeton {
  valeur: string;
  expiration: number;
}

const jetons = new WeakMap<ConfigPublieur, { identite: string; jeton: Jeton }>();
const passages = new Map<string, Promise<unknown>>();
export const MARGE_EXPIRATION_MS = 300_000;

export function adresseApi(api: string): URL {
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    throw new Error('Adresse de l’API invalide');
  }
  const httpLocal =
    url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (
    (url.protocol !== 'https:' && !httpLocal) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Adresse de l’API invalide');
  }
  url.pathname = url.pathname.replace(/\/*$/, '/');
  return url;
}

export function nomDepot(depot: string): string {
  const parties = depot.split('/');
  if (
    parties.length !== 2 ||
    parties.some((partie) => !partie || /[^a-z0-9_.-]/i.test(partie) || /^\.{1,2}$/.test(partie))
  ) {
    throw new Error('Dépôt de CI invalide');
  }
  return parties[1]!;
}

function maintenant(config: ConfigPublieur): number {
  return (config.maintenant ?? Date.now)();
}

export async function signerJwt(config: ConfigPublieur): Promise<string> {
  const secondes = Math.floor(maintenant(config) / 1_000);
  const encoder = (valeur: object) => Buffer.from(JSON.stringify(valeur)).toString('base64url');
  const entete = encoder({ alg: 'RS256', typ: 'JWT' });
  const charge = encoder({ iss: String(config.appId), iat: secondes - 30, exp: secondes + 540 });
  const message = `${entete}.${charge}`;

  try {
    const cle = await readFile(config.cle);
    try {
      return `${message}.${sign('RSA-SHA256', Buffer.from(message), cle).toString('base64url')}`;
    } finally {
      cle.fill(0);
    }
  } catch {
    throw new Error('Signature du JWT impossible');
  }
}

export async function poster(
  api: URL,
  route: string,
  autorisation: string,
  corps: object,
  signal?: AbortSignal,
): Promise<Response> {
  const delai = AbortSignal.timeout(30_000);
  try {
    return await fetch(new URL(route, api), {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${autorisation}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(corps),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, delai]) : delai,
    });
  } catch {
    throw new Error(`Requête impossible sur /${route}`);
  }
}

function erreurHttp(reponse: Response, route: string): Error {
  void reponse.body?.cancel().catch(() => {});
  return new Error(`HTTP ${reponse.status} /${route}`);
}

export async function jetonInstallation(
  config: ConfigPublieur,
  signal?: AbortSignal,
): Promise<string> {
  const api = adresseApi(config.api);
  const depot = nomDepot(config.depot);
  if (![config.appId, config.installationId].every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error('Identifiants de l’App invalides');
  }

  const identite = JSON.stringify([api.href, config.depot, config.appId, config.installationId]);
  const cache = jetons.get(config);
  if (
    cache?.identite === identite &&
    cache.jeton.expiration - maintenant(config) > MARGE_EXPIRATION_MS
  ) {
    return cache.jeton.valeur;
  }

  const route = `app/installations/${config.installationId}/access_tokens`;
  const jwt = await signerJwt(config);
  const reponse = await poster(
    api,
    route,
    jwt,
    { repositories: [depot], permissions: { checks: 'write' } },
    signal,
  );
  if (!reponse.ok) throw erreurHttp(reponse, route);

  const donnees = (await reponse.json().catch(() => null)) as {
    token?: unknown;
    expires_at?: unknown;
  } | null;
  const expiration = typeof donnees?.expires_at === 'string' ? Date.parse(donnees.expires_at) : NaN;
  if (
    typeof donnees?.token !== 'string' ||
    !donnees.token ||
    /[^!-~]/.test(donnees.token) ||
    !Number.isFinite(expiration) ||
    expiration <= maintenant(config)
  ) {
    throw new Error(`Réponse invalide sur /${route}`);
  }
  jetons.set(config, { identite, jeton: { valeur: donnees.token, expiration } });
  return donnees.token;
}

async function creerCheck(
  config: ConfigPublieur,
  api: URL,
  corps: object,
  signal?: AbortSignal,
): Promise<void> {
  const route = `repos/${config.depot}/check-runs`;
  for (let essai = 0; essai < 2; essai++) {
    const jeton = await jetonInstallation(config, signal);
    const reponse = await poster(api, route, jeton, corps, signal);
    if (reponse.ok) {
      void reponse.body?.cancel().catch(() => {});
      return;
    }
    const erreur = erreurHttp(reponse, route);
    if (reponse.status !== 401) throw erreur;
    if (jetons.get(config)?.jeton.valeur === jeton) jetons.delete(config);
    if (essai === 1) throw erreur;
    console.warn(erreur.message);
  }
}

export function empreintePublication(resultat: Resultat | null, texte: string | null = null) {
  const version = resultat ? [resultat.invocation, resultat.fin] : [texte];
  return createHash('sha256').update(JSON.stringify(version)).digest('hex');
}

async function lireResultat(chemin: string, sha: string, cle: string) {
  const texte = await readFile(chemin, 'utf8').catch(() => null);
  let resultat: Resultat | null = null;
  if (texte !== null) {
    try {
      const lu = validerResultat(JSON.parse(texte));
      if (lu?.sha === sha && lu.cle === cle) resultat = lu;
    } catch {
      // Le résultat illisible sera publié en échec avec l’identité du chemin.
    }
  }
  const empreinte = empreintePublication(resultat, texte);
  return { resultat, empreinte };
}

export async function ecrireTrace(chemin: string, empreinte: string): Promise<void> {
  const temporaire = `${chemin}.${randomUUID()}`;
  try {
    await writeFile(temporaire, empreinte, { mode: 0o600, flag: 'wx' });
    await rename(temporaire, chemin);
  } finally {
    await rm(temporaire, { force: true });
  }
}

async function publierResultats(
  config: ConfigPublieur,
  racine: string,
  signal?: AbortSignal,
): Promise<number> {
  const api = adresseApi(config.api);
  nomDepot(config.depot);
  const suffixeNom = config.essai ? ' (local)' : '';
  let publies = 0;
  for (const entree of await readdir(racine, { withFileTypes: true })) {
    const sha = entree.name;
    if (!entree.isDirectory() || sha.length !== 40 || !SHA_RE.test(sha)) continue;
    const dossier = join(racine, sha);
    for (const fichier of await readdir(dossier, { withFileTypes: true })) {
      if (signal?.aborted) return publies;
      if (!fichier.isFile()) continue;
      const job = JOBS.find(({ cle }) => fichier.name === `${cle}.json`);
      if (!job) continue;

      const { resultat, empreinte } = await lireResultat(join(dossier, fichier.name), sha, job.cle);
      const trace = join(dossier, `.${job.cle}.publie`);
      const empreinteMode = config.essai ? `essai:${empreinte}` : empreinte;
      if ((await readFile(trace, 'utf8').catch(() => null)) === empreinteMode) continue;

      const corps = {
        name: job.nomCheck + suffixeNom,
        head_sha: sha,
        status: 'completed',
        conclusion: resultat?.conclusion ?? 'failure',
        ...(resultat && { started_at: resultat.debut, completed_at: resultat.fin }),
        output: {
          title: job.nomCheck,
          summary: resultat ? maskSecrets(resultat.raison) : 'résultat illisible',
          text: resultat ? finJournal(resultat.journal) : '',
        },
      };
      try {
        await creerCheck(config, api, corps, signal);
      } catch (erreur) {
        if (!signal?.aborted) console.warn((erreur as Error).message);
        continue;
      }

      await ecrireTrace(trace, empreinteMode);
      publies++;
    }
  }
  return publies;
}

export async function avecResultats<T>(
  resultats: string,
  traiter: (racine: string) => Promise<T>,
): Promise<T> {
  const racine = resolve(resultats);
  const precedent = passages.get(racine);
  const passage = (async () => {
    await precedent?.catch(() => {});
    return traiter(racine);
  })();
  passages.set(racine, passage);
  try {
    return await passage;
  } finally {
    if (passages.get(racine) === passage) passages.delete(racine);
  }
}

export async function publierTout(config: ConfigPublieur, signal?: AbortSignal): Promise<number> {
  return avecResultats(config.resultats, async (racine) =>
    signal?.aborted ? 0 : publierResultats(config, racine, signal),
  );
}

export async function publieur(config: ConfigPublieur, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await publierTout(config, signal);
    } catch {
      if (!signal.aborted) console.warn('Passage du publieur en échec');
    }
    await attendre(config.intervalleMs ?? 60_000, undefined, { signal }).catch(() => {});
  }
}
