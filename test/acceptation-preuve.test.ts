import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runAcceptation } from '../src/cli/commands/acceptation.js';

const fichier = 'test/recette avec espace.test.ts';
const source = 'src/fixture.ts';
const commande = 'node lanceur.cjs ; {fichiers}';
const dossiers: string[] = [];

afterEach(() => {
  for (const dossier of dossiers.splice(0)) rmSync(dossier, { recursive: true, force: true });
});

function git(depot: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { cwd: depot, encoding: 'utf8' },
  ).trim();
}

function ecrire(depot: string, chemin: string, contenu: string): void {
  const destination = join(depot, chemin);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contenu);
}

function commettre(depot: string, message: string, point?: string): string {
  git(depot, 'add', '-A');
  git(depot, 'commit', '-m', message, ...(point ? ['-m', `Acceptation: ${point}`] : []));
  return git(depot, 'rev-parse', 'HEAD');
}

function initialiser(): { depot: string; base: string } {
  const depot = mkdtempSync(join(tmpdir(), 'aid-preuve-'));
  dossiers.push(depot);
  git(depot, 'init', '--quiet');
  git(depot, 'config', 'user.name', 'Test acceptation');
  git(depot, 'config', 'user.email', 'acceptation@example.com');
  git(depot, 'remote', 'add', 'origin', 'https://example.com/owner-a/depot-a.git');
  ecrire(
    depot,
    'agent.yml',
    `acceptation:
  chemins: [test/, e2e/]
  lancer:
    test/: ${commande}
`,
  );
  ecrire(
    depot,
    'lanceur.cjs',
    `const { execFileSync } = require('node:child_process');
const { existsSync, lstatSync, readFileSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { isAbsolute, relative } = require('node:path');
const [separateur, fichier, ...reste] = process.argv.slice(2);
const chemin = relative(realpathSync(tmpdir()), realpathSync(process.cwd()));
const head = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
if (separateur !== ';' || !fichier || reste.length || head.trim() !== 'HEAD' ||
    !chemin || chemin.startsWith('..') || isAbsolute(chemin) ||
    !lstatSync('node_modules', { throwIfNoEntry: false })?.isSymbolicLink() ||
    !existsSync('node_modules/temoin.txt')) {
  process.exit(1);
}
const critere = readFileSync(fichier, 'utf8').trim();
process.exit(critere === 'vert' || (critere === 'source' && existsSync('${source}')) ? 0 : 1);
`,
  );
  const base = commettre(depot, 'Base');
  ecrire(depot, 'node_modules/temoin.txt', 'Dépendance disponible\n');
  writeFileSync(join(depot, '.git/info/exclude'), 'node_modules/\n');
  return { depot, base };
}

async function lancer(depot: string, base: string, ...options: string[]) {
  const sortie: string[] = [];
  const erreurs: string[] = [];
  const code = await runAcceptation(['preuve', '--base', base, ...options], {
    cwd: depot,
    out: (ligne: string) => sortie.push(ligne),
    err: (ligne: string) => erreurs.push(ligne),
  });
  return { code, sortie, erreurs };
}

describe('prouverAcceptation (67.4)', () => {
  test('rend les preuves dans l’ordre des points et prend les fichiers de tous les commits marqués', async () => {
    const { depot, base } = initialiser();
    const fichierSuivant = 'test/suivant.test.ts';
    ecrire(depot, fichierSuivant, 'source\n');
    const second = commettre(depot, 'Premier commit du point suivant', '67.5');
    ecrire(depot, fichier, 'source\n');
    const premier = commettre(depot, 'Premier commit du point précédent', '67.4');
    ecrire(depot, 'test/ajout.test.ts', 'rouge\n');
    commettre(depot, 'Second commit du même point', '67.4');
    ecrire(depot, source, 'critère satisfait\n');
    const head = commettre(depot, 'Développement');

    const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
    const preuves = await prouverAcceptation({
      depot,
      base,
      chemins: ['test/'],
      lancer: {
        'test/': commande,
      },
    });
    expect(preuves).toMatchObject([
      {
        base: premier,
        head,
        outcome: 'fail',
        fail_to_pass: [fichier],
        suites: { head: { ids: [fichier, 'test/ajout.test.ts'] } },
      },
      { base: second, head, outcome: 'pass', fail_to_pass: [fichierSuivant] },
    ]);
  });
});

test.each([false, true])(
  '76.6b : preuve d’un point marqué par un commit vide avec complément (%s)',
  async (complement) => {
    const { depot, base } = initialiser();
    git(depot, 'commit', '--allow-empty', '-qm', 'Recette vide', '-m', 'Acceptation: 1.2');
    if (complement) ecrire(depot, fichier, 'source\n');
    const marque = complement ? commettre(depot, 'Recette du point', '1.2') : undefined;
    ecrire(depot, source, 'critère satisfait\n');
    const head = commettre(depot, 'Développement');
    const { produirePreuves } = await import('../src/acceptation/preuve.js');
    const rapports = await produirePreuves({
      depot,
      base,
      chemins: ['test/'],
      lancer: { 'test/': commande },
    });
    expect(rapports).toMatchObject([
      {
        point: '1.2',
        preuve: {
          outcome: complement ? 'pass' : 'cannot_evaluate',
          commands: complement
            ? [
                { head: marque, exit: 1 },
                { head, exit: 0 },
              ]
            : [],
          fail_to_pass: complement ? [fichier] : [],
          suites: { head: { ids: complement ? [fichier] : [] } },
        },
      },
    ]);
  },
);

test.each([false, true])(
  '76.6c : un développement intercalé empêche le rejeu, avec fixture (%s)',
  async (avecFixture) => {
    const { depot, base } = initialiser();
    const testRecette = 'test/recettes/note.cjs';
    const obsolete = 'test/fixtures/obsolete.cjs';
    if (avecFixture) {
      ecrire(depot, obsolete, '');
      commettre(depot, 'Fixture historique');
    }
    ecrire(depot, testRecette, 'process.exit(1);\n');
    const premier = commettre(depot, 'Première recette', '1.2');
    ecrire(depot, source, 'critère satisfait\n');
    if (avecFixture) ecrire(depot, 'test/fixtures/aide.cjs', 'module.exports = 42;\n');
    commettre(depot, 'Développement intercalé');
    if (avecFixture) rmSync(join(depot, obsolete));
    ecrire(
      depot,
      testRecette,
      `const { existsSync } = require('node:fs');
const echec = ${avecFixture ? "require('../fixtures/aide.cjs')" : '42'};
if (existsSync('${obsolete}')) process.exit(43);
if (!existsSync('${source}')) process.exit(echec);
`,
    );
    commettre(depot, 'Recette complétée', '1.2');
    const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
    const preuves = await prouverAcceptation({
      depot,
      base,
      chemins: ['test/', 'e2e/'],
      lancer: { 'test/recettes/': 'node {fichiers}' },
    });

    expect(preuves[0]).toMatchObject({
      base: premier,
      commands: [],
      fail_to_pass: [],
      outcome: 'cannot_evaluate',
      not_checked: [`${testRecette} (historique entrelacé : ${source})`],
    });
  },
);

test.each([false, true])(
  '76.6c : une fusion entre les recettes empêche le rejeu (modifiée : %s)',
  async (fusionModifiee) => {
    const { depot, base } = initialiser();
    git(depot, 'branch', '-M', 'main');
    git(depot, 'branch', 'recette');
    const cheminHorsRecette = fusionModifiee ? 'support/aide.cjs' : source;
    ecrire(depot, fusionModifiee ? 'test/fixture.cjs' : source, 'développement\n');
    commettre(depot, 'Développement sur main');
    git(depot, 'switch', 'recette');
    ecrire(depot, fichier, 'rouge\n');
    const premier = commettre(depot, 'Première recette', '1.2');
    git(depot, 'switch', 'main');
    git(depot, 'merge', '--no-ff', '--no-commit', 'recette');
    if (fusionModifiee) ecrire(depot, cheminHorsRecette, 'module.exports = 42;\n');
    commettre(depot, 'Fusion de la recette');
    ecrire(depot, fichier, 'source\n');
    commettre(depot, 'Recette complétée', '1.2');

    const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
    const preuves = await prouverAcceptation({
      depot,
      base,
      chemins: ['test/'],
      lancer: { 'test/': commande },
    });
    expect(preuves[0]).toMatchObject({
      base: premier,
      commands: [],
      not_checked: [`${fichier} (historique entrelacé : ${cheminHorsRecette})`],
      outcome: 'cannot_evaluate',
    });
  },
);

test.each(['pass', 'fail'])(
  '76.6c : deux recettes consécutives donnent %s après rejeu sur la seconde',
  async (outcome) => {
    const { depot, base } = initialiser();
    ecrire(depot, fichier, 'rouge\n');
    const premier = commettre(depot, 'Première recette', '1.2');
    ecrire(depot, fichier, 'source\n');
    const dernier = commettre(depot, 'Recette complétée', '1.2');
    ecrire(depot, outcome === 'pass' ? source : 'src/autre.ts', 'développement\n');
    const head = commettre(depot, 'Développement');

    const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
    const preuves = await prouverAcceptation({
      depot,
      base,
      chemins: ['test/'],
      lancer: { 'test/': commande },
    });
    expect(preuves[0]).toMatchObject({
      base: premier,
      commands: [
        { head: dernier, exit: 1 },
        { head, exit: outcome === 'pass' ? 0 : 1 },
      ],
      not_checked: [],
      outcome,
    });
  },
);

test.each([false, true])(
  '76.6c : le cache distingue deux bases pour un même rejeu (base saine en premier : %s)',
  async (baseSaineEnPremier) => {
    const { depot, base } = initialiser();
    const [pointEntrelace, pointSain] = baseSaineEnPremier ? ['1.3', '1.2'] : ['1.2', '1.3'];
    const autreFichier = 'test/autre.test.ts';
    ecrire(depot, fichier, 'vert\n');
    const baseEntrelacee = commettre(depot, 'Première recette', pointEntrelace);
    const cheminHorsRecette = 'test-support/aide\nlocale.cjs';
    ecrire(depot, cheminHorsRecette, 'module.exports = 42;\n');
    commettre(depot, 'Développement');
    git(
      depot,
      'commit',
      '--allow-empty',
      '-qm',
      'Début du second point',
      '-m',
      `Acceptation: ${pointSain}`,
    );
    const baseSaine = git(depot, 'rev-parse', 'HEAD');
    ecrire(depot, fichier, 'source\n');
    ecrire(depot, autreFichier, 'source\n');
    git(depot, 'add', '--', fichier, autreFichier);
    git(depot, 'commit', '-qm', 'Recette commune', '-m', 'Acceptation: 1.2\nAcceptation: 1.3');
    const rejeu = git(depot, 'rev-parse', 'HEAD');
    ecrire(depot, source, 'critère satisfait\n');
    commettre(depot, 'Développement final');

    const { produirePreuves } = await import('../src/acceptation/preuve.js');
    const { git: lireGit } = await import('../src/acceptation/verifier.js');
    const comparaisons: string[][] = [];
    const rapports = await produirePreuves(
      { depot, base, chemins: ['test/'], lancer: { 'test/': commande } },
      undefined,
      undefined,
      undefined,
      (racine, args) => {
        if (args[0] === 'diff') comparaisons.push(args.slice(4, 6));
        return lireGit(racine, args);
      },
    );

    const entrelace = {
      point: pointEntrelace,
      preuve: {
        base: baseEntrelacee,
        outcome: 'cannot_evaluate',
        not_checked: [fichier, autreFichier].map(
          (chemin) => `${chemin} (historique entrelacé : ${cheminHorsRecette})`,
        ),
      },
    };
    const sain = {
      point: pointSain,
      preuve: { base: baseSaine, outcome: 'pass', not_checked: [] },
    };
    expect(rapports).toMatchObject(baseSaineEnPremier ? [sain, entrelace] : [entrelace, sain]);
    expect(comparaisons).toEqual(
      (baseSaineEnPremier ? [baseSaine, baseEntrelacee] : [baseEntrelacee, baseSaine]).map(
        (origine) => [origine, rejeu],
      ),
    );
  },
);

test.each([false, true])(
  '76.6e : une suppression marquée retire le test du point, avec lanceur (%s)',
  async (lanceur) => {
    const { depot, base } = initialiser();
    ecrire(depot, fichier, 'source\n');
    commettre(depot, 'Première recette', '1.2');
    rmSync(join(depot, fichier));
    commettre(depot, 'Suppression de la recette', '1.2');

    const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
    const preuves = await prouverAcceptation({
      depot,
      base,
      chemins: ['test/'],
      lancer: lanceur ? { 'test/': commande } : {},
    });
    expect(preuves[0]).toMatchObject({
      commands: [],
      not_checked: [],
      outcome: 'cannot_evaluate',
    });
  },
);

test('76.6c : rejoue un test renommé sous son nom présent à head', async () => {
  const { depot, base } = initialiser();
  const renomme = 'test/recette-renommee.test.ts';
  ecrire(depot, fichier, 'source\n');
  commettre(depot, 'Première recette', '1.2');
  renameSync(join(depot, fichier), join(depot, renomme));
  commettre(depot, 'Renommage de la recette', '1.2');
  ecrire(depot, source, 'critère satisfait\n');
  commettre(depot, 'Développement');

  const { prouverAcceptation } = await import('../src/acceptation/preuve.js');
  const preuves = await prouverAcceptation({
    depot,
    base,
    chemins: ['test/'],
    lancer: { 'test/': commande },
  });
  expect(preuves[0]).toMatchObject({
    not_checked: [],
    fail_to_pass: [renomme],
    suites: { head: { ids: [renomme] } },
    outcome: 'pass',
  });
});

test('76.6b : le rôle acceptation prescrit un seul id par trailer', () => {
  const role = readFileSync(new URL('../kernel/roles/acceptation.md', import.meta.url), 'utf8');
  expect(role.replace(/\s+/g, ' ')).toContain('un trailer `Acceptation:` par pas, avec un seul id');
});

describe('runAcceptation preuve (67.4)', () => {
  test('code 0 et un seul objet JSON avec une preuve complète pour deux fichiers rouges puis verts', async () => {
    const { depot, base } = initialiser();
    const autre = 'test/autre.test.ts';
    const fichiers = [autre, fichier];
    for (const chemin of fichiers) ecrire(depot, chemin, 'source\n');
    const marque = commettre(depot, 'Acceptation du point', '67.4');
    ecrire(depot, source, 'critère satisfait\n');
    const head = commettre(depot, 'Développement');
    const worktrees = git(depot, 'worktree', 'list', '--porcelain');

    const { code, sortie } = await lancer(depot, base, '--json');

    expect(code).toBe(0);
    const rapport = JSON.parse(sortie.join('\n'));
    expect(Object.keys(rapport)).toEqual(['preuves']);
    const { preuves } = rapport;
    expect(preuves).toMatchObject([
      {
        schema_version: 1,
        repo: 'owner-a/depot-a',
        head,
        base: marque,
        outcome: 'pass',
        not_checked: [],
        suites: {
          base: { passed: 0, failed: 2, ids: expect.arrayContaining(fichiers) },
          head: { passed: 2, failed: 0, ids: expect.arrayContaining(fichiers) },
        },
        pass_to_fail: [],
        fail_to_pass: expect.arrayContaining(fichiers),
      },
    ]);
    const [preuve] = preuves;
    expect(preuve).not.toHaveProperty('relationship');
    expect(preuve.fail_to_pass).toHaveLength(2);
    expect(preuve.suites.base.ids).toHaveLength(2);
    expect(preuve.suites.head.ids).toHaveLength(2);
    const commandes = fichiers.flatMap((chemin) => [
      { argv: ['node', 'lanceur.cjs', ';', chemin], exit: 1, head: marque },
      { argv: ['node', 'lanceur.cjs', ';', chemin], exit: 0, head },
    ]);
    expect(preuve.commands).toHaveLength(commandes.length);
    expect(preuve.commands).toEqual(
      expect.arrayContaining(commandes.map((attendue) => expect.objectContaining(attendue))),
    );
    expect(git(depot, 'worktree', 'list', '--porcelain')).toBe(worktrees);
  });

  test.each([
    { cas: 'déjà vert au commit marqué', avant: 'vert', apres: 'vert', regressions: [] },
    { cas: 'encore rouge à la tête', avant: 'rouge', apres: 'rouge', regressions: [] },
    { cas: 'vert puis rouge', avant: 'vert', apres: 'rouge', regressions: [fichier] },
  ])('code 1 et nettoyage pour un fichier $cas', async ({ avant, apres, regressions }) => {
    const { depot, base } = initialiser();
    ecrire(depot, fichier, avant);
    const marque = commettre(depot, 'Acceptation du point', '67.4');
    ecrire(depot, fichier, apres);
    ecrire(depot, source, 'Développement\n');
    const head = commettre(depot, 'Développement');
    const worktrees = git(depot, 'worktree', 'list', '--porcelain');

    const { code, sortie } = await lancer(depot, base, '--json');

    expect(code).toBe(1);
    expect(JSON.parse(sortie.join('\n')).preuves).toMatchObject([
      {
        outcome: 'fail',
        pass_to_fail: regressions,
        commands: expect.arrayContaining([
          expect.objectContaining({ head: marque, exit: avant === 'vert' ? 0 : 1 }),
          expect.objectContaining({ head, exit: apres === 'vert' ? 0 : 1 }),
        ]),
      },
    ]);
    expect(git(depot, 'worktree', 'list', '--porcelain')).toBe(worktrees);
  });

  test.each([
    { cas: 'seul', avecEchec: false, resultat: 'cannot_evaluate' },
    { cas: 'avec un fichier encore rouge', avecEchec: true, resultat: 'fail' },
  ])(
    'code 1 et not_checked pour un fichier sans commande ($cas)',
    async ({ avecEchec, resultat }) => {
      const { depot, base } = initialiser();
      const sansCommande = 'e2e/sans-commande.spec.ts';
      ecrire(depot, sansCommande, 'source\n');
      if (avecEchec) ecrire(depot, fichier, 'rouge\n');
      commettre(depot, 'Acceptation du point', '67.4');
      ecrire(depot, source, 'Développement\n');
      commettre(depot, 'Développement');

      const { code, sortie } = await lancer(depot, base, '--json');

      expect(code).toBe(1);
      const { preuves } = JSON.parse(sortie.join('\n'));
      expect(preuves).toMatchObject([{ outcome: resultat }]);
      expect(preuves[0].not_checked).toHaveLength(1);
      expect(JSON.stringify(preuves[0].not_checked)).toContain(sansCommande);
      expect(preuves[0].commands).toHaveLength(avecEchec ? 2 : 0);
    },
  );

  test('sans --json, une seule ligne nomme le point, son résultat et le fichier en faute', async () => {
    const { depot, base } = initialiser();
    ecrire(depot, fichier, 'vert\n');
    commettre(depot, 'Acceptation du point', '67.4');

    const { code, sortie, erreurs } = await lancer(depot, base);

    expect(code).toBe(1);
    const lignes = [...sortie, ...erreurs];
    expect(lignes).toHaveLength(1);
    expect(lignes[0]).toContain('67.4');
    expect(lignes[0]).toMatch(/fail|échec|échou|en faute/i);
    expect(lignes[0]).toContain(fichier);
  });

  test('code 2 sans remote origin', async () => {
    const { depot, base } = initialiser();
    git(depot, 'remote', 'remove', 'origin');
    ecrire(depot, fichier, 'source\n');
    commettre(depot, 'Acceptation du point', '67.4');

    expect((await lancer(depot, base, '--json')).code).toBe(2);
  });

  test('code 0 et liste vide sans point couvert', async () => {
    const { depot, base } = initialiser();
    ecrire(depot, source, 'Développement\n');
    commettre(depot, 'Développement');

    const { code, sortie } = await lancer(depot, base, '--json');

    expect(code).toBe(0);
    expect(JSON.parse(sortie.join('\n'))).toEqual({ preuves: [] });
  });
});

test('76.6d : prépare les deux diffs avant toute preuve et ne relance aucun git après l’écart', async () => {
  const { depot, base } = initialiser();
  const attributs = join(depot, '.git', 'info', 'attributes');
  ecrire(
    depot,
    'lanceur.cjs',
    "require('node:fs').writeFileSync(process.env.AID_TEMOIN_ATTRIBUTS, '* -text\\n');\n",
  );
  commettre(depot, 'Lanceur du témoin');
  ecrire(depot, fichier, 'source\n');
  commettre(depot, 'Première recette', '1.2');
  ecrire(depot, 'test/autre.test.ts', 'source\n');
  commettre(depot, 'Seconde recette', '1.2');

  const { produirePreuves } = await import('../src/acceptation/preuve.js');
  const { git: lireGit } = await import('../src/acceptation/verifier.js');
  const { preparerControleMetadonnees } = await import('../src/daemon/boucle/controles.js');
  const verifierDepot = await preparerControleMetadonnees(depot);
  const appels: string[] = [];
  const [rapport] = await produirePreuves(
    { depot, base, chemins: ['test/'], lancer: { 'test/': 'node lanceur.cjs' } },
    undefined,
    { ...process.env, AID_TEMOIN_ATTRIBUTS: attributs },
    undefined,
    (racine, args) => {
      appels.push(args.slice(0, 2).join(' '));
      return lireGit(racine, args);
    },
    { verifierDepot },
  );
  expect(readFileSync(attributs, 'utf8')).toBe('* -text\n');
  expect(rapport?.preuve.outcome).toBe('cannot_evaluate');
  const premierWorktree = appels.indexOf('worktree add');
  expect(
    appels.slice(0, premierWorktree).filter((appel) => appel.startsWith('diff ')),
  ).toHaveLength(2);
  expect(appels.slice(premierWorktree)).toEqual(['worktree add']);
});
