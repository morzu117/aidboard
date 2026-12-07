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

function identifiant(valeur: unknown): number {
  if (typeof valeur !== 'number' || !Number.isSafeInteger(valeur) || valeur <= 0) throw new Error();
  return valeur;
}

function cheminAbsolu(valeur: unknown): string {
  if (typeof valeur !== 'string' || !isAbsolute(valeur) || valeur.includes('\0')) throw new Error();
  return valeur;
}

export async function lireConfiguration() {
  const chemin = process.env.AID_CI_CONFIG ?? '/etc/aid-ci/config.json';
  const entree: unknown = JSON.parse(await readFile(chemin, 'utf8'));
  const champs = ['depot', 'api', 'appId', 'installationId', 'cle', 'travail', 'resultats'];
  if (
    !entree ||
    typeof entree !== 'object' ||
    Array.isArray(entree) ||
    Object.keys(entree).some((champ) => champ !== 'essai' && !champs.includes(champ)) ||
    !champs.every((champ) => Object.hasOwn(entree, champ))
  ) {
    throw new Error();
  }

  const { depot, api, appId, installationId, cle, travail, resultats, essai } = entree as Record<
    string,
    unknown
  >;
  if (essai !== undefined && typeof essai !== 'boolean') throw new Error();
  const urlDepot = adresse(depot);
  const nomDepot = urlDepot.pathname.slice(1).replace(/\.git$/, '');
  const parties = nomDepot.split('/');
  if (
    parties.length !== 2 ||
    parties.some((partie) => !/^[a-z0-9_.-]+$/i.test(partie) || /^\.{1,2}$/.test(partie))
  ) {
    throw new Error();
  }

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
  };
}
