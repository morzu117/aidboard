import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lireConfiguration } from '../../ci/configuration.js';

/*
 * Acceptation du 77.5.2 : le champ de premier niveau `signature` de `/etc/aid-ci/config.json`
 * (D77.5-ae), chemin absolu de la clé ed25519 qui signe le commit de verdict.
 * Choix du testeur :
 * - absent, la configuration lue n'a pas de `signature` (valeur `undefined`), le reste est
 *   inchangé ;
 * - présent, c'est un chemin absolu sans NUL, rendu tel quel ;
 * - le même chemin que `cle` est refusé : la clé de signature est distincte de celle de l'App.
 */

let dossier: string;
let chemin: string;
let configurationEnvInitiale: string | undefined;

beforeEach(async () => {
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-config-signature-'));
  chemin = join(dossier, 'config.json');
  configurationEnvInitiale = process.env.AID_CI_CONFIG;
  process.env.AID_CI_CONFIG = chemin;
});

afterEach(async () => {
  if (configurationEnvInitiale === undefined) delete process.env.AID_CI_CONFIG;
  else process.env.AID_CI_CONFIG = configurationEnvInitiale;
  await rm(dossier, { recursive: true, force: true });
});

function base(): Record<string, unknown> {
  return {
    depot: 'https://example.com/exemple/projet.git',
    api: 'https://example.com/api/',
    appId: 982341,
    installationId: 982342,
    cle: join(dossier, 'cle-fictive.pem'),
    travail: join(dossier, 'travail'),
    resultats: join(dossier, 'resultats'),
  };
}

async function lire(champs: Record<string, unknown>): Promise<Record<string, unknown>> {
  await writeFile(chemin, JSON.stringify({ ...base(), ...champs }));
  return (await lireConfiguration()) as unknown as Record<string, unknown>;
}

describe('champ signature de la configuration (D77.5-ae)', () => {
  it('absent : accepté, aucune signature, le reste inchangé', async () => {
    const configuration = await lire({});
    expect(configuration.signature).toBeUndefined();
    expect(configuration).toEqual({
      depot: 'https://example.com/exemple/projet.git',
      nomDepot: 'exemple/projet',
      api: 'https://example.com/api/',
      appId: 982341,
      installationId: 982342,
      cle: join(dossier, 'cle-fictive.pem'),
      travail: join(dossier, 'travail'),
      resultats: join(dossier, 'resultats'),
      essai: undefined,
      depots: [],
    });
  }, 1000);

  it('présent avec un chemin absolu : rendu tel quel', async () => {
    const configuration = await lire({ signature: '/etc/aid-ci/verdict_ed25519' });
    expect(configuration.signature).toBe('/etc/aid-ci/verdict_ed25519');
    expect(configuration.cle).toBe(join(dossier, 'cle-fictive.pem'));
  }, 1000);

  it('présent avec des dépôts inscrits : les deux champs sont lus', async () => {
    const configuration = await lire({
      signature: '/etc/aid-ci/verdict_ed25519',
      depots: [{ id: 'exemple', url: 'https://example.com/autre/depot' }],
    });
    expect(configuration.signature).toBe('/etc/aid-ci/verdict_ed25519');
    expect(configuration.depots).toHaveLength(1);
  }, 1000);

  it.each([
    ['un chemin relatif', 'aid-ci/verdict_ed25519'],
    ['un chemin relatif pointé', './verdict_ed25519'],
    ['une chaîne vide', ''],
    ['un NUL', '/etc/aid-ci/verdict\0ed25519'],
    ['un nombre', 42],
    ['null', null],
    ['un booléen', true],
    ['un tableau', ['/etc/aid-ci/verdict_ed25519']],
    ['un objet', { chemin: '/etc/aid-ci/verdict_ed25519' }],
  ])(
    'refuse signature avec %s',
    async (_cas, signature) => {
      await expect(lire({ signature })).rejects.toThrow();
    },
    1000,
  );

  it('refuse une signature égale à la clé de l’App (choix du testeur)', async () => {
    await expect(lire({ signature: join(dossier, 'cle-fictive.pem') })).rejects.toThrow();
  }, 1000);

  it.each([{ signatures: '/etc/aid-ci/verdict_ed25519' }, { signature_cle: '/etc/aid-ci/x' }])(
    'un champ inconnu reste refusé : %j',
    async (champs) => {
      await expect(lire({ signature: '/etc/aid-ci/verdict_ed25519', ...champs })).rejects.toThrow();
      await expect(lire(champs)).rejects.toThrow();
    },
    1000,
  );
});

// 77.5.2, D77.5-ao (tri de la passe 1 de Codex, constat 5) : configuration.ts applique au chemin
// `signature` la règle de deploie.sh, `^/[A-Za-z0-9_./-]+$` sans `..`. Choix du testeur : comme
// deploie.sh refuse toute occurrence de `..`, et non le seul segment, un `..` à l'intérieur d'un
// nom est refusé aussi ; sinon le service accepterait un chemin dont le redéploiement est refusé.
describe('chemin signature, même règle que deploie.sh (D77.5-ao)', () => {
  it.each([
    ['une espace', '/etc/aid-ci/verdict ed25519'],
    ['un segment ..', '/etc/aid-ci/../aid-ci/verdict_ed25519'],
    ['un .. final', '/etc/aid-ci/..'],
    ['un .. dans un nom', '/etc/aid-ci/verdict..ed25519'],
    ['un caractère non ASCII', '/etc/aid-ci/clé_ed25519'],
  ])(
    'refuse signature avec %s',
    async (_cas, signature) => {
      await expect(lire({ signature })).rejects.toThrow();
    },
    1000,
  );
});
