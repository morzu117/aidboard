import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { lireInstanceDepot, SHA_RE } from './instance.js';
import { JOBS } from './jobs.js';
import { avecResultats, empreintePublication } from './publieur.js';
import { validerResultat } from './resultat.js';

export const JOUR_MS = 86_400_000;

async function dossierPurgeable(dossier: string, sha: string, limite: number): Promise<boolean> {
  const fichiers = await readdir(dossier, { withFileTypes: true });
  if (fichiers.length !== JOBS.length * 2 || !fichiers.every((fichier) => fichier.isFile())) {
    return false;
  }

  const noms = new Set(fichiers.map(({ name }) => name));
  for (const { cle } of JOBS) {
    const nom = `${cle}.json`;
    const marque = `.${cle}.publie`;
    if (!noms.has(nom) || !noms.has(marque)) return false;
    const fichier = join(dossier, nom);
    const trace = join(dossier, marque);
    if ((await lstat(fichier)).mtimeMs >= limite || (await lstat(trace)).mtimeMs >= limite) {
      return false;
    }
    let resultat;
    try {
      resultat = validerResultat(JSON.parse(await readFile(fichier, 'utf8')));
    } catch {
      return false;
    }
    if (
      !resultat ||
      resultat.sha !== sha ||
      resultat.cle !== cle ||
      Date.parse(resultat.fin) >= limite
    ) {
      return false;
    }
    const empreinte = empreintePublication(resultat);
    const publication = await readFile(trace, 'utf8');
    if (publication !== empreinte && publication !== `essai:${empreinte}`) return false;
  }
  return true;
}

export async function purger(
  resultats: string,
  tetesActuelles: ReadonlySet<string>,
  maintenant: number,
  jours = 30,
): Promise<void> {
  const limite = maintenant - jours * JOUR_MS;
  if (!Number.isFinite(limite) || jours < 0) throw new Error('Durée de rétention invalide');

  await avecResultats(resultats, async (racine) => {
    for (const entree of await readdir(racine, { withFileTypes: true })) {
      const sha = entree.name;
      if (
        !entree.isDirectory() ||
        sha.length !== 40 ||
        !SHA_RE.test(sha) ||
        tetesActuelles.has(sha)
      )
        continue;
      const dossier = join(racine, sha);
      if (await dossierPurgeable(dossier, sha, limite)) {
        await rm(dossier, { recursive: true });
      }
    }
  });
}

/** Un jour dépasse le délai maximal d'un job, y compris sa marge de démarrage. */
export async function purgerBundles(remise: string, maintenant: number): Promise<void> {
  for (const entree of await readdir(remise, { withFileTypes: true })) {
    const temporaire = entree.isDirectory() && /^\.(.+)\.bundle-[a-zA-Z0-9]{6}$/.exec(entree.name);
    const instance = temporaire
      ? temporaire[1]
      : entree.isFile() && /^(.+)\.bundle$/.exec(entree.name)?.[1];
    if (!instance || !lireInstanceDepot(instance)) continue;
    const chemin = join(remise, entree.name);
    if ((await lstat(chemin)).mtimeMs < maintenant - JOUR_MS) {
      await rm(chemin, { recursive: !!temporaire, force: true });
    }
  }
}
