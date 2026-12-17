import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { SHA_RE } from './instance.js';
import {
  adresseApi,
  avecResultats,
  ecrireTrace,
  MARGE_EXPIRATION_MS,
  nomDepot as nomCourtDepot,
  poster,
  signerJwt,
  type ConfigPublieur,
} from './publieur.js';
import { validerResultatDepot, type ResultatDepot } from './resultat-depot.js';
import { validerBilanDepot } from './superviseur.js';
import { construireVerdictDepot, type VerdictDepot } from './verdict-depot.js';

/** Un dépôt inscrit, vu du publieur : son identifiant court et son nom GitHub complet. */
export interface DepotPublie {
  readonly id: string;
  readonly nomDepot: string;
}

export interface ConfigPublieurDepots {
  api: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  depots: readonly DepotPublie[];
  intervalleMs?: number;
  maintenant?: () => number;
}

interface Jeton {
  valeur: string;
  expiration: number;
}

interface Candidat {
  verdict: VerdictDepot;
  recence: number;
  mtime: number;
}

/** Le jeton d'écriture de contenu, par dépôt inscrit, pour la durée de vie de la configuration. */
const jetonsParDepot = new WeakMap<ConfigPublieurDepots, Map<string, Jeton>>();
const NOM_TRACE = '.verdict-publie';
const AVERTISSEMENT_JETON = 'Jeton d’écriture indisponible pour le dépôt inscrit';
const AVERTISSEMENT_PUBLICATION = 'Publication du verdict impossible pour le dépôt inscrit';

/** Une erreur HTTP d'un appel à l'API, réduite à son code : le corps n'est jamais conservé. */
class ErreurApi extends Error {
  constructor(
    readonly statut: number,
    message: string,
  ) {
    super(message);
  }
}

function maintenant(config: ConfigPublieurDepots): number {
  return (config.maintenant ?? Date.now)();
}

function configJwt(config: ConfigPublieurDepots, depot: DepotPublie): ConfigPublieur {
  return {
    api: config.api,
    depot: depot.nomDepot,
    appId: config.appId,
    installationId: config.installationId,
    cle: config.cle,
    resultats: config.resultats,
    maintenant: config.maintenant,
  };
}

function oublierJeton(config: ConfigPublieurDepots, id: string): void {
  jetonsParDepot.get(config)?.delete(id);
}

/**
 * Un jeton restreint au seul dépôt inscrit et à l'écriture du contenu (D77.4, §4.3 du brief),
 * gardé en cache par dépôt jusqu'à son expiration moins la marge.
 */
async function jetonDepot(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  signal?: AbortSignal,
): Promise<string> {
  const api = adresseApi(config.api);
  const court = nomCourtDepot(depot.nomDepot);
  if (![config.appId, config.installationId].every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error('Identifiants de l’App invalides');
  }

  let cache = jetonsParDepot.get(config);
  if (!cache) {
    cache = new Map();
    jetonsParDepot.set(config, cache);
  }
  const connu = cache.get(depot.id);
  if (connu && connu.expiration - maintenant(config) > MARGE_EXPIRATION_MS) return connu.valeur;

  const route = `app/installations/${config.installationId}/access_tokens`;
  const jwt = await signerJwt(configJwt(config, depot));
  const reponse = await poster(
    api,
    route,
    jwt,
    { repositories: [court], permissions: { contents: 'write' } },
    signal,
  );
  if (!reponse.ok) {
    void reponse.body?.cancel().catch(() => {});
    throw new ErreurApi(
      reponse.status,
      `${AVERTISSEMENT_JETON} ${depot.id} (HTTP ${reponse.status})`,
    );
  }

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
    throw new Error(`${AVERTISSEMENT_JETON} ${depot.id} (réponse invalide)`);
  }
  cache.set(depot.id, { valeur: donnees.token, expiration });
  return donnees.token;
}

async function patcher(
  api: URL,
  route: string,
  autorisation: string,
  corps: object,
  signal?: AbortSignal,
): Promise<Response> {
  const delai = AbortSignal.timeout(30_000);
  try {
    return await fetch(new URL(route, api), {
      method: 'PATCH',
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

async function lireSha(reponse: Response, route: string): Promise<string> {
  const donnees = (await reponse.json().catch(() => null)) as { sha?: unknown } | null;
  if (typeof donnees?.sha !== 'string' || !donnees.sha) {
    throw new Error(`Réponse invalide sur /${route}`);
  }
  return donnees.sha;
}

async function creerObjet(
  api: URL,
  route: string,
  jeton: string,
  corps: object,
  signal?: AbortSignal,
): Promise<string> {
  const reponse = await poster(api, route, jeton, corps, signal);
  if (!reponse.ok) {
    void reponse.body?.cancel().catch(() => {});
    throw new ErreurApi(reponse.status, `HTTP ${reponse.status} /${route}`);
  }
  return lireSha(reponse, route);
}

/**
 * Écrit `refs/aid-ci/<tête>` par l'API Git Data (§4.2 du brief) : blob, arbre sans `base_tree`,
 * commit sans parent, puis création de la ref ; sur 422 (la ref existe), mise à jour forcée.
 * Hors de `refs/heads`, GitHub ne contrôle pas le fast-forward : `force` ne détecte rien, c'est
 * le publieur unique et le choix du bilan le plus récent qui garantissent l'ordre.
 */
async function ecrireRefVerdict(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  verdict: VerdictDepot,
  contenu: string,
  signal?: AbortSignal,
): Promise<void> {
  const api = adresseApi(config.api);
  const base = `repos/${depot.nomDepot}/git`;

  for (let essai = 0; essai < 2; essai++) {
    const jeton = await jetonDepot(config, depot, signal);
    try {
      const blob = await creerObjet(
        api,
        `${base}/blobs`,
        jeton,
        { content: contenu, encoding: 'utf-8' },
        signal,
      );
      const arbre = await creerObjet(
        api,
        `${base}/trees`,
        jeton,
        { tree: [{ path: 'verdict.json', mode: '100644', type: 'blob', sha: blob }] },
        signal,
      );
      const commit = await creerObjet(
        api,
        `${base}/commits`,
        jeton,
        {
          message: `aid-ci ${verdict.conclusion} ${verdict.tete}`,
          tree: arbre,
          parents: [],
        },
        signal,
      );

      const ref = `refs/aid-ci/${verdict.tete}`;
      const creation = await poster(api, `${base}/refs`, jeton, { ref, sha: commit }, signal);
      void creation.body?.cancel().catch(() => {});
      if (creation.ok) return;
      if (creation.status !== 422) {
        throw new ErreurApi(creation.status, `HTTP ${creation.status} /${base}/refs`);
      }

      const route = `${base}/refs/aid-ci/${verdict.tete}`;
      const mise = await patcher(api, route, jeton, { sha: commit, force: true }, signal);
      void mise.body?.cancel().catch(() => {});
      if (!mise.ok) throw new ErreurApi(mise.status, `HTTP ${mise.status} /${route}`);
      return;
    } catch (erreur) {
      const expire = erreur instanceof ErreurApi && erreur.statut === 401;
      if (!expire || essai === 1) throw erreur;
      oublierJeton(config, depot.id);
    }
  }
}

async function lireBilanValide(dossier: string, id: string, tete: string, empreinte: string) {
  try {
    const bilan = validerBilanDepot(
      JSON.parse(await readFile(join(dossier, 'bilan.json'), 'utf8')),
    );
    if (bilan?.depot === id && bilan.tete === tete && bilan.empreinte === empreinte) return bilan;
  } catch {
    // Un bilan absent ou illisible n'est jamais publié.
  }
  return null;
}

async function lireResultatsDuBilan(
  dossier: string,
  jobs: readonly string[],
): Promise<ResultatDepot[] | null> {
  const resultats: ResultatDepot[] = [];
  for (const job of jobs) {
    try {
      const lu = validerResultatDepot(
        JSON.parse(await readFile(join(dossier, `${job}.json`), 'utf8')),
      );
      if (!lu) return null;
      resultats.push(lu);
    } catch {
      return null;
    }
  }
  return resultats;
}

/**
 * Le verdict à publier pour une tête : celui du bilan le plus récent (D77.4-z), c'est-à-dire
 * celui dont le plus grand `fin` de ses jobs est le plus tardif, le mtime de `bilan.json`
 * départageant les ex æquo. Un bilan invalide ou dont le verdict ne se construit pas est ignoré.
 */
async function verdictDeLaTete(
  dossierDepot: string,
  id: string,
  tete: string,
): Promise<VerdictDepot | null> {
  let entrees;
  try {
    entrees = await readdir(join(dossierDepot, tete), { withFileTypes: true });
  } catch {
    return null;
  }

  let meilleur: Candidat | null = null;
  for (const entree of entrees) {
    const empreinte = entree.name;
    if (!entree.isDirectory() || !SHA_RE.test(empreinte)) continue;
    const dossier = join(dossierDepot, tete, empreinte);

    const bilan = await lireBilanValide(dossier, id, tete, empreinte);
    if (!bilan) continue;
    const resultats = await lireResultatsDuBilan(dossier, bilan.jobs);
    if (!resultats || resultats.length === 0) continue;

    const recence = Math.max(...resultats.map(({ fin }) => Date.parse(fin)));
    if (!Number.isFinite(recence)) continue;
    // `juge_le` est l'instant du dernier job : le verdict d'un même bilan ne change pas d'un
    // passage à l'autre, sans quoi la trace de publication ne retiendrait jamais rien.
    const verdict = construireVerdictDepot(bilan, resultats, new Date(recence).toISOString());
    if (!verdict) continue;

    const mtime = await stat(join(dossier, 'bilan.json')).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    );
    if (
      !meilleur ||
      recence > meilleur.recence ||
      (recence === meilleur.recence && mtime > meilleur.mtime)
    ) {
      meilleur = { verdict, recence, mtime };
    }
  }
  return meilleur?.verdict ?? null;
}

function empreinteVerdict(contenu: string): string {
  return createHash('sha256').update(contenu).digest('hex');
}

async function publierDepot(
  config: ConfigPublieurDepots,
  racine: string,
  depot: DepotPublie,
  signal?: AbortSignal,
): Promise<number> {
  const dossierDepot = join(racine, 'depots', depot.id);
  let tetes;
  try {
    tetes = await readdir(dossierDepot, { withFileTypes: true });
  } catch {
    return 0;
  }

  let publies = 0;
  for (const entree of tetes) {
    if (signal?.aborted) return publies;
    if (!entree.isDirectory() || !SHA_RE.test(entree.name)) continue;

    const verdict = await verdictDeLaTete(dossierDepot, depot.id, entree.name);
    if (!verdict) continue;

    const contenu = `${JSON.stringify(verdict, null, 2)}\n`;
    const empreinte = empreinteVerdict(contenu);
    const trace = join(dossierDepot, entree.name, NOM_TRACE);
    if ((await readFile(trace, 'utf8').catch(() => null)) === empreinte) continue;

    try {
      await ecrireRefVerdict(config, depot, verdict, contenu, signal);
    } catch (erreur) {
      if (signal?.aborted) return publies;
      const message = (erreur as Error).message;
      // Un dépôt absent de l'installation de l'App échoue ici : texte fixe, identifiant et code
      // HTTP, jamais le corps de la réponse, et les autres dépôts continuent.
      if (erreur instanceof ErreurApi && message.startsWith(AVERTISSEMENT_JETON)) {
        console.warn(message);
        return publies;
      }
      console.warn(`${AVERTISSEMENT_PUBLICATION} ${depot.id} : ${message}`);
      continue;
    }

    await ecrireTrace(trace, empreinte);
    publies++;
  }
  return publies;
}

/** Publie le verdict de chaque tête jugée des dépôts inscrits, et rend le nombre de publications. */
export async function publierDepots(
  config: ConfigPublieurDepots,
  signal?: AbortSignal,
): Promise<number> {
  return avecResultats(config.resultats, async (racine) => {
    let publies = 0;
    for (const depot of config.depots) {
      if (signal?.aborted) break;
      publies += await publierDepot(config, racine, depot, signal);
    }
    return publies;
  });
}

export async function publieurDepots(
  config: ConfigPublieurDepots,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await publierDepots(config, signal);
    } catch {
      if (!signal.aborted) console.warn('Passage du publieur des dépôts inscrits en échec');
    }
    await attendre(config.intervalleMs ?? 60_000, undefined, { signal }).catch(() => {});
  }
}
