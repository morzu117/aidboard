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
import { validerRevueStockee, type RevueDepot } from './revue-depot.js';
import { validerBilanDepot, type BilanDepot } from './superviseur.js';
import { construireVerdictDepot, type VerdictDepot } from './verdict-depot.js';

/** Un dépôt inscrit, vu du publieur : son identifiant court et son nom GitHub complet. */
export interface DepotPublie {
  readonly id: string;
  readonly nomDepot: string;
  readonly prive?: boolean;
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
  dossier: string;
  bilan: BilanDepot;
  resultats: ResultatDepot[];
}

/**
 * Ce qui a déjà été publié pour une tête : l'empreinte du verdict, sa date de jugement et l'état
 * de la publication. `publie: false` est une intention persistée avant toute écriture réseau
 * (D77.4-ab) : elle interdit la régression même après un arrêt brutal, et se republie au passage
 * suivant, ce qui répare une publication interrompue.
 */
interface Publication {
  empreinte: string;
  juge_le: string;
  publie: boolean;
}

/** Ce qu'un passage prépare pour une tête, verrou tenu, avant de parler au réseau. */
interface Prepare {
  verdict: VerdictDepot;
  contenu: string;
  empreinte: string;
  trace: string;
  lue: Publication | null;
}

/** Le jeton d'écriture de contenu, par dépôt inscrit, pour la durée de vie de la configuration. */
const jetonsParDepot = new WeakMap<ConfigPublieurDepots, Map<string, Jeton>>();
/**
 * Les verdicts déjà publiés par ce processus, par (dépôt, tête) : ils survivent à un échec
 * d'écriture de la trace, qui sinon ferait republier le même verdict au passage suivant (M1).
 */
const publicationsParConfig = new WeakMap<ConfigPublieurDepots, Map<string, Publication>>();
const NOM_TRACE = '.verdict-publie';
const AVERTISSEMENT_TRACE = 'Trace de publication non écrite pour le dépôt inscrit';
const AVERTISSEMENT_JETON = 'Jeton d’écriture indisponible pour le dépôt inscrit';
const AVERTISSEMENT_PUBLICATION = 'Publication du verdict impossible pour le dépôt inscrit';
/** Le passage en cours du publieur des dépôts : les passages se suivent, un seul à la fois (M3). */
let passagesDepots: Promise<number> = Promise.resolve(0);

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
      if (creation.ok) {
        void creation.body?.cancel().catch(() => {});
        return;
      }
      if (creation.status !== 422) {
        void creation.body?.cancel().catch(() => {});
        throw new ErreurApi(creation.status, `HTTP ${creation.status} /${base}/refs`);
      }
      // Seul le refus « la ref existe » autorise l'écrasement forcé (§4.2 du brief). Le corps
      // n'est lu que pour reconnaître ce message, et n'est jamais journalisé.
      const refus = (await creation.json().catch(() => null)) as { message?: unknown } | null;
      if (refus?.message !== 'Reference already exists') {
        throw new ErreurApi(422, `HTTP 422 /${base}/refs`);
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

/**
 * La revue du bilan (77.5.1), lue dans `_revue.json` (D77.5-q) : `null` si elle est absente, invalide ou
 * d'une autre identité que le bilan. Sans revue, aucun verdict n'est publié (D77.5-n).
 */
async function lireRevueDuBilan(dossier: string, bilan: BilanDepot): Promise<RevueDepot | null> {
  try {
    const lue = validerRevueStockee(
      JSON.parse(await readFile(join(dossier, '_revue.json'), 'utf8')),
    );
    if (
      lue?.depot === bilan.depot &&
      lue.tete === bilan.tete &&
      lue.main === bilan.main &&
      lue.empreinte === bilan.empreinte
    ) {
      return { chemins: lue.chemins, trop_large: lue.trop_large, illisible: lue.illisible };
    }
  } catch {
    // Une revue absente ou illisible ne donne aucun verdict.
  }
  return null;
}

async function lireResultatsDuBilan(
  dossier: string,
  bilan: BilanDepot,
): Promise<ResultatDepot[] | null> {
  const resultats: ResultatDepot[] = [];
  for (const job of bilan.jobs) {
    try {
      const lu = validerResultatDepot(
        JSON.parse(await readFile(join(dossier, `${job}.json`), 'utf8')),
      );
      // `<job>.json` doit porter son propre job et l'identité du bilan : deux fichiers
      // valides intervertis ne sont jamais publiés (M2).
      if (
        !lu ||
        lu.job !== job ||
        lu.depot !== bilan.depot ||
        lu.tete !== bilan.tete ||
        lu.main !== bilan.main ||
        lu.empreinte !== bilan.empreinte
      ) {
        return null;
      }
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
 * La revue n'entre pas dans ce choix (D77.5-t) : elle est exigée ensuite, pour le bilan retenu
 * seul ; si elle manque ou ne correspond pas, rien n'est publié, jamais un bilan plus ancien.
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
    const resultats = await lireResultatsDuBilan(dossier, bilan);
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
      meilleur = { verdict, recence, mtime, dossier, bilan, resultats };
    }
  }
  if (!meilleur) return null;
  const revue = await lireRevueDuBilan(meilleur.dossier, meilleur.bilan);
  if (!revue) return null;
  return construireVerdictDepot(
    meilleur.bilan,
    meilleur.resultats,
    new Date(meilleur.recence).toISOString(),
    revue,
  );
}

function empreinteVerdict(contenu: string): string {
  return createHash('sha256').update(contenu).digest('hex');
}

function memoirePublications(config: ConfigPublieurDepots): Map<string, Publication> {
  let connues = publicationsParConfig.get(config);
  if (!connues) {
    connues = new Map();
    publicationsParConfig.set(config, connues);
  }
  return connues;
}

function clePublication(depot: DepotPublie, tete: string): string {
  return `${depot.id}\u0000${tete}`;
}

/**
 * La trace est un JSON strict : empreinte du verdict, sa date de jugement et l'état de la
 * publication (B1, D77.4-ab). Une trace sans `publie` est du format précédent, qui ne s'écrivait
 * qu'après une publication réussie : elle se lit comme publiée. Tout autre contenu — fichier
 * tronqué ou illisible — vaut « rien publié de connu ».
 */
function lireTracePubliee(texte: string | null): Publication | null {
  if (texte === null) return null;
  try {
    const lu = JSON.parse(texte) as {
      empreinte?: unknown;
      juge_le?: unknown;
      publie?: unknown;
    } | null;
    if (
      !lu ||
      typeof lu !== 'object' ||
      typeof lu.empreinte !== 'string' ||
      !/^[0-9a-f]{64}$/.test(lu.empreinte) ||
      typeof lu.juge_le !== 'string' ||
      !Number.isFinite(Date.parse(lu.juge_le))
    ) {
      return null;
    }
    return {
      empreinte: lu.empreinte,
      juge_le: lu.juge_le,
      publie: typeof lu.publie === 'boolean' ? lu.publie : true,
    };
  } catch {
    return null;
  }
}

/** Écrit la trace d'une tête, verrou des résultats tenu le temps du seul remplacement. */
async function ecrireTracePublication(
  config: ConfigPublieurDepots,
  chemin: string,
  publication: Publication,
): Promise<void> {
  await avecResultats(config.resultats, () => ecrireTrace(chemin, JSON.stringify(publication)));
}

/**
 * Prépare la publication d'une tête, verrou tenu : lecture des bilans, des résultats et de la
 * trace. Le verrou n'est jamais tenu pendant les requêtes réseau (M3).
 */
async function preparerTete(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  tete: string,
): Promise<Prepare | null> {
  return avecResultats(config.resultats, async (racine) => {
    const dossierDepot = join(racine, 'depots', depot.id);
    const verdict = await verdictDeLaTete(dossierDepot, depot.id, tete);
    if (!verdict) return null;
    const contenu = `${JSON.stringify(verdict, null, 2)}\n`;
    const trace = join(dossierDepot, tete, NOM_TRACE);
    const lue = lireTracePubliee(await readFile(trace, 'utf8').catch(() => null));
    return { verdict, contenu, empreinte: empreinteVerdict(contenu), trace, lue };
  });
}

async function publierDepot(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  signal?: AbortSignal,
): Promise<number> {
  const tetes = await avecResultats(config.resultats, async (racine) => {
    try {
      const entrees = await readdir(join(racine, 'depots', depot.id), { withFileTypes: true });
      return entrees
        .filter((entree) => entree.isDirectory() && SHA_RE.test(entree.name))
        .map(({ name }) => name);
    } catch {
      return [];
    }
  });

  const connues = memoirePublications(config);
  let publies = 0;
  for (const tete of tetes) {
    if (signal?.aborted) return publies;

    const prepare = await preparerTete(config, depot, tete);
    if (!prepare) continue;

    const cle = clePublication(depot, tete);
    const deja = [connues.get(cle), prepare.lue].filter((v): v is Publication => Boolean(v));
    // Une intention restée à `publie: false` pour la même empreinte est republiée : c'est la
    // réparation d'une publication interrompue (D77.4-ab).
    if (deja.some(({ empreinte, publie }) => publie && empreinte === prepare.empreinte)) continue;
    // Un verdict antérieur au dernier publié ne reprend jamais la main, même après un
    // redémarrage : c'est la date gardée dans la trace qui le dit, publiée ou seulement
    // envisagée (B1, D77.4-ab).
    const publieLe = Math.max(...deja.map(({ juge_le }) => Date.parse(juge_le)), -Infinity);
    if (Number.isFinite(publieLe) && Date.parse(prepare.verdict.juge_le) < publieLe) continue;

    const publication = { empreinte: prepare.empreinte, juge_le: prepare.verdict.juge_le };
    // L'intention est persistée avant toute écriture réseau : sans elle, rien n'est publié pour
    // cette tête, qui attend le passage suivant (D77.4-ab). Les autres têtes continuent.
    try {
      await ecrireTracePublication(config, prepare.trace, { ...publication, publie: false });
    } catch {
      console.warn(`${AVERTISSEMENT_TRACE} ${depot.id}`);
      continue;
    }

    try {
      await ecrireRefVerdict(config, depot, prepare.verdict, prepare.contenu, signal);
    } catch (erreur) {
      if (signal?.aborted) return publies;
      if (depot.prive) {
        console.warn('Publication du verdict privé en échec');
        return publies;
      }
      const message = (erreur as Error).message;
      // Un dépôt absent de l'installation de l'App échoue ici : texte fixe, identifiant et code
      // HTTP, jamais le corps de la réponse, et les autres dépôts continuent.
      if (erreur instanceof ErreurApi && message.startsWith(AVERTISSEMENT_JETON)) {
        console.warn(message);
        return publies;
      }
      console.warn(`${AVERTISSEMENT_PUBLICATION} ${depot.id} : ${message}`);
      // Après une erreur d'API, les autres têtes de ce dépôt attendent le passage suivant : un
      // dépôt en panne ne consomme pas le passage des autres (M3).
      return publies;
    }

    publies++;
    connues.set(cle, { ...publication, publie: true });
    // L'échec d'écriture de la trace est isolé : la mémoire du processus évite la republication,
    // et les têtes comme les dépôts suivants continuent (M1). L'intention reste sur le disque :
    // au passage suivant d'un autre processus, le même verdict est republié, sans régression.
    try {
      await ecrireTracePublication(config, prepare.trace, { ...publication, publie: true });
    } catch {
      console.warn(`${AVERTISSEMENT_TRACE} ${depot.id}`);
    }
  }
  return publies;
}

async function passerDepots(config: ConfigPublieurDepots, signal?: AbortSignal): Promise<number> {
  let publies = 0;
  for (const depot of config.depots) {
    if (signal?.aborted) break;
    publies += await publierDepot(config, depot, signal);
  }
  return publies;
}

/**
 * Publie le verdict de chaque tête jugée des dépôts inscrits, et rend le nombre de publications.
 * Les passages se suivent : deux appels concurrents ne s'entrelacent jamais, sinon un passage
 * suspendu pendant le réseau écraserait la ref avec un verdict plus ancien (M3). Le verrou est
 * propre à ce publieur : il n'immobilise ni `avecResultats` ni le publieur d'aidboard.
 */
export async function publierDepots(
  config: ConfigPublieurDepots,
  signal?: AbortSignal,
): Promise<number> {
  const precedent = passagesDepots;
  const passage = (async () => {
    await precedent.catch(() => {});
    return passerDepots(config, signal);
  })();
  passagesDepots = passage;
  try {
    return await passage;
  } finally {
    if (passagesDepots === passage) passagesDepots = Promise.resolve(0);
  }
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
