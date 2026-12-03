import { expect, test } from 'vitest';
import { bwrapDeTest } from './isolation-acceptation-temoins.js';
import { courant, preparer } from './boucle/temoin-preparation.js';

test.skipIf(process.env.AID_BWRAP_REQUIS !== '1')(
  'la commande lancée sous le vrai bwrap de préparation ne peut pas lire le jeton swarph',
  async () => {
    const t = await preparer({ vraiBwrap: bwrapDeTest()! });
    await t.service.lancer(courant);
    await t.finirPlan();
    // Contrôle positif : même exécutable, même fichier factice, bac plan ordinaire.
    expect(t.service.lire(courant).plan).toBe('# Jeton lisible');
    await t.designer();
    await t.tic();
    await expect.poll(() => t.lire().brouillon, { timeout: 3500 }).toBe('# Jeton masqué');
  },
  15_000,
);
