import { CHEMIN_OUTILS, lireConfiguration } from './configuration.js';
import { publieur } from './publieur.js';
import { publieurDepots } from './publieur-depots.js';
import { REMISE } from './ssh-lecture.js';
import { superviser } from './superviseur.js';

async function principal(): Promise<void> {
  let config;
  try {
    config = await lireConfiguration();
  } catch {
    console.error('Configuration de CI invalide ou illisible');
    process.exitCode = 1;
    return;
  }

  const controleur = new AbortController();
  const arreter = () => controleur.abort();
  process.on('SIGTERM', arreter);
  try {
    const { depot, nomDepot, travail, resultats, api, appId, installationId, cle, essai } = config;
    const boucles = [
      superviser(
        {
          depot,
          travail,
          remise: REMISE,
          resultats,
          chemin: CHEMIN_OUTILS,
          depots: config.depots.map(({ id, url, prefixe, prive }) => ({ id, url, prefixe, prive })),
        },
        controleur.signal,
      ),
      publieur(
        { depot: nomDepot, api, appId, installationId, cle, resultats, essai },
        controleur.signal,
      ),
      ...(config.depots.length
        ? [
            publieurDepots(
              {
                api,
                appId,
                cle,
                installationId,
                resultats,
                signature: config.signature,
                depots: config.depots.map(({ id, nomDepot, prive }) => ({ id, nomDepot, prive })),
              },
              controleur.signal,
            ),
          ]
        : []),
    ];
    try {
      await Promise.race(boucles);
    } finally {
      arreter();
      if ((await Promise.allSettled(boucles)).some(({ status }) => status === 'rejected')) {
        console.error('Échec du service de statut de CI');
        process.exitCode = 1;
      }
    }
  } catch {
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGTERM', arreter);
  }
}

await principal();
