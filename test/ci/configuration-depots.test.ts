import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lireConfiguration } from '../../ci/configuration.js';

let dossier: string;
let chemin: string;
let configurationEnvInitiale: string | undefined;

beforeEach(async () => {
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-config-depots-'));
  chemin = join(dossier, 'config.json');
  configurationEnvInitiale = process.env.AID_CI_CONFIG;
  process.env.AID_CI_CONFIG = chemin;
});

afterEach(async () => {
  if (configurationEnvInitiale === undefined) delete process.env.AID_CI_CONFIG;
  else process.env.AID_CI_CONFIG = configurationEnvInitiale;
  await rm(dossier, { recursive: true, force: true });
});

function base(depots?: unknown) {
  const config: Record<string, unknown> = {
    depot: 'https://example.com/exemple/projet.git',
    api: 'https://example.com/api/',
    appId: 982341,
    installationId: 982342,
    cle: join(dossier, 'cle-fictive.pem'),
    travail: join(dossier, 'travail'),
    resultats: join(dossier, 'resultats'),
  };
  if (depots !== undefined) config.depots = depots;
  return config;
}

async function ecrire(config: unknown) {
  await writeFile(chemin, JSON.stringify(config));
}

describe('inscription des dépôts dans la configuration (DM157, D77.4-b)', () => {
  it('sans depots, rend un tableau vide et laisse le reste inchangé', async () => {
    await ecrire(base());
    const configuration = await lireConfiguration();
    expect(configuration.depots).toEqual([]);
    expect(configuration.depot).toBe('https://example.com/exemple/projet.git');
  }, 1000);

  it('accepte un tableau depots vide', async () => {
    await ecrire(base([]));
    const configuration = await lireConfiguration();
    expect(configuration.depots).toEqual([]);
  }, 1000);

  it('accepte une entrée minimale avec le préfixe par défaut', async () => {
    await ecrire(base([{ id: 'exemple', url: 'https://example.com/autre/depot' }]));
    const configuration = await lireConfiguration();
    expect(configuration.depots).toEqual([
      {
        id: 'exemple',
        url: 'https://example.com/autre/depot',
        prive: false,
        nomDepot: 'autre/depot',
        prefixe: '',
        merge: 'blanc',
      },
    ]);
  }, 1000);

  it('accepte un préfixe explicite et normalise l’url avec .git', async () => {
    await ecrire(
      base([
        {
          id: 'exemple',
          url: 'https://example.com/autre/depot.git',
          prefixe: 'equipe.x-1/',
        },
      ]),
    );
    const configuration = await lireConfiguration();
    expect(configuration.depots).toEqual([
      {
        id: 'exemple',
        url: 'https://example.com/autre/depot.git',
        prive: false,
        nomDepot: 'autre/depot',
        prefixe: 'equipe.x-1/',
        merge: 'blanc',
      },
    ]);
  }, 1000);

  it('accepte 20 entrées', async () => {
    const depots = Array.from({ length: 20 }, (_, i) => ({
      id: `depot-${i}`,
      url: `https://example.com/org/depot-${i}`,
    }));
    await ecrire(base(depots));
    const configuration = await lireConfiguration();
    expect(configuration.depots).toHaveLength(20);
  }, 1000);

  it('refuse 21 entrées', async () => {
    const depots = Array.from({ length: 21 }, (_, i) => ({
      id: `depot-${i}`,
      url: `https://example.com/org/depot-${i}`,
    }));
    await ecrire(base(depots));
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);

  it.each([
    ['objet', { foo: 'bar' }],
    ['chaîne', 'depots'],
    ['nombre', 1],
  ])(
    'refuse depots non tableau (%s)',
    async (_label, valeur) => {
      await ecrire(base(valeur));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it.each([null, 'texte', 1, ['a'], true])(
    'refuse une entrée non objet : %j',
    async (entree) => {
      await ecrire(base([entree]));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it('refuse une clé inconnue dans une entrée', async () => {
    await ecrire(base([{ id: 'exemple', url: 'https://example.com/autre/depot', inconnue: true }]));
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);

  it.each([
    ['vide', ''],
    ['majuscule', 'Exemple'],
    ['tiret initial', '-exemple'],
    ['tiret final', 'exemple-'],
    ['double tiret', 'exemple--x'],
    ['33 caractères', 'a'.repeat(33)],
  ])(
    'refuse un id invalide (%s)',
    async (_label, id) => {
      await ecrire(base([{ id, url: 'https://example.com/autre/depot' }]));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it('accepte un id de 32 caractères', async () => {
    const id = 'a'.repeat(32);
    await ecrire(base([{ id, url: 'https://example.com/autre/depot' }]));
    const configuration = await lireConfiguration();
    expect(configuration.depots[0]!.id).toBe(id);
  }, 1000);

  it('refuse deux entrées avec le même id', async () => {
    await ecrire(
      base([
        { id: 'exemple', url: 'https://example.com/autre/depot' },
        { id: 'exemple', url: 'https://example.com/autre/depot2' },
      ]),
    );
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);

  it.each([
    ['http', 'http://example.com/autre/depot'],
    ['identifiants', 'https://user:pass@example.com/autre/depot'],
    ['un seul segment', 'https://example.com/autre'],
    ['trois segments', 'https://example.com/autre/depot/extra'],
    ['espace', 'https://example.com/autre/dep ot'],
    ['point d’interrogation', 'https://example.com/autre/depot?x=1'],
    ['ancre', 'https://example.com/autre/depot#x'],
    ['antislash', 'https://example.com/autre\\depot'],
  ])(
    'refuse une url invalide (%s)',
    async (_label, url) => {
      await ecrire(base([{ id: 'exemple', url }]));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it.each(['https://example.com/exemple/projet', 'https://example.com/exemple/projet.git'])(
    'refuse une url égale au dépôt principal : %s',
    async (url) => {
      await ecrire(base([{ id: 'exemple', url }]));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );

  it('refuse deux entrées dont l’url ne diffère que par .git', async () => {
    await ecrire(
      base([
        { id: 'un', url: 'https://example.com/autre/depot' },
        { id: 'deux', url: 'https://example.com/autre/depot.git' },
      ]),
    );
    await expect(lireConfiguration()).rejects.toThrow();
  }, 1000);

  it.each([
    ['sans barre finale', 'aid'],
    ['barre seule', '/'],
    ['avec ..', 'aid../'],
    ['majuscules', 'AID/'],
  ])(
    'refuse un préfixe invalide (%s)',
    async (_label, prefixe) => {
      await ecrire(base([{ id: 'exemple', url: 'https://example.com/autre/depot', prefixe }]));
      await expect(lireConfiguration()).rejects.toThrow();
    },
    1000,
  );
});

describe('transport des dépôts inscrits', () => {
  const url = 'ssh://git@github.com/exemple/prive.git';
  const https = 'https://github.com/exemple/prive.git';
  const prive = { id: 'prive', url, prive: true };
  const publicWeb = { id: 'public', url: https, prive: false };

  it('conserve le même nom et refuse un doublon entre les deux transports', async () => {
    await ecrire(base([publicWeb]));
    const publicLu = (await lireConfiguration()).depots[0];
    expect(publicLu).toMatchObject({ prive: false, nomDepot: 'exemple/prive' });
    await ecrire(base([prive]));
    expect((await lireConfiguration()).depots[0]).toEqual({
      ...publicLu,
      ...prive,
    });
    await ecrire(base([publicWeb, prive]));
    await expect(lireConfiguration()).rejects.toThrow();
  });

  it.each([
    { url },
    { url, prive: false },
    { url: https, prive: true },
    { url: https, prive: null },
    { url: https, prive: 0 },
    { url, prive: 'true' },
    ...[
      'ssh://git@github.com:22/exemple/prive.git',
      'ssh://autre@github.com/exemple/prive.git',
      'ssh://git@example.com/exemple/prive.git',
      'ssh://git@github.com/ex_emple/prive.git',
      'ssh://git@github.com/exemple/../exemple/prive.git',
      'ssh://git@github.com/exemple/pr%69ve.git',
      'ssh://git@github.com/exemple/prive',
      'ssh://git@github.com/exemple/...git',
      url + '?x',
      url + '#x',
      url + '/',
    ].map((adresse) => ({ url: adresse, prive: true })),
  ])('refuse %j', async (entree) => {
    await ecrire(base([{ id: 'exemple', ...entree }]));
    await expect(lireConfiguration()).rejects.toThrow();
  });
});
