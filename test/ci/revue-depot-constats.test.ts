import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/*
 * Acceptation du 77.5.1, seconde passe : les constats de Codex sur `lireRevue` (§10 du brief).
 * Même montage que `revue-depot.test.ts` : un dépôt source nu, rempli par `git fast-import`,
 * joue le dépôt GitHub ; les contenus peuvent ici être des octets quelconques (non UTF-8).
 *
 * D77.5-p : `pyproject.toml` compte comme changé dès que ses deux blobs diffèrent ET que l'un
 * des deux côtés contient la suite d'octets `pytest` ou une barre oblique inverse, ou n'est pas
 * de l'UTF-8 strict. Faux positifs admis, aucun faux négatif.
 *
 * D77.5-r : les chemins issus de `-z` se décodent en UTF-8 strict sans retirer de BOM ; la
 * longueur B3 se mesure sur les octets d'origine ; deux chemins distincts restent distincts. Les
 * blobs comparés (`package.json`, `tox.ini`, `setup.cfg`, `pyproject.toml`) se décodent en UTF-8
 * strict ; un échec de décodage compte comme un changement.
 *
 * D77.5-s, choix du testeur (injection) : un faux `git`, placé dans `config.chemin` (le PATH
 * passé à `lireRevue`), délègue au vrai git et tronque la sortie standard d'une seule sorte
 * d'appel : `diff` (la liste des chemins) ou `cat-file blob <oid>` / `cat-file -p <oid>` (le
 * contenu d'un blob), le code de sortie restant celui du vrai git. Le contrat fixé par là : la
 * liste se lit par `git diff … -z`, chaque blob par `git cat-file blob|-p <oid>`, sa taille par
 * `git cat-file -s <oid>`. Une sortie `-z` non vide sans NUL final, ou un blob plus court que
 * la taille annoncée, rend la revue illisible. Un témoin sans troncature vérifie que le faux
 * `git` seul ne change rien.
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

type Contenu = string | Buffer;
type Fichiers = Record<string, Contenu>;
type Modifs = Record<string, Contenu | null>;

function appliquer(base: Fichiers, modifs: Modifs = {}): Fichiers {
  const resultat: Fichiers = { ...base };
  for (const [chemin, contenu] of Object.entries(modifs)) {
    if (contenu === null) delete resultat[chemin];
    else resultat[chemin] = contenu;
  }
  return resultat;
}

const json = (valeur: unknown) => `${JSON.stringify(valeur, null, 2)}\n`;

/** Des octets : les morceaux texte en UTF-8, les nombres tels quels (0xFF n'est jamais UTF-8). */
const octets = (...morceaux: (string | number)[]): Buffer =>
  Buffer.concat(
    morceaux.map((m) => (typeof m === 'number' ? Buffer.from([m]) : Buffer.from(m, 'utf8'))),
  );

const BOM = '\uFEFF';

const BASE: Fichiers = {
  'README.md': '# exemple\n',
  'src/index.ts': 'export const x = 1;\n',
  'package.json': json({ name: 'exemple', scripts: { test: 'vitest run' } }),
  'tests/conftest.py': 'import pytest\n',
  'tox.ini': '[tox]\nenvlist = py3\n',
  'setup.cfg': '[metadata]\nname = exemple\n',
};

let racine: string;
let outils: string;
let travail: string;
let home: string;
let gitReel: string;
let compteur = 0;

function git(depot: string, args: string[], entree?: Buffer): string {
  return execFileSync('git', args, {
    cwd: depot,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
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
    const donnees = typeof contenu === 'string' ? Buffer.from(contenu, 'utf8') : contenu;
    texte(`M 100644 inline ${citer(chemin)}\ndata ${donnees.length}\n`);
    morceaux.push(donnees);
    texte('\n');
  }
  texte('\n');
  return morceaux;
}

interface Source {
  url: string;
  main: string;
  tete: string;
}

/** Un dépôt nu : la base de fusion (BASE + `base`), puis la branche `aid/essai` (+ `tete`). */
async function creerSource(base: Modifs, tete: Modifs): Promise<Source> {
  const url = join(racine, `source-${++compteur}.git`);
  await mkdir(url, { recursive: true });
  git(url, ['init', '--quiet', '--bare', '-b', 'main']);
  const instantaneBase = appliquer(BASE, base);
  git(
    url,
    ['fast-import', '--quiet'],
    Buffer.concat([
      ...blocCommit('refs/heads/main', 1, null, instantaneBase),
      ...blocCommit('refs/heads/main', 2, 1, appliquer(instantaneBase, { 'notes.txt': 'm\n' })),
      ...blocCommit('refs/heads/aid/essai', 3, 1, appliquer(instantaneBase, tete)),
    ]),
  );
  return {
    url,
    main: git(url, ['rev-parse', 'refs/heads/main']),
    tete: git(url, ['rev-parse', 'refs/heads/aid/essai']),
  };
}

async function revueDe(base: Modifs, tete: Modifs, chemin = outils): Promise<RevueDepot> {
  const source = await creerSource(base, tete);
  return api.lireRevue({ depot: source.url, chemin, travail }, source.main, source.tete);
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-revue-constats-'));
  outils = join(racine, 'outils');
  travail = join(racine, 'travail');
  home = join(racine, 'home');
  await Promise.all([mkdir(outils), mkdir(travail), mkdir(home)]);
  gitReel = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
    timeout: 2000,
  }).trim();
  await symlink(gitReel, join(outils, 'git'));
}, 20_000);

afterEach(async () => {
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

describe('pyproject.toml sans analyseur TOML (D77.5-p)', { timeout: 20_000 }, () => {
  const SOUS_TOOL = (cle: string) => `[tool]\n${cle}.ini_options.addopts = "-q"\n`;
  const SOUS_OTHER = (cle: string) => `[other]\n${cle}.ini_options.addopts = "-q"\n`;

  it.each<[string, Contenu, Contenu]>([
    [
      'clé pointée pytest déplacée de [tool] vers [other]',
      SOUS_TOOL('pytest'),
      SOUS_OTHER('pytest'),
    ],
    [
      'clé pointée pytest déplacée de [other] vers [tool]',
      SOUS_OTHER('pytest'),
      SOUS_TOOL('pytest'),
    ],
    [
      'clé citée "pytest" déplacée de [tool] vers [other]',
      SOUS_TOOL('"pytest"'),
      SOUS_OTHER('"pytest"'),
    ],
    [
      'clé échappée "\\u0070ytest" déplacée de [tool] vers [other]',
      SOUS_TOOL('"\\u0070ytest"'),
      SOUS_OTHER('"\\u0070ytest"'),
    ],
    [
      'clé échappée "\\u0070ytest" déplacée de [other] vers [tool]',
      SOUS_OTHER('"\\u0070ytest"'),
      SOUS_TOOL('"\\u0070ytest"'),
    ],
    [
      'non UTF-8 à la tête, sans pytest ni barre oblique inverse',
      '[project]\nname = "exemple"\n',
      octets('[project]\nname = "exemple', 0xff, '"\n'),
    ],
    [
      'non UTF-8 à la base, sans pytest ni barre oblique inverse',
      octets('[project]\nname = "exemple', 0xff, '"\n'),
      '[project]\nname = "exemple"\n',
    ],
  ])('%s : revue', async (_label, avant, apres) => {
    await expect(
      revueDe({ 'pyproject.toml': avant }, { 'pyproject.toml': apres }),
    ).resolves.toEqual(revue('pyproject.toml'));
  });

  it('dans un sous-dossier, clé pointée déplacée de [tool] vers [other] : revue', async () => {
    await expect(
      revueDe(
        { 'svc/pyproject.toml': SOUS_TOOL('pytest') },
        { 'svc/pyproject.toml': SOUS_OTHER('pytest') },
      ),
    ).resolves.toEqual(revue('svc/pyproject.toml'));
  });

  it('témoin : modifié sans pytest ni barre oblique inverse d’aucun côté, hors revue', async () => {
    await expect(
      revueDe(
        { 'pyproject.toml': '[project]\nname = "exemple"\nversion = "1.0.0"\n' },
        { 'pyproject.toml': '[project]\nname = "exemple"\nversion = "2.0.0"\n' },
      ),
    ).resolves.toEqual(VIDE);
  });
});

describe('décodage strict des chemins et des blobs (D77.5-r)', { timeout: 20_000 }, () => {
  it('un chemin qui commence par un BOM est revu sous son nom exact', async () => {
    const chemin = `${BOM}suite/package.json`;
    await expect(
      revueDe({}, { [chemin]: json({ name: 'suite', scripts: { test: 'node t.js' } }) }),
    ).resolves.toEqual(revue(chemin));
  });

  it('deux chemins distincts, dont l’un avec BOM, ne fusionnent pas', async () => {
    const avecBom = `${BOM}tests/conftest.py`;
    await expect(
      revueDe({}, { 'tests/conftest.py': 'import os\n', [avecBom]: 'import os\n' }),
    ).resolves.toEqual(revue('tests/conftest.py', avecBom));
  });

  /** `\uFEFFd/` + 9 segments de 99 + un segment de `x` octets + `/conftest.py`. */
  const cheminBom = (x: number) =>
    `${BOM}d/${`${'b'.repeat(99)}/`.repeat(9)}${'c'.repeat(x)}/conftest.py`;

  it('B3 en octets : 1 024 octets BOM compris, le chemin est rendu tel quel', async () => {
    const chemin = cheminBom(107);
    expect(Buffer.byteLength(chemin)).toBe(1024);
    await expect(revueDe({}, { [chemin]: 'x\n' })).resolves.toEqual(revue(chemin));
  });

  it('B3 en octets : 1 025 octets BOM compris (1 022 sans lui), trop_large', async () => {
    const chemin = cheminBom(108);
    expect(Buffer.byteLength(chemin)).toBe(1025);
    expect(Buffer.byteLength(chemin.slice(1))).toBe(1022);
    await expect(revueDe({}, { [chemin]: 'x\n' })).resolves.toEqual(TROP_LARGE);
  });

  const PACKAGE = json({ name: 'exemple', description: 'x', scripts: { test: 'vitest run' } });
  const PACKAGE_FF = octets(
    '{\n  "name": "exemple",\n  "description": "x',
    0xff,
    '",\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n',
  );

  it.each<[string, string, Contenu, Contenu]>([
    ['package.json, octet 0xFF hors scripts à la tête', 'package.json', PACKAGE, PACKAGE_FF],
    ['package.json, octet 0xFF hors scripts à la base', 'package.json', PACKAGE_FF, PACKAGE],
    [
      'tox.ini non UTF-8, sans section pytest',
      'tox.ini',
      '[tox]\nenvlist = py3\n',
      octets('[tox]\nenvlist = py3', 0xff, '\n'),
    ],
    [
      'setup.cfg non UTF-8, sans section pytest',
      'setup.cfg',
      '[metadata]\nname = exemple\n',
      octets('[metadata]\nname = exemple', 0xff, '\n'),
    ],
  ])('%s : compte comme changé', async (_label, chemin, avant, apres) => {
    await expect(revueDe({ [chemin]: avant }, { [chemin]: apres })).resolves.toEqual(revue(chemin));
  });
});

describe('sorties git incomplètes (D77.5-s)', { timeout: 20_000 }, () => {
  /**
   * Un faux `git` qui délègue au vrai et retire les `couper` derniers octets de la sortie
   * standard des appels visés : `diff`, ou `cat-file blob|-p`. Rend le dossier à passer en PATH.
   */
  async function fauxGit(vise: 'diff' | 'blob', couper: number): Promise<string> {
    const dossier = join(racine, `outils-${vise}-${couper}`);
    await mkdir(dossier);
    await writeFile(
      join(dossier, 'git'),
      `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
let sous;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '-c' || argv[i] === '-C') { i++; continue; }
  if (argv[i].startsWith('-')) continue;
  sous = argv[i];
  break;
}
const fils = spawnSync(${JSON.stringify(gitReel)}, argv, {
  stdio: ['inherit', 'pipe', 'inherit'],
  maxBuffer: 256 * 1024 * 1024,
});
let sortie = fils.stdout ?? Buffer.alloc(0);
const touche = ${JSON.stringify(vise)} === 'diff'
  ? sous === 'diff'
  : sous === 'cat-file' && (argv.includes('blob') || argv.includes('-p'));
if (touche && sortie.length > 0) sortie = sortie.subarray(0, Math.max(0, sortie.length - ${couper}));
process.stdout.write(sortie);
process.exitCode = fils.status ?? 1;
`,
      { mode: 0o755 },
    );
    return dossier;
  }

  it('témoin : le faux git sans troncature ne change pas la revue', async () => {
    const chemin = await fauxGit('diff', 0);
    await expect(
      revueDe({}, { 'tests/conftest.py': 'import os\n', 'src/index.ts': 'x\n' }, chemin),
    ).resolves.toEqual(revue('tests/conftest.py'));
  });

  it('sortie diff -z sans NUL final : illisible', async () => {
    const chemin = await fauxGit('diff', 1);
    await expect(revueDe({}, { 'tests/conftest.py': 'import os\n' }, chemin)).resolves.toEqual(
      ILLISIBLE,
    );
  });

  it('sortie diff -z coupée au milieu d’un chemin (package.js…) : illisible', async () => {
    const chemin = await fauxGit('diff', 3);
    await expect(
      revueDe(
        {},
        { 'package.json': json({ name: 'exemple', scripts: { test: 'autre' } }) },
        chemin,
      ),
    ).resolves.toEqual(ILLISIBLE);
  });

  const PACKAGE_HORS_SCRIPTS = json({
    name: 'exemple',
    version: '2.0.0',
    scripts: { test: 'vitest run' },
  });

  it('témoin : blob entier, package.json modifié hors scripts, revue vide', async () => {
    const chemin = await fauxGit('blob', 0);
    await expect(revueDe({}, { 'package.json': PACKAGE_HORS_SCRIPTS }, chemin)).resolves.toEqual(
      VIDE,
    );
  });

  it('blob plus court d’un octet que la taille annoncée (JSON encore valide) : illisible', async () => {
    const chemin = await fauxGit('blob', 1);
    await expect(revueDe({}, { 'package.json': PACKAGE_HORS_SCRIPTS }, chemin)).resolves.toEqual(
      ILLISIBLE,
    );
  });
});

/*
 * D77.5-z (§11 du brief, constat 4 de la passe 2) : `ls-tree` strict. Seuls les couples
 * mode/type de git sont admis (`100644 blob`, `100755 blob`, `120000 blob`, `160000 commit`,
 * `040000 tree`) ; tout autre couple rend la revue illisible. Un chemin annoncé par le diff et
 * absent des deux côtés (deux sorties `ls-tree` vides) rend la revue illisible.
 * Choix du testeur (injection) : le même faux `git` que pour D77.5-s, qui délègue au vrai et
 * réécrit la seule sortie de `ls-tree` : soit chaque entrée `-z` y reçoit le couple mode/type
 * donné (l'oid et le chemin restent ceux du vrai git), soit la sortie est vidée. Les cas portent
 * sur un `package.json` modifié hors `scripts` (revue vide sans le faux `git`), pour qu'un
 * couple impossible lu comme « autre chose qu'un blob » ne passe pas pour un changement
 * ordinaire. Couples impossibles retenus : celui du constat (`999999 garbage`), des couples
 * croisés de deux couples admis, et le mode historique `100664`. Témoins : les couples admis
 * non ordinaires comptent comme un changement, sans illisibilité.
 */
describe('ls-tree strict (D77.5-z)', { timeout: 20_000 }, () => {
  async function fauxLsTree(reecriture: { couple: string } | 'vide' | 'aucune'): Promise<string> {
    const dossier = join(racine, `outils-ls-tree-${++compteur}`);
    await mkdir(dossier);
    await writeFile(
      join(dossier, 'git'),
      `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
let sous;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '-c' || argv[i] === '-C') { i++; continue; }
  if (argv[i].startsWith('-')) continue;
  sous = argv[i];
  break;
}
const fils = spawnSync(${JSON.stringify(gitReel)}, argv, {
  stdio: ['inherit', 'pipe', 'inherit'],
  maxBuffer: 256 * 1024 * 1024,
});
let sortie = fils.stdout ?? Buffer.alloc(0);
const reecriture = ${JSON.stringify(reecriture)};
if (sous === 'ls-tree' && reecriture === 'vide') {
  sortie = Buffer.alloc(0);
} else if (sous === 'ls-tree' && reecriture !== 'aucune') {
  const morceaux = [];
  let debut = 0;
  for (let fin = sortie.indexOf(0); fin !== -1; fin = sortie.indexOf(0, debut)) {
    const entree = sortie.subarray(debut, fin);
    const espace = entree.indexOf(0x20, entree.indexOf(0x20) + 1);
    morceaux.push(Buffer.from(reecriture.couple, 'latin1'), entree.subarray(espace), Buffer.from([0]));
    debut = fin + 1;
  }
  sortie = Buffer.concat(morceaux);
}
process.stdout.write(sortie);
process.exitCode = fils.status ?? 1;
`,
      { mode: 0o755 },
    );
    return dossier;
  }

  const HORS_SCRIPTS = {
    'package.json': json({ name: 'exemple', version: '2.0.0', scripts: { test: 'vitest run' } }),
  };

  it('témoin : le faux git sans réécriture, package.json modifié hors scripts, revue vide', async () => {
    const chemin = await fauxLsTree('aucune');
    await expect(revueDe({}, HORS_SCRIPTS, chemin)).resolves.toEqual(VIDE);
  });

  it.each([
    '999999 garbage',
    '100644 tree',
    '100644 commit',
    '040000 blob',
    '160000 blob',
    '120000 commit',
    '100755 tree',
    '100664 blob',
  ])('couple mode/type impossible « %s » : illisible', async (couple) => {
    const chemin = await fauxLsTree({ couple });
    await expect(revueDe({}, HORS_SCRIPTS, chemin)).resolves.toEqual(ILLISIBLE);
  });

  it.each(['120000 blob', '160000 commit', '040000 tree'])(
    'témoin : couple admis non ordinaire « %s », compte comme un changement',
    async (couple) => {
      const chemin = await fauxLsTree({ couple });
      await expect(revueDe({}, HORS_SCRIPTS, chemin)).resolves.toEqual(revue('package.json'));
    },
  );

  it.each<[string, string, string]>([
    [
      'package.json',
      json({ name: 'exemple', scripts: { test: 'vitest run' } }),
      json({ name: 'exemple', scripts: { test: 'autre' } }),
    ],
    ['tox.ini', '[tox]\nenvlist = py3\n', '[tox]\nenvlist = py3\n[pytest]\naddopts = -q\n'],
    [
      'setup.cfg',
      '[metadata]\nname = exemple\n',
      '[metadata]\nname = exemple\n[tool:pytest]\naddopts = -q\n',
    ],
    [
      'pyproject.toml',
      '[project]\nname = "exemple"\n',
      '[tool.pytest.ini_options]\naddopts = "-q"\n',
    ],
  ])(
    '%s annoncé par le diff, ls-tree vide des deux côtés : illisible',
    async (fichier, avant, apres) => {
      const chemin = await fauxLsTree('vide');
      await expect(revueDe({ [fichier]: avant }, { [fichier]: apres }, chemin)).resolves.toEqual(
        ILLISIBLE,
      );
    },
  );
});
