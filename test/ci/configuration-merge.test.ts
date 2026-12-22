import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lireConfiguration } from '../../ci/configuration.js';

/*
 * Acceptation du 77.5.1 : le champ `merge` d'une entrée de `depots` (D77.5-a, lecture et
 * validation seulement). Choix du testeur : la configuration lue porte toujours `merge` dans
 * chaque entrée, `'blanc'` quand le champ est absent.
 */

let dossier: string;
let chemin: string;
let configurationEnvInitiale: string | undefined;

beforeEach(async () => {
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-config-merge-'));
  chemin = join(dossier, 'config.json');
  configurationEnvInitiale = process.env.AID_CI_CONFIG;
  process.env.AID_CI_CONFIG = chemin;
});

afterEach(async () => {
  if (configurationEnvInitiale === undefined) delete process.env.AID_CI_CONFIG;
  else process.env.AID_CI_CONFIG = configurationEnvInitiale;
  await rm(dossier, { recursive: true, force: true });
});

async function ecrireDepots(depots: unknown[]): Promise<void> {
  await writeFile(
    chemin,
    JSON.stringify({
      depot: 'https://example.com/exemple/projet.git',
      api: 'https://example.com/api/',
      appId: 982341,
      installationId: 982342,
      cle: join(dossier, 'cle-fictive.pem'),
      travail: join(dossier, 'travail'),
      resultats: join(dossier, 'resultats'),
      depots,
    }),
  );
}

const entree = { id: 'exemple', url: 'https://example.com/autre/depot', prefixe: 'aid/' };

describe('mode de merge par dépôt inscrit (D77.5-a)', () => {
  it('sans merge, le dépôt est en blanc', async () => {
    await ecrireDepots([entree]);
    const configuration = await lireConfiguration();
    expect(configuration.depots).toEqual([
      {
        id: 'exemple',
        url: 'https://example.com/autre/depot',
        prive: false,
        nomDepot: 'autre/depot',
        prefixe: 'aid/',
        merge: 'blanc',
      },
    ]);
  }, 1000);

  it.each(['blanc', 'actif'])(
    'accepte merge = %s',
    async (merge) => {
      await ecrireDepots([{ ...entree, merge }]);
      const configuration = await lireConfiguration();
      expect(configuration.depots).toEqual([
        {
          id: 'exemple',
          url: 'https://example.com/autre/depot',
          nomDepot: 'autre/depot',
          prefixe: 'aid/',
          prive: false,
          merge,
        },
      ]);
    },
    1000,
  );

  it('chaque entrée garde son propre mode', async () => {
    await ecrireDepots([
      { id: 'un', url: 'https://example.com/org/un', merge: 'actif' },
      { id: 'deux', url: 'https://example.com/org/deux' },
      { id: 'trois', url: 'https://example.com/org/trois', merge: 'blanc' },
    ]);
    const configuration = await lireConfiguration();
    expect(
      (configuration.depots as { id: string; merge?: unknown }[]).map(({ id, merge }) => [
        id,
        merge,
      ]),
    ).toEqual([
      ['un', 'actif'],
      ['deux', 'blanc'],
      ['trois', 'blanc'],
    ]);
  }, 1000);

  it.each([
    ['majuscules', 'Actif'],
    ['espace', 'actif '],
    ['chaîne vide', ''],
    ['autre mot', 'auto'],
    ['booléen vrai', true],
    ['booléen faux', false],
    ['null', null],
    ['nombre', 1],
    ['objet', { mode: 'actif' }],
    ['tableau', ['actif']],
  ])(
    'refuse merge invalide (%s)',
    async (_label, merge) => {
      await ecrireDepots([{ ...entree, merge }]);
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it('refuse toujours un champ inconnu dans une entrée, merge présent ou non', async () => {
    await ecrireDepots([{ ...entree, merge: 'actif', signature: '/etc/aid-ci/cle' }]);
    await expect(lireConfiguration()).rejects.toThrow();
    await ecrireDepots([{ ...entree, mode: 'actif' }]);
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);

  it('merge n’est pas un champ de premier niveau', async () => {
    await writeFile(
      chemin,
      JSON.stringify({
        depot: 'https://example.com/exemple/projet.git',
        api: 'https://example.com/api/',
        appId: 982341,
        installationId: 982342,
        cle: join(dossier, 'cle-fictive.pem'),
        travail: join(dossier, 'travail'),
        resultats: join(dossier, 'resultats'),
        merge: 'actif',
      }),
    );
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);
});
