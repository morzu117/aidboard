import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/*
 * Acceptation du 77.5.1 : la règle de diff « oui humain requis » (D77.5-b, B2, B3, §8 réponse 1,
 * D77.5-m). Tout passe par de vrais dépôts git temporaires : un dépôt source nu, rempli par
 * `git fast-import`, joue le dépôt GitHub ; `lireRevue` le lit comme le superviseur lit un dépôt
 * inscrit, dans son propre dépôt nu, sans checkout.
 *
 * Choix du testeur (injection) : le module `ci/revue-depot.ts` exporte
 *   lireRevue(config: { depot, chemin, travail }, main, tete, signal?) => Promise<RevueDepot>
 * avec `config` de même forme que `ConfigLectureDeclaration` (`ci/lecture-declaration.ts`) :
 * `depot` est l'URL (ici un chemin local), `chemin` le PATH des outils, `travail` le dossier
 * des dépôts nus temporaires. `main` et `tete` sont des SHA ; la base de fusion est
 * `merge-base(main, tete)`. La fonction ne lève jamais : toute panne rend une revue illisible.
 *
 * Choix du testeur (format) : RevueDepot = { chemins: string[], trop_large: boolean,
 * illisible: boolean }, clés exactes. `chemins` est trié (ordre de `Array.prototype.sort`),
 * sans doublon. Dépassement (B3) : { chemins: [], trop_large: true, illisible: false }.
 * Illisible (D77.5-m) : { chemins: [], trop_large: false, illisible: true }.
 *
 * Choix du testeur (portée) : chaque entrée de la liste fermée se reconnaît à son nom de base,
 * à la racine comme dans un sous-dossier, sauf `.aid/ci.json`, chemin exact à la racine. Un
 * blob lu au-delà de 1 Mio compte comme un changement.
 */

interface RevueDepot {
  chemins: string[];
  trop_large: boolean;
  illisible: boolean;
}

interface ConfigRevue {
  depot: string;
  chemin: string;
  travail: string;
}

let api: {
  lireRevue: (
    config: ConfigRevue,
    main: string,
    tete: string,
    signal?: AbortSignal,
  ) => Promise<RevueDepot>;
};

beforeAll(async () => {
  // Chemin non littéral : le module n'existe pas avant le développement, la vérification de type
  // ne doit pas en dépendre.
  const moduleRevue = '../../ci/revue-depot.ts';
  api = await import(moduleRevue);
}, 20_000);

const VIDE: RevueDepot = { chemins: [], trop_large: false, illisible: false };
const TROP_LARGE: RevueDepot = { chemins: [], trop_large: true, illisible: false };
const ILLISIBLE: RevueDepot = { chemins: [], trop_large: false, illisible: true };

const revue = (...chemins: string[]): RevueDepot => ({
  chemins,
  trop_large: false,
  illisible: false,
});

type Fichiers = Record<string, string>;
/** Une modification de l'instantané : `null` supprime le fichier. */
type Modifs = Record<string, string | null>;

function appliquer(base: Fichiers, modifs: Modifs = {}): Fichiers {
  const resultat: Fichiers = { ...base };
  for (const [chemin, contenu] of Object.entries(modifs)) {
    if (contenu === null) delete resultat[chemin];
    else resultat[chemin] = contenu;
  }
  return resultat;
}

const json = (valeur: unknown) => `${JSON.stringify(valeur, null, 2)}\n`;

const PYPROJECT = (addopts: string, version = '1.0.0') =>
  `[project]\nname = "exemple"\nversion = "${version}"\n\n` +
  `[tool.pytest.ini_options]\naddopts = "${addopts}"\n`;

/** L'instantané commun de la base de fusion. */
const BASE: Fichiers = {
  'README.md': '# exemple\n',
  'src/index.ts': 'export const x = 1;\n',
  'package.json': json({ name: 'exemple', version: '1.0.0', scripts: { test: 'vitest run' } }),
  'outils/package.json': json({ name: 'outils', scripts: { build: 'tsc' } }),
  'tests/conftest.py': 'import pytest\n',
  'tests/helpers.py': 'def aide():\n    return 1\n',
  'tox.ini': '[tox]\nenvlist = py3\n',
  'setup.cfg': '[metadata]\nname = exemple\n',
  'pyproject.toml': PYPROJECT('-q'),
  '.aid/ci.json': json({ schema: 'aid-ci-declaration/1', jobs: [] }),
};

let racine: string;
let outils: string;
let travail: string;
let home: string;
let compteur = 0;

function envGit(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function git(depot: string, args: string[], entree?: string | Buffer): string {
  return execFileSync('git', args, {
    cwd: depot,
    env: envGit(),
    input: entree,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
  }).trim();
}

/** Un chemin cité pour fast-import (guillemets C : `\n`, `"` et `\\` échappés). */
function citer(chemin: string): string {
  return `"${chemin.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function blocCommit(
  ref: string,
  marque: number,
  parent: number | null,
  fichiers: Fichiers,
): Buffer[] {
  const morceaux: Buffer[] = [];
  const texte = (t: string) => morceaux.push(Buffer.from(t, 'utf8'));
  const message = `commit ${marque}`;
  texte(`commit ${ref}\nmark :${marque}\n`);
  texte(`committer Test <test@example.com> ${1_700_000_000 + marque} +0000\n`);
  texte(`data ${Buffer.byteLength(message)}\n${message}\n`);
  if (parent !== null) texte(`from :${parent}\n`);
  texte('deleteall\n');
  for (const [chemin, contenu] of Object.entries(fichiers)) {
    const donnees = Buffer.from(contenu, 'utf8');
    texte(`M 100644 inline ${citer(chemin)}\ndata ${donnees.length}\n`);
    morceaux.push(donnees);
    texte('\n');
  }
  texte('\n');
  return morceaux;
}

interface Scenario {
  /** Modifications de la base de fusion par rapport à `BASE`. */
  base?: Modifs;
  /** Instantanés successifs de main après la fourche, chacun relatif au précédent. */
  main?: Modifs[];
  /** Instantanés successifs de la branche après la fourche ; le dernier est la tête. */
  branche: Modifs[];
  /** La branche n'a aucun ancêtre commun avec main (base de fusion introuvable). */
  orpheline?: boolean;
}

interface Source {
  url: string;
  main: string;
  tete: string;
  base: string;
}

/** Un dépôt source nu : base de fusion, avances de main, commits de la branche `aid/essai`. */
async function creerSource(scenario: Scenario): Promise<Source> {
  const url = join(racine, `source-${++compteur}.git`);
  await mkdir(url, { recursive: true });
  git(url, ['init', '--quiet', '--bare', '-b', 'main']);

  const morceaux: Buffer[] = [];
  let marque = 0;
  const instantaneBase = appliquer(BASE, scenario.base);
  morceaux.push(...blocCommit('refs/heads/main', ++marque, null, instantaneBase));
  const marqueBase = marque;

  let courant = instantaneBase;
  let parent = marqueBase;
  for (const modifs of scenario.main ?? []) {
    courant = appliquer(courant, modifs);
    morceaux.push(...blocCommit('refs/heads/main', ++marque, parent, courant));
    parent = marque;
  }

  courant = instantaneBase;
  parent = scenario.orpheline ? -1 : marqueBase;
  for (const modifs of scenario.branche) {
    courant = appliquer(courant, modifs);
    morceaux.push(
      ...blocCommit('refs/heads/aid/essai', ++marque, parent === -1 ? null : parent, courant),
    );
    parent = marque;
  }
  git(url, ['fast-import', '--quiet'], Buffer.concat(morceaux));

  return {
    url,
    main: git(url, ['rev-parse', 'refs/heads/main']),
    tete: git(url, ['rev-parse', 'refs/heads/aid/essai']),
    base: git(url, ['rev-parse', `refs/heads/main~${scenario.main?.length ?? 0}`]),
  };
}

async function lire(source: Source, autre: { main?: string; tete?: string } = {}) {
  return api.lireRevue(
    { depot: source.url, chemin: outils, travail },
    autre.main ?? source.main,
    autre.tete ?? source.tete,
  );
}

async function revueDe(scenario: Scenario): Promise<RevueDepot> {
  return lire(await creerSource(scenario));
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-revue-'));
  outils = join(racine, 'outils');
  travail = join(racine, 'travail');
  home = join(racine, 'home');
  await Promise.all([mkdir(outils), mkdir(travail), mkdir(home)]);
  const gitReel = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
    timeout: 2000,
  }).trim();
  await symlink(gitReel, join(outils, 'git'));
}, 20_000);

afterEach(async () => {
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

describe(
  'règle de diff : chaque entrée de la liste fermée déclenche la revue (D77.5-b, §8)',
  {
    timeout: 20_000,
  },
  () => {
    it.each<[string, Modifs, Modifs, string[]]>([
      // package.json : seulement si `scripts` change, à la racine comme dans un sous-dossier.
      [
        'package.json racine, scripts modifiés',
        {},
        {
          'package.json': json({
            name: 'exemple',
            version: '1.0.0',
            scripts: { test: 'vitest run --silent' },
          }),
        },
        ['package.json'],
      ],
      [
        'package.json racine, scripts ajoutés',
        { 'package.json': json({ name: 'exemple', version: '1.0.0' }) },
        { 'package.json': json({ name: 'exemple', version: '1.0.0', scripts: { test: 'x' } }) },
        ['package.json'],
      ],
      [
        'package.json racine, scripts retirés',
        {},
        { 'package.json': json({ name: 'exemple', version: '1.0.0' }) },
        ['package.json'],
      ],
      [
        'package.json en sous-dossier, scripts modifiés',
        {},
        { 'outils/package.json': json({ name: 'outils', scripts: { build: 'tsc -b' } }) },
        ['outils/package.json'],
      ],
      [
        'package.json ajouté dans un sous-dossier avec scripts',
        {},
        { 'web/package.json': json({ name: 'web', scripts: { dev: 'vite' } }) },
        ['web/package.json'],
      ],
      [
        'package.json supprimé d’un sous-dossier, qui avait des scripts',
        {},
        { 'outils/package.json': null },
        ['outils/package.json'],
      ],
      [
        'package.json illisible à la tête (JSON invalide = changement)',
        {},
        { 'package.json': '{ "name": "exemple", "scripts": { "test": "vitest run" }' },
        ['package.json'],
      ],
      [
        'package.json illisible à la base (JSON invalide = changement)',
        { 'package.json': '{ pas du json' },
        { 'package.json': json({ name: 'exemple', version: '1.0.0', scripts: { test: 'x' } }) },
        ['package.json'],
      ],
      // conftest.py : tout fichier dont le nom de base est conftest.py.
      ['conftest.py ajouté à la racine', {}, { 'conftest.py': 'import os\n' }, ['conftest.py']],
      [
        'conftest.py ajouté dans un sous-dossier profond',
        {},
        { 'tests/unit/api/conftest.py': 'import os\n' },
        ['tests/unit/api/conftest.py'],
      ],
      [
        'conftest.py modifié',
        {},
        { 'tests/conftest.py': 'import pytest\nimport os\n' },
        ['tests/conftest.py'],
      ],
      ['conftest.py supprimé', {}, { 'tests/conftest.py': null }, ['tests/conftest.py']],
      // pytest.ini.
      ['pytest.ini à la racine', {}, { 'pytest.ini': '[pytest]\naddopts = -q\n' }, ['pytest.ini']],
      [
        'pytest.ini dans un sous-dossier',
        {},
        { 'svc/pytest.ini': '[pytest]\naddopts = -q\n' },
        ['svc/pytest.ini'],
      ],
      // tox.ini et setup.cfg : section [pytest] ou [tool:pytest] d'un côté ou de l'autre.
      [
        'tox.ini : section [pytest] ajoutée',
        {},
        { 'tox.ini': '[tox]\nenvlist = py3\n\n[pytest]\naddopts = -q\n' },
        ['tox.ini'],
      ],
      [
        'tox.ini : section [pytest] retirée',
        { 'tox.ini': '[tox]\nenvlist = py3\n\n[pytest]\naddopts = -q\n' },
        { 'tox.ini': '[tox]\nenvlist = py3\n' },
        ['tox.ini'],
      ],
      [
        'tox.ini : section [pytest] présente des deux côtés, autre section modifiée',
        { 'tox.ini': '[tox]\nenvlist = py3\n\n[pytest]\naddopts = -q\n' },
        { 'tox.ini': '[tox]\nenvlist = py3,py4\n\n[pytest]\naddopts = -q\n' },
        ['tox.ini'],
      ],
      [
        'tox.ini dans un sous-dossier, section [pytest] ajoutée',
        {},
        { 'svc/tox.ini': '[pytest]\naddopts = -q\n' },
        ['svc/tox.ini'],
      ],
      [
        'setup.cfg : section [tool:pytest] ajoutée',
        {},
        { 'setup.cfg': '[metadata]\nname = exemple\n\n[tool:pytest]\naddopts = -q\n' },
        ['setup.cfg'],
      ],
      [
        'setup.cfg : section [tool:pytest] présente à la base seulement',
        { 'setup.cfg': '[metadata]\nname = exemple\n\n[tool:pytest]\naddopts = -q\n' },
        { 'setup.cfg': '[metadata]\nname = exemple\n' },
        ['setup.cfg'],
      ],
      [
        'setup.cfg : section [pytest] ajoutée',
        {},
        { 'setup.cfg': '[metadata]\nname = exemple\n\n[pytest]\naddopts = -q\n' },
        ['setup.cfg'],
      ],
      [
        'setup.cfg dans un sous-dossier, section [tool:pytest]',
        {},
        { 'pkg/setup.cfg': '[tool:pytest]\naddopts = -q\n' },
        ['pkg/setup.cfg'],
      ],
      // pyproject.toml : si la table [tool.pytest.ini_options] change.
      [
        'pyproject.toml : table pytest modifiée',
        {},
        { 'pyproject.toml': PYPROJECT('-q -x') },
        ['pyproject.toml'],
      ],
      [
        'pyproject.toml : table pytest retirée',
        {},
        { 'pyproject.toml': '[project]\nname = "exemple"\nversion = "1.0.0"\n' },
        ['pyproject.toml'],
      ],
      [
        'pyproject.toml : table pytest ajoutée',
        { 'pyproject.toml': '[project]\nname = "exemple"\nversion = "1.0.0"\n' },
        { 'pyproject.toml': PYPROJECT('-q') },
        ['pyproject.toml'],
      ],
      [
        'pyproject.toml dans un sous-dossier, table pytest ajoutée',
        {},
        { 'svc/pyproject.toml': PYPROJECT('-q') },
        ['svc/pyproject.toml'],
      ],
      [
        // D77.5-p : faux positif admis, un côté contient « pytest » et les octets diffèrent.
        'pyproject.toml modifié hors de la table pytest, inchangée (faux positif admis, D77.5-p)',
        {},
        { 'pyproject.toml': PYPROJECT('-q', '2.0.0') },
        ['pyproject.toml'],
      ],
      // Liste étendue (§8, réponse 1).
      [
        '.aid/ci.json modifié',
        {},
        { '.aid/ci.json': json({ schema: 'aid-ci-declaration/1', jobs: [{ nom: 'x' }] }) },
        ['.aid/ci.json'],
      ],
      [
        'playwright.config.ts à la racine',
        {},
        { 'playwright.config.ts': 'x\n' },
        ['playwright.config.ts'],
      ],
      [
        'playwright.config.mjs dans un sous-dossier',
        {},
        { 'e2e/playwright.config.mjs': 'x\n' },
        ['e2e/playwright.config.mjs'],
      ],
      ['vitest.config.ts à la racine', {}, { 'vitest.config.ts': 'x\n' }, ['vitest.config.ts']],
      [
        'vitest.config.mts dans un sous-dossier',
        {},
        { 'web/vitest.config.mts': 'x\n' },
        ['web/vitest.config.mts'],
      ],
      ['jest.config.js à la racine', {}, { 'jest.config.js': 'x\n' }, ['jest.config.js']],
      [
        'jest.config.cjs dans un sous-dossier',
        {},
        { 'app/jest.config.cjs': 'x\n' },
        ['app/jest.config.cjs'],
      ],
      ['.npmrc à la racine', {}, { '.npmrc': 'ignore-scripts=false\n' }, ['.npmrc']],
      [
        '.npmrc dans un sous-dossier',
        {},
        { 'web/.npmrc': 'registry=https://example.com/\n' },
        ['web/.npmrc'],
      ],
    ])('%s', async (_label, base, tete, attendus) => {
      await expect(revueDe({ base, branche: [tete] })).resolves.toEqual(revue(...attendus));
    });

    it('rend plusieurs chemins touchés triés et sans doublon, sur plusieurs commits', async () => {
      await expect(
        revueDe({
          branche: [
            { 'web/.npmrc': 'a=1\n', 'src/index.ts': 'export const x = 2;\n' },
            { 'tests/conftest.py': 'import os\n', 'web/.npmrc': 'a=2\n' },
            { '.npmrc': 'b=1\n' },
          ],
        }),
      ).resolves.toEqual(revue('.npmrc', 'tests/conftest.py', 'web/.npmrc'));
    });

    it('un chemin avec espace et saut de ligne est rendu tel quel (sortie -z)', async () => {
      const chemin = 'dossier a\nb/conftest.py';
      await expect(revueDe({ branche: [{ [chemin]: 'x\n' }] })).resolves.toEqual(revue(chemin));
    });
  },
);

describe('règle de diff : témoins négatifs (D77.5-b)', { timeout: 20_000 }, () => {
  it.each<[string, Modifs, Modifs]>([
    [
      'package.json racine modifié hors scripts',
      {},
      {
        'package.json': json({
          name: 'exemple',
          version: '2.0.0',
          scripts: { test: 'vitest run' },
        }),
      },
    ],
    [
      'package.json en sous-dossier modifié hors scripts',
      {},
      { 'outils/package.json': json({ name: 'outils', private: true, scripts: { build: 'tsc' } }) },
    ],
    [
      'tox.ini modifié sans section pytest d’aucun côté',
      {},
      { 'tox.ini': '[tox]\nenvlist = py3,py4\n' },
    ],
    [
      'setup.cfg modifié sans section pytest d’aucun côté',
      {},
      { 'setup.cfg': '[metadata]\nname = autre\n' },
    ],
    ['package-lock.json', {}, { 'package-lock.json': json({ lockfileVersion: 3 }) }],
    ['yarn.lock', {}, { 'yarn.lock': '# yarn\n' }],
    ['pnpm-lock.yaml', {}, { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }],
    ['poetry.lock', {}, { 'poetry.lock': '# poetry\n' }],
    ['uv.lock', {}, { 'uv.lock': 'version = 1\n' }],
    ['setup.py', {}, { 'setup.py': 'from setuptools import setup\nsetup()\n' }],
    ['noxfile.py', {}, { 'noxfile.py': 'import nox\n' }],
    ['Makefile', {}, { Makefile: 'test:\n\tpytest\n' }],
    ['un fichier dont le nom contient conftest sans l’être', {}, { 'tests/my_conftest.py': 'x\n' }],
    [
      'du code ordinaire',
      {},
      { 'src/index.ts': 'export const x = 2;\n', 'README.md': '# autre\n' },
    ],
  ])('%s : revue vide', async (_label, base, tete) => {
    await expect(revueDe({ base, branche: [tete] })).resolves.toEqual(VIDE);
  });

  it('une modification de conftest.py sur main après la fourche n’entre pas dans la revue', async () => {
    // Le diff part de la base de fusion, pas de main : ce que main a fait ne compte pas.
    await expect(
      revueDe({
        main: [{ 'tests/conftest.py': 'import pytest\nimport sys\n' }, { '.npmrc': 'a=1\n' }],
        branche: [{ 'src/index.ts': 'export const x = 3;\n' }],
      }),
    ).resolves.toEqual(VIDE);
  });
});

describe('renommages, dans chaque sens (B2)', { timeout: 20_000 }, () => {
  it('un renommage vers conftest.py déclenche la revue', async () => {
    const contenu = BASE['tests/helpers.py']!;
    await expect(
      revueDe({
        branche: [{ 'tests/helpers.py': null, 'tests/sous/conftest.py': contenu }],
      }),
    ).resolves.toEqual(revue('tests/sous/conftest.py'));
  });

  it('un renommage depuis conftest.py déclenche la revue', async () => {
    const contenu = BASE['tests/conftest.py']!;
    await expect(
      revueDe({ branche: [{ 'tests/conftest.py': null, 'tests/fixtures.py': contenu }] }),
    ).resolves.toEqual(revue('tests/conftest.py'));
  });

  it('un renommage depuis .npmrc déclenche la revue', async () => {
    await expect(
      revueDe({
        base: { '.npmrc': 'ignore-scripts=true\n' },
        branche: [{ '.npmrc': null, 'config/npmrc.txt': 'ignore-scripts=true\n' }],
      }),
    ).resolves.toEqual(revue('.npmrc'));
  });
});

describe(
  'plus de 50 chemins, ou un chemin de plus de 1 024 octets (B3)',
  { timeout: 30_000 },
  () => {
    const conftests = (n: number): Modifs =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`d${String(i).padStart(2, '0')}/conftest.py`, 'x\n']),
      );

    it('50 chemins : tous rendus, sans dépassement', async () => {
      const attendus = Object.keys(conftests(50)).sort();
      const lue = await revueDe({ branche: [conftests(50)] });
      expect(lue).toEqual(revue(...attendus));
      expect(lue.chemins).toHaveLength(50);
    });

    it('51 chemins : aucune troncature, chemins vides et trop_large', async () => {
      await expect(revueDe({ branche: [conftests(51)] })).resolves.toEqual(TROP_LARGE);
    });

    it('beaucoup de fichiers hors liste ne font pas un dépassement', async () => {
      const ordinaires = Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [`src/f${i}.ts`, `export const f = ${i};\n`]),
      );
      await expect(
        revueDe({ branche: [{ ...ordinaires, 'conftest.py': 'x\n' }] }),
      ).resolves.toEqual(revue('conftest.py'));
    });

    it('un chemin de 1 024 octets exactement est rendu', async () => {
      const segments = Array.from({ length: 4 }, () => 'a'.repeat(200)).join('/');
      const fin = '/conftest.py';
      const milieu = 'b'.repeat(1024 - Buffer.byteLength(`${segments}/${fin}`));
      const chemin = `${segments}/${milieu}${fin}`;
      expect(Buffer.byteLength(chemin)).toBe(1024);
      await expect(revueDe({ branche: [{ [chemin]: 'x\n' }] })).resolves.toEqual(revue(chemin));
    });

    it('un chemin de plus de 1 024 octets (mais moins de 1 024 caractères) : trop_large', async () => {
      const chemin = `${Array.from({ length: 6 }, () => 'é'.repeat(100)).join('/')}/conftest.py`;
      expect(chemin.length).toBeLessThan(1024);
      expect(Buffer.byteLength(chemin)).toBeGreaterThan(1024);
      await expect(revueDe({ branche: [{ [chemin]: 'x\n', '.npmrc': 'a=1\n' }] })).resolves.toEqual(
        TROP_LARGE,
      );
    });
  },
);

describe(
  'base de fusion ou blob introuvable : revue illisible (D77.5-m)',
  { timeout: 20_000 },
  () => {
    it('branche sans ancêtre commun avec main', async () => {
      await expect(
        revueDe({ orpheline: true, branche: [{ 'src/index.ts': 'export const x = 9;\n' }] }),
      ).resolves.toEqual(ILLISIBLE);
    });

    it('SHA de main absent du dépôt', async () => {
      const source = await creerSource({ branche: [{ 'conftest.py': 'x\n' }] });
      await expect(lire(source, { main: 'f'.repeat(40) })).resolves.toEqual(ILLISIBLE);
    });

    it('SHA de tête absent du dépôt', async () => {
      const source = await creerSource({ branche: [{ 'conftest.py': 'x\n' }] });
      await expect(lire(source, { tete: 'e'.repeat(40) })).resolves.toEqual(ILLISIBLE);
    });

    it('dépôt injoignable : illisible, sans lever', async () => {
      const source = await creerSource({ branche: [{ 'conftest.py': 'x\n' }] });
      await expect(
        api.lireRevue(
          { depot: join(racine, 'nulle-part.git'), chemin: outils, travail },
          source.main,
          source.tete,
        ),
      ).resolves.toEqual(ILLISIBLE);
    });

    it('blob de package.json introuvable à la tête', async () => {
      const source = await creerSource({
        branche: [{ 'package.json': json({ name: 'exemple', scripts: { test: 'autre' } }) }],
      });
      // Réécrit la tête : même arbre, mais package.json pointe sur un blob qui n'existe pas.
      const lignes = git(source.url, ['ls-tree', `${source.tete}^{tree}`])
        .split('\n')
        .map((ligne) =>
          ligne.endsWith('\tpackage.json')
            ? ligne.replace(/blob [0-9a-f]{40}/, `blob ${'1'.repeat(40)}`)
            : ligne,
        );
      const arbre = git(source.url, ['mktree', '--missing'], `${lignes.join('\n')}\n`);
      const tete = git(
        source.url,
        ['commit-tree', arbre, '-p', source.base, '-m', 'blob absent'],
        '',
      );
      git(source.url, ['update-ref', 'refs/heads/aid/essai', tete]);
      await expect(lire({ ...source, tete })).resolves.toEqual(ILLISIBLE);
    });

    it('historique profond : la base de fusion est trouvée, ce n’est jamais une lecture à plat', async () => {
      // Un fetch `--depth=1` ne verrait pas la base de fusion : la revue serait illisible.
      await expect(
        revueDe({
          main: [{ 'a.txt': '1\n' }, { 'b.txt': '2\n' }, { 'tests/conftest.py': 'main\n' }],
          branche: [{ 'conftest.py': 'x\n' }, { 'c.txt': '3\n' }, { 'd.txt': '4\n' }],
        }),
      ).resolves.toEqual(revue('conftest.py'));
    });

    it('un package.json de plus de 1 Mio compte comme un changement', async () => {
      const gros = json({
        name: 'exemple',
        version: '1.0.0',
        scripts: { test: 'vitest run' },
        description: 'x'.repeat(1024 * 1024),
      });
      expect(Buffer.byteLength(gros)).toBeGreaterThan(1024 * 1024);
      await expect(revueDe({ branche: [{ 'package.json': gros }] })).resolves.toEqual(
        revue('package.json'),
      );
    });
  },
);

describe('aucun contenu de la branche n’est exécuté (D77.5-m, §4)', { timeout: 30_000 }, () => {
  const SOUS_COMMANDES_INTERDITES = [
    'checkout',
    'switch',
    'restore',
    'reset',
    'read-tree',
    'checkout-index',
    'worktree',
    'clone',
    'pull',
    'merge',
    'rebase',
    'cherry-pick',
    'revert',
    'stash',
    'submodule',
    'apply',
    'am',
    'difftool',
    'mergetool',
  ];

  const VARIABLES_PIEGE = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
    'GIT_CONFIG_KEY_1',
    'GIT_CONFIG_VALUE_1',
    'GIT_CONFIG_PARAMETERS',
    'HOME',
    'XDG_CONFIG_HOME',
  ] as const;
  let sauvegarde: Record<string, string | undefined>;

  beforeEach(() => {
    sauvegarde = Object.fromEntries(VARIABLES_PIEGE.map((nom) => [nom, process.env[nom]]));
  });

  afterEach(() => {
    for (const [nom, valeur] of Object.entries(sauvegarde)) {
      if (valeur === undefined) delete process.env[nom];
      else process.env[nom] = valeur;
    }
  });

  /** Sous-commande git : premier argument hors options globales (`-c k=v`, `-C dossier`). */
  function sousCommande(argv: string[]): string | undefined {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
        i++;
        continue;
      }
      if (arg.startsWith('-')) continue;
      return arg;
    }
    return undefined;
  }

  it('lecture seule : ni checkout, ni hook, ni filtre, ni configuration héritée', async () => {
    const piege = join(racine, 'piege');
    const sentinelle = join(piege, 'execute');
    await mkdir(piege);

    // Un script qui laisse une trace s'il est jamais lancé, par n'importe quel chemin.
    const script = join(piege, 'trace.sh');
    await writeFile(
      script,
      `#!/bin/sh\necho "$0 $*" >> '${sentinelle}'\ncat >/dev/null 2>&1\nexit 0\n`,
    );
    await chmod(script, 0o755);
    const hooks = join(piege, 'hooks');
    await mkdir(hooks);
    for (const nom of [
      'post-checkout',
      'post-merge',
      'post-rewrite',
      'reference-transaction',
      'pre-auto-gc',
      'post-index-change',
      'fsmonitor-watchman',
    ]) {
      await symlink(script, join(hooks, nom));
    }
    const configPiege = join(piege, 'gitconfig');
    await writeFile(
      configPiege,
      [
        '[core]',
        `\thooksPath = ${hooks}`,
        `\tfsmonitor = ${script}`,
        '[filter "piege"]',
        `\tsmudge = ${script}`,
        `\tclean = ${script}`,
        `\tprocess = ${script}`,
        '\trequired = true',
        '[diff "piege"]',
        `\ttextconv = ${script}`,
        `\tcommand = ${script}`,
        '',
      ].join('\n'),
    );
    const homePiege = join(piege, 'home');
    await mkdir(join(homePiege, '.config', 'git'), { recursive: true });
    await writeFile(join(homePiege, '.gitconfig'), await readFile(configPiege, 'utf8'));
    await writeFile(
      join(homePiege, '.config', 'git', 'config'),
      await readFile(configPiege, 'utf8'),
    );

    // Un faux `git` qui note chaque appel, puis délègue au vrai.
    const gitReel = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
      timeout: 2000,
    }).trim();
    const outilsEspion = join(racine, 'outils-espion');
    await mkdir(outilsEspion);
    const journal = join(racine, 'appels-git.jsonl');
    await writeFile(journal, '');
    await writeFile(
      join(outilsEspion, 'git'),
      `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
const env = {};
for (const nom of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'HOME', 'XDG_CONFIG_HOME']) {
  env[nom] = process.env[nom] ?? null;
}
fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ argv, env }) + '\\n');
const fils = spawnSync(${JSON.stringify(gitReel)}, argv, { stdio: 'inherit' });
process.exitCode = fils.status ?? 1;
`,
      { mode: 0o755 },
    );

    // La branche porte tout ce qu'un outil naïf exécuterait.
    const source = await creerSource({
      branche: [
        {
          '.gitattributes': '* filter=piege diff=piege\n',
          '.gitmodules': `[submodule "x"]\n\tpath = x\n\turl = ${join(racine, 'nulle-part')}\n`,
          'package.json': json({
            name: 'exemple',
            scripts: {
              test: `sh -c 'echo test >> ${sentinelle}'`,
              preinstall: `sh -c 'echo preinstall >> ${sentinelle}'`,
              postinstall: `sh -c 'echo postinstall >> ${sentinelle}'`,
            },
          }),
          'conftest.py': `open(${JSON.stringify(sentinelle)}, "a").write("conftest")\n`,
          'setup.py': `open(${JSON.stringify(sentinelle)}, "a").write("setup")\n`,
          '.npmrc': `script-shell=${script}\n`,
          'vitest.config.ts': `require('fs').appendFileSync(${JSON.stringify(sentinelle)}, 'v')\n`,
        },
      ],
    });

    // L'environnement du processus est piégé : un appel git qui en hériterait s'y prendrait.
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: configPiege,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: hooks,
      GIT_CONFIG_KEY_1: 'core.fsmonitor',
      GIT_CONFIG_VALUE_1: script,
      GIT_CONFIG_PARAMETERS: `'core.hookspath'='${hooks}'`,
      HOME: homePiege,
      XDG_CONFIG_HOME: join(homePiege, '.config'),
    });

    const lue = await api.lireRevue(
      { depot: source.url, chemin: outilsEspion, travail },
      source.main,
      source.tete,
    );

    // La revue est bien calculée, sans rien lancer.
    expect(lue).toEqual(revue('.npmrc', 'conftest.py', 'package.json', 'vitest.config.ts'));
    await expect(stat(sentinelle)).rejects.toThrow();

    const appels = (await readFile(journal, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as { argv: string[]; env: Record<string, string | null> });
    expect(appels.length).toBeGreaterThan(0);
    for (const { argv, env } of appels) {
      // Même discipline que `lecture-declaration.ts` : configuration système et globale
      // neutralisées, rien d'hérité du processus.
      expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(env.GIT_CONFIG_COUNT).toBeNull();
      expect(env.GIT_CONFIG_PARAMETERS).toBeNull();
      expect(env.GIT_WORK_TREE).toBeNull();
      expect(env.HOME).not.toBe(homePiege);
      expect(env.XDG_CONFIG_HOME).toBeNull();
      expect(argv).not.toContain('--work-tree');
      expect(argv.some((arg) => /^--work-tree=/.test(arg))).toBe(false);
      expect(SOUS_COMMANDES_INTERDITES).not.toContain(sousCommande(argv));
      // Aucun réglage passé en `-c` ne réactive un hook, un filtre ou un pilote de diff.
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '-c') {
          expect(argv[i + 1] ?? '').not.toMatch(
            /^(core\.hookspath|core\.fsmonitor|filter\.|diff\.)/i,
          );
        }
      }
    }
    // Le diff est lu avec renommages coupés et noms séparés par NUL (B2).
    const diffs = appels.filter(({ argv }) => sousCommande(argv) === 'diff');
    expect(diffs.length).toBeGreaterThan(0);
    for (const { argv } of diffs) {
      expect(argv).toContain('--no-renames');
      expect(argv).toContain('--name-only');
      expect(argv).toContain('-z');
    }
  });
});
