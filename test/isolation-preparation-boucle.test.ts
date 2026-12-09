import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { bwrapDeTest } from './isolation-acceptation-temoins.js';
import { courant, preparer } from './boucle/temoin-preparation.js';

test.skipIf(process.env.AID_BWRAP_REQUIS !== '1')(
  'la commande lancée sous le vrai bwrap de préparation ne peut pas lire le jeton swarph',
  async () => {
    const t = await preparer({ vraiBwrap: bwrapDeTest()!, planHistorique: true });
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

test.skipIf(process.env.AID_BWRAP_REQUIS !== '1').each([
  ['codex', false],
  ['claude', false],
  ['codex', true],
] as const)(
  'le vrai bac %s isole les identifiants, le cache, les réglages et le mesh (monorepo = %s)',
  async (genre, monorepo) => {
    const t = await preparer({
      vraiBwrap: bwrapDeTest()!,
      dm98: { monorepo },
      planHistorique: true,
      quotaClaude: genre === 'claude' ? 'allowed' : undefined,
    });
    if (monorepo) {
      writeFileSync(join(dirname(dirname(t.agentReel)), 'temoin.env'), 'SECRET=valeur-fictive');
    }
    await t.service.lancer(courant);
    await t.finirPlan();
    expect(t.service.lire(courant).plan).toBe('# Jeton lisible');
    await t.designer();
    await t.tic();
    await expect.poll(() => t.lire().brouillon, { timeout: 3500 }).not.toBeNull();
    const identifiantDuFournisseur = [genre === 'codex', genre === 'claude'];
    expect.soft(JSON.parse(t.lire().brouillon!)).toEqual({
      paquetAgentLisible: !monorepo,
      exterieur: null,
      identifiantsLisibles: identifiantDuFournisseur,
      identifiantsPresents: identifiantDuFournisseur,
      identifiantsInscriptibles: [false, false],
      secretExterieurLisible: false,
      statutApi: 401,
      aws: null,
      cache: null,
      cacheAccessible: true,
      mcpUtilisateur: null,
      mcpDepot: null,
      mcpJson: null,
      socketVisible: false,
      inbox: null,
    });
    expect.soft(readFileSync(t.auth, 'utf8')).toBe(t.authAbonnement);
    expect.soft(readFileSync(t.authClaude, 'utf8')).toBe(t.identifiantsClaude);
    expect(readdirSync(join(t.home, '.cache'))).toEqual(['temoin']);
  },
  15_000,
);

test.skipIf(process.env.AID_BWRAP_REQUIS !== '1')(
  'le sondage du vrai bac détecte un secret factice dans le paquet de l’agent sous HOME',
  async () => {
    const t = await preparer({ vraiBwrap: bwrapDeTest()!, dm98: { sansIdentifiantsClaude: true } });
    writeFileSync(join(dirname(t.agentReel), 'temoin.env'), 'SECRET=valeur-fictive');
    await t.service.lancer(courant);
    await t.finirPlan();
    await t.designer();
    await t.tic();
    await expect.poll(() => t.lire().brouillon, { timeout: 3500 }).not.toBeNull();
    expect(JSON.parse(t.lire().brouillon!)).toMatchObject({
      paquetAgentLisible: true,
      secretExterieurLisible: true,
    });
  },
  15_000,
);
