import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

const racine = resolve(import.meta.dirname, '../..');
const recettes = ['Containerfile.node', 'Containerfile.python', 'Containerfile.e2e'];
const ressources = ['seccomp.json', 'Containerfile', 'Containerfile.labo', 'docker-imbrique'];
const sorties = ['lanceur.mjs', 'statut.mjs'];
let chantier: string;
let installation: string;

function npm(args: string[], cwd: string) {
  return spawnSync('npm', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      npm_config_cache: join(installation, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
    },
  });
}

beforeAll(async () => {
  chantier = await mkdtemp(join(tmpdir(), 'aid-ci-build-'));
  installation = await mkdtemp(join(tmpdir(), 'aid-ci-paquet-'));
  // Copie le projet courant, y compris les nouveaux scripts de build encore non suivis.
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: racine,
    encoding: 'utf8',
  });
  expect(git.status, git.stderr).toBe(0);
  for (const entree of new Set(git.stdout.split('\0').filter(Boolean))) {
    if (entree.startsWith('dist-ci/')) continue;
    const destination = join(chantier, entree);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(racine, entree), destination, { verbatimSymlinks: true }).catch(
      (erreur: NodeJS.ErrnoException) => {
        if (erreur.code !== 'ENOENT') throw erreur;
      },
    );
  }
  await symlink(join(racine, 'node_modules'), join(chantier, 'node_modules'), 'dir');
}, 30_000);

afterAll(async () => {
  await Promise.all(
    [chantier, installation]
      .filter(Boolean)
      .map((dossier) => rm(dossier, { recursive: true, force: true })),
  );
});

it('ignore dist-ci même si un fichier y est déjà suivi', () => {
  const git = spawnSync('git', ['check-ignore', '--no-index', 'dist-ci/lanceur.mjs'], {
    cwd: racine,
  });
  expect(git.status, 'dist-ci doit être ignoré par git').toBe(0);
});

it('exclut une vraie entrée dist-ci de npm pack --dry-run', async () => {
  await mkdir(join(chantier, 'dist-ci'), { recursive: true });
  for (const fichier of [...sorties, ...ressources, ...recettes]) {
    await writeFile(join(chantier, 'dist-ci', fichier), '');
  }
  try {
    const paquet = npm(['pack', '--dry-run', '--ignore-scripts', '--json'], chantier);
    expect(paquet.status, paquet.stderr).toBe(0);
    const [inventaire] = JSON.parse(paquet.stdout) as Array<{ files: Array<{ path: string }> }>;
    expect(inventaire!.files.filter(({ path }) => path.startsWith('dist-ci/'))).toEqual([]);
  } finally {
    await rm(join(chantier, 'dist-ci'), { recursive: true, force: true });
  }
});

it('intègre les recettes des images déclarables au paquet construit (D77.4-i)', async () => {
  const build = npm(['run', 'build:ci'], chantier);
  expect(build.status, build.stderr || 'npm run build:ci doit produire le paquet').toBe(0);
  const dist = join(chantier, 'dist-ci');
  expect(await readdir(dist)).toEqual(expect.arrayContaining(recettes));
  for (const ressource of recettes) {
    expect(await readFile(join(dist, ressource))).toEqual(
      await readFile(join(racine, 'ci', ressource)),
    );
  }
}, 30_000);

it('construit le paquet autonome et fait refuser hors ligne chaque configuration invalide', async () => {
  const build = npm(['run', 'build:ci'], chantier);
  expect(build.status, build.stderr || 'npm run build:ci doit produire le paquet').toBe(0);
  const dist = join(chantier, 'dist-ci');
  expect(await readdir(dist)).toEqual(expect.arrayContaining([...sorties, ...ressources]));
  for (const ressource of ressources) {
    expect(await readFile(join(dist, ressource))).toEqual(
      await readFile(join(racine, 'ci', ressource)),
    );
  }
  await cp(dist, installation, { recursive: true });
  await rm(chantier, { recursive: true, force: true });

  const config = {
    depot: 'https://example.com/exemple/projet.git',
    api: 'https://example.com/api/',
    appId: 982341,
    installationId: 982342,
    cle: join(installation, 'cle-fictive.pem'),
    resultats: join(installation, 'resultats'),
    travail: join(installation, 'travail'),
  };
  const cheminConfig = join(installation, 'config.json');
  const garde = join(installation, 'hors-ligne.mjs');
  await writeFile(
    garde,
    `
    import { Socket } from 'node:net';
    import * as Module from 'node:module';
    Socket.prototype.connect = () => { throw new Error('Réseau interdit'); };
    globalThis.fetch = () => { throw new Error('Réseau interdit'); };
    Module.registerHooks?.({
      resolve(specifier, context, next) {
        const resultat = next(specifier, context);
        if (context.parentURL?.endsWith('/lanceur.mjs') || context.parentURL?.endsWith('/statut.mjs')) {
          if (!resultat.url.startsWith('node:')) throw new Error('Import hors du paquet');
        }
        return resultat;
      }
    });
  `,
  );
  const casInvalides = [
    { ...config, champInconnu: 'valeur-fictive-inconnue' },
    ...Object.keys(config).map((champ) => ({ ...config, [champ]: undefined })),
    { ...config, depot: 'http://example.com/exemple/projet.git' },
    { ...config, depot: 'https://fictif:masque@example.com/exemple/projet.git' },
    { ...config, api: 'api-fictive-invalide' },
    { ...config, appId: 'id-fictif' },
    { ...config, installationId: -982342 },
    { ...config, cle: 'cle-relative.pem' },
    { ...config, resultats: 'resultats-relatifs' },
    { ...config, travail: 'travail-relatif' },
  ];

  for (const sortie of sorties) {
    const source = await readFile(join(installation, sortie), 'utf8');
    for (const importation of source.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"]([^'"]+)['"]/g,
    )) {
      expect(isBuiltin(importation[1]!), 'Seuls les modules natifs de Node restent externes').toBe(
        true,
      );
    }
    expect(source).toContain('/etc/aid-ci/config.json');
    const args = sortie === 'lanceur.mjs' ? [`${'a'.repeat(40)}-gate-22`] : [];
    for (const invalide of casInvalides) {
      await writeFile(cheminConfig, JSON.stringify(invalide));
      const resultat = spawnSync(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=' + installation,
          '--allow-fs-write=' + installation,
          '--import',
          garde,
          join(installation, sortie),
          ...args,
        ],
        {
          cwd: installation,
          encoding: 'utf8',
          timeout: 1500,
          env: { AID_CI_CONFIG: cheminConfig, PATH: installation },
        },
      );
      expect(resultat.error).toBeUndefined();
      expect(resultat.signal).toBeNull();
      if (sortie === 'lanceur.mjs') expect(resultat.status).toBe(86);
      else expect(resultat.status).not.toBe(0);
      const message = resultat.stdout + resultat.stderr;
      expect(message).toMatch(/config/i);
      expect(message).not.toMatch(
        /ERR_MODULE_NOT_FOUND|ERR_ACCESS_DENIED|Réseau interdit|Import hors du paquet/,
      );
      for (const valeur of Object.values(invalide)) {
        if (valeur !== undefined) expect(message).not.toContain(String(valeur));
      }
    }
  }
}, 60_000);
