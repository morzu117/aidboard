import { userInfo } from 'node:os';
import { CHEMIN_OUTILS, lireConfiguration } from './configuration.js';
import { lireInstance, lireInstanceDepot } from './instance.js';
import { CODE_PANNE_HOTE } from './jobs.js';
import { lancer } from './lanceur.js';

async function principal(): Promise<number> {
  const [, , instance, ...surplus] = process.argv;
  if (
    !instance ||
    surplus.length !== 0 ||
    (!lireInstance(instance) && !lireInstanceDepot(instance))
  ) {
    console.error('Instance de CI invalide');
    return CODE_PANNE_HOTE;
  }

  let config;
  try {
    config = await lireConfiguration();
  } catch {
    console.error('Configuration de CI invalide ou illisible');
    return CODE_PANNE_HOTE;
  }

  try {
    const uid = process.getuid!();
    return await lancer(instance, {
      depot: config.depot,
      travail: config.travail,
      installation: import.meta.dirname,
      chemin: CHEMIN_OUTILS,
      domicile: userInfo().homedir,
      repertoireExecution: `/run/user/${uid}`,
      depots: config.depots.map(({ id, url, prive }) => ({ id, url, prive })),
    });
  } catch {
    console.error('Échec du lanceur de CI');
    return CODE_PANNE_HOTE;
  }
}

process.exitCode = await principal();
