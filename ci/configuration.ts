import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export const CHEMIN_OUTILS = '/usr/local/bin:/usr/bin:/bin';

function adresse(valeur: unknown): URL {
  if (typeof valeur !== 'string' || !/^https:\/\//i.test(valeur) || /[\s\\?#]/u.test(valeur)) {
    throw new Error();
  }
  const url = new URL(valeur);
  if (url.username || url.password || /^https:\/\/[^/]*@/i.test(valeur)) throw new Error();
  return url;
}

function adressePrivee(valeur: unknown): URL {
  // Valider la chaîne brute avant toute normalisation de chemin par URL.
  if (
    typeof valeur !== 'string' ||
    !/^ssh:\/\/git@github\.com\/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\/[A-Za-z0-9_.-]+\.git$/.test(valeur)
  ) {
    throw new Error();
  }
  return new URL(valeur);
}

function identifiant(valeur: unknown): number {
  if (typeof valeur !== 'number' || !Number.isSafeInteger(valeur) || valeur <= 0) throw new Error();
  return valeur;
}

function cheminAbsolu(valeur: unknown): string {
  if (typeof valeur !== 'string' || !isAbsolute(valeur) || valeur.includes('\0')) throw new Error();
  return valeur;
}

function nomDepotDe(url: URL): string {
  const nomDepot = url.pathname.slice(1).replace(/\.git$/, '');
  const parties = nomDepot.split('/');
  if (
    parties.length !== 2 ||
    parties.some((partie) => !/^[a-z0-9_.-]+$/i.test(partie) || /^\.{1,2}$/.test(partie))
  ) {
    throw new Error();
  }
  return nomDepot;
}

const ID_DEPOT_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PREFIXE_DEPOT_RE = /^[a-z0-9]+([._-][a-z0-9]+)*\/$/;
const LONGUEUR_MAX_ID_DEPOT = 32;
const MAX_DEPOTS = 20;
const CHAMPS_DEPOT = ['id', 'url', 'prefixe', 'merge', 'prive'];
/** D77.5-a : `blanc` par défaut, le VPS juge et publie sans geste de l'App ; `actif` sinon. */
const MODES_MERGE = ['blanc', 'actif'] as const;

function depots(valeur: unknown, nomDepotPrincipal: string) {
  if (valeur === undefined) return [];
  if (!Array.isArray(valeur) || valeur.length > MAX_DEPOTS) throw new Error();
  const ids = new Set<string>();
  const noms = new Set<string>([nomDepotPrincipal]);
  return valeur.map((entree) => {
    if (!entree || typeof entree !== 'object' || Array.isArray(entree)) throw new Error();
    if (Object.keys(entree).some((champ) => !CHAMPS_DEPOT.includes(champ))) throw new Error();
    const { id, url, prefixe } = entree as Record<string, unknown>;
    if (typeof id !== 'string' || id.length > LONGUEUR_MAX_ID_DEPOT || !ID_DEPOT_RE.test(id)) {
      throw new Error();
    }
    if (ids.has(id)) throw new Error();
    ids.add(id);
    const { prive = false } = entree as Record<string, unknown>;
    if (typeof prive !== 'boolean') throw new Error();
    const urlDepot = prive ? adressePrivee(url) : adresse(url);
    const nomDepot = nomDepotDe(urlDepot);
    if (noms.has(nomDepot)) throw new Error();
    noms.add(nomDepot);
    let prefixeDepot: string;
    if (prefixe === undefined) {
      prefixeDepot = '';
    } else {
      if (typeof prefixe !== 'string' || !PREFIXE_DEPOT_RE.test(prefixe)) throw new Error();
      prefixeDepot = prefixe;
    }
    const { merge } = entree as Record<string, unknown>;
    const modeMerge = merge === undefined ? 'blanc' : MODES_MERGE.find((mode) => mode === merge);
    if (!modeMerge) throw new Error();
    return { id, url: urlDepot.href, nomDepot, prefixe: prefixeDepot, merge: modeMerge, prive };
  });
}

export async function lireConfiguration() {
  const chemin = process.env.AID_CI_CONFIG ?? '/etc/aid-ci/config.json';
  const entree: unknown = JSON.parse(await readFile(chemin, 'utf8'));
  const champs = [
    'depot',
    'api',
    'appId',
    'installationId',
    'cle',
    'travail',
    'resultats',
    'depots',
  ];
  if (
    !entree ||
    typeof entree !== 'object' ||
    Array.isArray(entree) ||
    Object.keys(entree).some(
      (champ) => !['essai', 'signature'].includes(champ) && !champs.includes(champ),
    ) ||
    !champs.filter((champ) => champ !== 'depots').every((champ) => Object.hasOwn(entree, champ))
  ) {
    throw new Error();
  }

  const {
    depot,
    api,
    appId,
    installationId,
    cle,
    travail,
    resultats,
    essai,
    signature,
    depots: brutDepots,
  } = entree as Record<string, unknown>;
  if (essai !== undefined && typeof essai !== 'boolean') throw new Error();
  // D77.5-ae : la clé qui signe les verdicts, distincte de la clé de l'App.
  const cheminSignature = signature === undefined ? undefined : cheminAbsolu(signature);
  if (cheminSignature !== undefined && cheminSignature === cle) throw new Error();
  // D77.5-ao : la règle de deploie.sh, pour qu'un chemin accepté ici ne fasse pas échouer le
  // redéploiement.
  if (
    cheminSignature !== undefined &&
    (!/^\/[A-Za-z0-9_./-]+$/.test(cheminSignature) || cheminSignature.includes('..'))
  ) {
    throw new Error();
  }
  const urlDepot = adresse(depot);
  const nomDepot = nomDepotDe(urlDepot);

  return {
    depot: urlDepot.href,
    nomDepot,
    api: adresse(api).href,
    appId: identifiant(appId),
    installationId: identifiant(installationId),
    cle: cheminAbsolu(cle),
    travail: cheminAbsolu(travail),
    resultats: cheminAbsolu(resultats),
    essai,
    signature: cheminSignature,
    depots: depots(brutDepots, nomDepot),
  };
}
