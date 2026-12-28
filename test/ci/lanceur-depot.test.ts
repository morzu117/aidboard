import { preparerBundle } from '../../ci/remise.js';
import { stat } from 'node:fs/promises';
import { observerGit } from './transport-git.js';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CODE_PANNE_HOTE } from '../../ci/jobs.js';
import { nomInstanceDepot } from '../../ci/instance.js';
import { IMAGES } from '../../ci/images.js';
// Insertion seule : un second import du même module plutôt que de toucher la ligne existante.
import { spawnSync } from 'node:child_process';
import { NOM_PILOTE, PILOTE_ETAPES } from '../../ci/lanceur.js';
// 77.4.5 : même règle d'insertion seule pour l'espion du journal.
import { vi } from 'vitest';

const installation = resolve('ci');
const seuilDisque = 16e9;
const delaiTest = 20_000;
const delaiTestLong = 15_000;
// 77.4.5 (D77.4-ak) : /proc/<pid>/stat (starttime au champ 22) et /proc/<pid>/status (Uid:).
const uidLanceur = process.getuid?.() ?? 0;
const statPause = (pid: string, debut: string) =>
  `${pid} (catatonit) S 1 ${pid} ${pid} 0 -1 4194560 104 0 0 0 0 0 0 0 20 0 1 0 ${debut} 2232320 52\n`;
const statusPause = (uidReel: number) =>
  `Name:\tcatatonit\nPid:\t4242\nUid:\t${uidReel}\t${uidLanceur}\t${uidLanceur}\t${uidLanceur}\n`;

const depotId = 'depot-test';
const jobNom = 'depot-job';

const declarationMain = {
  schema: 'aid-ci-declaration/1',
  jobs: [
    {
      nom: jobNom,
      image: 'python3.12',
      etapes: ['echo depuis-main-1', 'echo depuis-main-2'],
      delaiMinutes: 5,
    },
  ],
};

const declarationTete = {
  schema: 'aid-ci-declaration/1',
  jobs: [
    {
      nom: jobNom,
      image: 'node22',
      etapes: ['echo depuis-tete'],
      delaiMinutes: 5,
    },
  ],
};

interface ConfigDepot {
  domicile?: string;
  depot: string;
  travail: string;
  installation: string;
  chemin: string;
  seuilDisque: number;
  placeLibre: (dossier: string) => number;
  remise?: string;
  depots: readonly { id: string; url: string }[];
  // 77.4.5 (D77.4-ag) : injections de la garde du processus pause.
  repertoireExecution?: string;
  proc?: string;
  lireFichier?: (chemin: string) => Promise<string>;
  // D77.4-ak : l'enregistrement écrit par l'unité pause, et son propriétaire attendu (root).
  identitePause?: string;
  uidProprietaireEnregistrement?: number;
}

interface Appel {
  tmpdir?: string;
  argv: string[];
  dossier: string;
}

interface DepotFixture {
  chemin: string;
  shaMainInitial: string;
  shaMain: string;
  shaTete: string;
}

interface DepotMinimalFixture {
  chemin: string;
  shaMain: string;
  shaTete: string;
}

function envGitHermetique(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'CI fictive',
    GIT_AUTHOR_EMAIL: 'ci@example.com',
    GIT_COMMITTER_NAME: 'CI fictive',
    GIT_COMMITTER_EMAIL: 'ci@example.com',
  };
}

async function ecrireDeclaration(chemin: string, declaration: unknown): Promise<void> {
  await mkdir(join(chemin, '.aid'), { recursive: true });
  await writeFile(join(chemin, '.aid', 'ci.json'), JSON.stringify(declaration));
}

/**
 * Un vrai dépôt git local : main avance après qu'une branche « tête » en a divergé,
 * et chacune porte sa propre déclaration pour vérifier laquelle le lanceur exécute.
 */
async function creerDepotSource(racine: string): Promise<DepotFixture> {
  const chemin = join(racine, 'depot-source');
  const home = join(racine, 'home-depot-source');
  await mkdir(chemin, { recursive: true });
  await mkdir(home, { recursive: true });
  const env = envGitHermetique(home);
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: chemin, env, encoding: 'utf8', timeout: 5000 }).trim();

  git(['init', '--quiet', '-b', 'main']);
  await ecrireDeclaration(chemin, declarationMain);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'déclaration initiale sur main']);
  const shaMainInitial = git(['rev-parse', 'HEAD']);

  git(['checkout', '--quiet', '-b', 'tete']);
  await ecrireDeclaration(chemin, declarationTete);
  await writeFile(join(chemin, 'temoin-tete.txt'), 'contenu propre à la tête');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'travail sur la tête']);
  const shaTete = git(['rev-parse', 'HEAD']);

  git(['checkout', '--quiet', 'main']);
  await writeFile(join(chemin, 'avance.txt'), 'main avance après le branchement de la tête');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'main avance']);
  const shaMain = git(['rev-parse', 'HEAD']);

  return { chemin, shaMainInitial, shaMain, shaTete };
}

/**
 * Un dépôt minimal, dont le contenu de main est entièrement contrôlé par l'appelant
 * (déclaration absente, invalide, ou sans le job attendu).
 */
async function creerDepotMinimal(
  racine: string,
  nom: string,
  ecrireSurMain?: (chemin: string) => Promise<void>,
): Promise<DepotMinimalFixture> {
  const chemin = join(racine, nom);
  const home = join(racine, `home-${nom}`);
  await mkdir(chemin, { recursive: true });
  await mkdir(home, { recursive: true });
  const env = envGitHermetique(home);
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: chemin, env, encoding: 'utf8', timeout: 5000 }).trim();

  git(['init', '--quiet', '-b', 'main']);
  await writeFile(join(chemin, 'README.txt'), 'dépôt de test minimal');
  if (ecrireSurMain) await ecrireSurMain(chemin);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'init']);
  const shaMain = git(['rev-parse', 'HEAD']);

  git(['checkout', '--quiet', '-b', 'tete']);
  await writeFile(join(chemin, 'tete.txt'), 'travail de tête');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'tete']);
  const shaTete = git(['rev-parse', 'HEAD']);

  return { chemin, shaMain, shaTete };
}

function scriptFauxPodman(racine: string): string {
  const parametres = JSON.stringify({ racine });
  return `#!${process.execPath}
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { racine } = ${parametres};
const argv = process.argv.slice(2);
const dossier = process.cwd();
if (argv[0] === 'run' && fs.existsSync(join(racine, 'inspection'))) {
  const travail = join(racine, 'travail');
  const cle = fs.readFileSync(join(racine, 'inspection'), 'utf8');
  const fichiers = fs.readdirSync(travail, { recursive: true })
    .map(nom => join(travail, nom)).filter(nom => fs.statSync(nom).isFile());
  const fuite = fichiers.some(nom => fs.readFileSync(nom).includes(cle));
  fs.writeFileSync(join(racine, 'inspection.json'), JSON.stringify({
    fuite, copie: fichiers.some(nom => nom.endsWith('/.git/config')), ssh: process.env.GIT_SSH_COMMAND
  }));
}
fs.appendFileSync(join(racine, 'appels.jsonl'), JSON.stringify({ argv, dossier, tmpdir: process.env.TMPDIR }) + '\\n');
const scenario = JSON.parse(fs.readFileSync(join(racine, 'scenario.json'), 'utf8') || '{}');

function valeurs(args, option) {
  return args.flatMap((arg, i) => {
    if (arg === option) return [args[i + 1]];
    return arg.startsWith(option + '=') ? [arg.slice(option.length + 1)] : [];
  });
}

const images = join(racine, 'images.json');
const noms = fs.existsSync(images) ? JSON.parse(fs.readFileSync(images, 'utf8')) : [];
const idImage = (nom) => createHash('sha256').update(nom).digest('hex');
const [action, sousAction] = argv;
const identifiant = 'f'.repeat(64);
const conteneur = join(racine, 'conteneur.json');
const arret = join(racine, 'arret');

if (action === 'build' || (action === 'image' && sousAction === 'build')) {
  const etiquettes = [...valeurs(argv, '--tag'), ...valeurs(argv, '-t')];
  if (!etiquettes.length) process.exit(2);
  fs.writeFileSync(images, JSON.stringify([...new Set([...noms, ...etiquettes])]));
  console.log(idImage(etiquettes[0]));
  process.exit(0);
}
if ((action === 'image' && sousAction === 'exists') || argv.includes('inspect')) {
  const nom = noms.find((nom) =>
    argv.some((arg) => [nom, idImage(nom), 'sha256:' + idImage(nom)].includes(arg)),
  );
  if (!nom) process.exit(1);
  if (argv.includes('inspect')) {
    const digest = 'sha256:' + idImage(nom);
    const format = [...valeurs(argv, '--format'), ...valeurs(argv, '-f')][0];
    console.log(format ? digest : JSON.stringify([{ Id: digest, Digest: digest, RepoTags: [nom] }]));
  }
  process.exit(0);
}
if (action === 'run') {
  const nom = valeurs(argv, '--name')[0] || identifiant;
  fs.writeFileSync(conteneur, JSON.stringify({ nom, identifiant }));
  console.log('sortie du conteneur fictif');
  function terminer(code) {
    if (argv.includes('--rm') && fs.existsSync(conteneur)) fs.unlinkSync(conteneur);
    process.exit(code);
  }
  if (scenario.attendreArret) {
    const debut = Date.now();
    const minuteur = setInterval(() => {
      if (fs.existsSync(arret)) {
        clearInterval(minuteur);
        terminer(143);
      } else if (Date.now() - debut > 8000) {
        clearInterval(minuteur);
        terminer(99);
      }
    }, 20);
  } else {
    terminer(scenario.sortie ?? 0);
  }
} else if (['stop', 'kill', 'rm'].includes(action)) {
  if (!fs.existsSync(conteneur)) process.exit(1);
  const { nom, identifiant } = JSON.parse(fs.readFileSync(conteneur, 'utf8'));
  if (!argv.includes(nom) && !argv.includes(identifiant)) process.exit(2);
  if (action === 'rm') fs.unlinkSync(conteneur);
  else fs.writeFileSync(arret, '');
} else {
  process.exit(2);
}
`;
}

function valeurs(argv: string[], option: string): string[] {
  return argv.flatMap((arg, index) => {
    if (arg === option) return [argv[index + 1]!];
    return arg.startsWith(option + '=') ? [arg.slice(option.length + 1)] : [];
  });
}

describe('lanceur de CI locale, dépôt inscrit (77.4.2)', () => {
  let lancer: (instance: string, config: ConfigDepot) => Promise<number>;
  let racine = '';
  let depotSource: DepotFixture;
  let config: ConfigDepot;

  beforeAll(async () => {
    // Le module est livré par le développement qui suit cette acceptation.
    const moduleLanceur = '../../ci/lanceur.ts';
    ({ lancer } = await import(moduleLanceur));
  }, delaiTest);

  beforeEach(async () => {
    racine = await mkdtemp(join(tmpdir(), 'aid-ci-lanceur-depot-'));
    const travail = join(racine, 'travail');
    const outils = join(racine, 'outils');
    await Promise.all([mkdir(travail), mkdir(outils)]);
    await writeFile(join(outils, 'podman'), scriptFauxPodman(racine), { mode: 0o700 });
    const gitSysteme = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
      timeout: 2000,
    }).trim();
    depotSource = await creerDepotSource(racine);
    config = {
      depot: 'https://exemple-non-utilisee.invalid/depot.git',
      travail,
      installation,
      // Le PATH isolé ne contient que le faux Podman et le vrai git du système.
      chemin: `${outils}:${dirname(gitSysteme)}`,
      seuilDisque,
      placeLibre: () => seuilDisque,
      depots: [{ id: depotId, url: depotSource.chemin }],
    };
    await scenariser({});
    // 77.4.5 : un processus pause sain, enregistré par son unité (D77.4-ak), sous un faux
    // runtime et un faux /proc ; le propriétaire attendu de l'enregistrement est injecté.
    config.repertoireExecution = join(racine, 'run');
    config.proc = join(racine, 'proc');
    config.identitePause = join(racine, 'run-aid-ci-pause', 'identite');
    config.uidProprietaireEnregistrement = uidLanceur;
    await mkdir(join(racine, 'run-aid-ci-pause'), { recursive: true });
    await writeFile(config.identitePause, '4242 987654\n');
    await mkdir(join(racine, 'run', 'libpod', 'tmp'), { recursive: true });
    await writeFile(join(racine, 'run', 'libpod', 'tmp', 'pause.pid'), '4242');
    await mkdir(join(racine, 'proc', '4242', 'root', 'tmp'), { recursive: true });
    await writeFile(join(racine, 'proc', '4242', 'stat'), statPause('4242', '987654'));
    await writeFile(join(racine, 'proc', '4242', 'status'), statusPause(uidLanceur));
  }, delaiTest);

  afterEach(async () => {
    if (!racine) return;
    await rm(racine, { recursive: true, force: true });
    racine = '';
  }, delaiTest);

  function scenariser(scenario: Record<string, unknown>): Promise<void> {
    return writeFile(join(racine, 'scenario.json'), JSON.stringify(scenario));
  }

  async function historique(): Promise<Appel[]> {
    const contenu = await readFile(join(racine, 'appels.jsonl'), 'utf8').catch(
      (erreur: unknown) => {
        if ((erreur as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw erreur;
      },
    );
    return contenu
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as Appel);
  }

  const depotIdHeureux = 'depot-heureux';

  function instanceHeureuse(id = depotId): string {
    return nomInstanceDepot({
      depot: id,
      tete: depotSource.shaTete,
      main: depotSource.shaMainInitial,
      job: jobNom,
    });
  }

  it.each([true, false])(
    'réserve TMPDIR à Podman pour un dépôt inscrit (domicile=%s)',
    async (avecDomicile) => {
      const dossier = join(racine, 'tmp-images');
      if (avecDomicile) config.domicile = racine;
      await writeFile(
        join(racine, 'outils', 'git'),
        `#!/bin/sh
[ -z "\${TMPDIR+x}" ] || exit 1
PATH=\${PATH#*:}
exec git "$@"
`,
        { mode: 0o700 },
      );
      expect(await lancer(instanceHeureuse(), config)).toBe(0);
      if (avecDomicile) expect((await stat(dossier)).mode & 0o777).toBe(0o700);
      const appels = await historique();
      expect(appels.length).toBeGreaterThan(0);
      for (const { tmpdir, argv } of appels) {
        expect(tmpdir).toBe(avecDomicile ? dossier : undefined);
        expect(valeurs(argv, '--env')).not.toContainEqual(expect.stringMatching(/^TMPDIR=/));
      }
    },
    delaiTest,
  );

  it('signale une panne de l’hôte si tmp-images est un fichier', async () => {
    config.domicile = racine;
    await writeFile(join(racine, 'tmp-images'), '');
    expect(await lancer(instanceHeureuse(), config)).toBe(CODE_PANNE_HOTE);
    expect(await historique()).toEqual([]);
  });

  it.each([true, false])(
    'isole le transport du clone de la copie et de Podman (prive=%s)',
    async (prive) => {
      const cle = `/var/lib/aid-ci-statut/lecture/${depotId}`;
      const verifier = await observerGit(join(racine, 'outils'), depotSource.chemin);
      await writeFile(join(racine, 'inspection'), cle);
      const url = prive ? 'ssh://git@github.com/exemple/confidentiel.git' : depotSource.chemin;
      const depots = [{ id: depotId, url, prive }];
      const remise = join(racine, 'remise');
      const bundle = join(remise, instanceHeureuse() + '.bundle');
      if (prive) {
        const statut = join(racine, 'statut');
        await mkdir(statut);
        await mkdir(remise);
        await observerGit(statut, depotSource.chemin);
        const lecture = { chemin: statut, travail: statut, depot: url, idPrive: depotId };
        const horsMain = instanceHeureuse().replace(
          depotSource.shaMainInitial,
          depotSource.shaTete,
        );
        await expect(preparerBundle(lecture, remise, horsMain)).rejects.toThrow(
          'Lecture Git privée en échec',
        );
        expect(await readdir(remise)).toEqual([]);
        await preparerBundle(lecture, remise, instanceHeureuse());
        expect((await stat(bundle)).mode & 0o777).toBe(0o640);
        const refs = execFileSync('git', ['bundle', 'list-heads', bundle], { encoding: 'utf8' });
        expect(refs.trim().split('\n').sort()).toEqual(
          [
            depotSource.shaMainInitial + ' refs/heads/main',
            depotSource.shaTete + ' refs/heads/tete',
          ].sort(),
        );
      }
      const journal = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(await lancer(instanceHeureuse(), { ...config, depots, remise })).toBe(0);
        await verifier(cle, false, ['clone']);
        const lancement = (await historique()).find(({ argv }) => argv[0] === 'run');
        expect(lancement?.argv.includes('--log-driver=none')).toBe(prive);
        expect(JSON.parse(await readFile(join(racine, 'inspection.json'), 'utf8'))).toEqual({
          fuite: false,
          copie: true,
        });
        expect(JSON.stringify(await historique())).not.toContain(cle);
        if (prive) {
          const autre = instanceHeureuse().replace(depotSource.shaTete, depotSource.shaMainInitial);
          await writeFile(join(remise, autre + '.bundle'), await readFile(bundle));
          expect(await lancer(autre, { ...config, depots, remise })).toBe(CODE_PANNE_HOTE);
          await writeFile(bundle, 'exemple/confidentiel');
          expect(await lancer(instanceHeureuse(), { ...config, depots, remise })).toBe(
            CODE_PANNE_HOTE,
          );
          await rm(bundle);
          expect(await lancer(instanceHeureuse(), { ...config, depots, remise })).toBe(
            CODE_PANNE_HOTE,
          );
          expect(
            journal.mock.calls.filter(([texte]) => texte === 'Panne de l’hôte pendant clone'),
          ).toHaveLength(3);
          expect(JSON.stringify(journal.mock.calls)).not.toContain('exemple/confidentiel');
        }
        expect(JSON.stringify(journal.mock.calls)).not.toContain(cle);
      } finally {
        journal.mockRestore();
      }
    },
    delaiTest,
  );

  it(
    'refuse une instance dont l’id de dépôt n’est pas inscrit dans config.depots, sans clone ni podman, et réussit pour un id inscrit',
    async () => {
      config.depots = [{ id: 'un-autre-depot', url: depotSource.chemin }];
      const code = await lancer(instanceHeureuse(), config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(await historique()).toHaveLength(0);
      expect(await readdir(config.travail).catch(() => [])).toEqual([]);

      config.depots = [...config.depots, { id: depotIdHeureux, url: depotSource.chemin }];
      expect(await lancer(instanceHeureuse(depotIdHeureux), config)).toBe(0);
    },
    delaiTest,
  );

  it(
    'refuse si le SHA de main n’est ni un ancêtre ni l’égal de origin/main dans le clone, sans podman run, et réussit avec le vrai SHA de main',
    async () => {
      const instance = nomInstanceDepot({
        depot: depotId,
        tete: depotSource.shaTete,
        // La tête a divergé de main après le commit commun : elle n'en est pas un ancêtre.
        main: depotSource.shaTete,
        job: jobNom,
      });
      const code = await lancer(instance, config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(false);
      expect(await readdir(config.travail).catch(() => [])).toEqual([]);

      expect(await lancer(instanceHeureuse(), config)).toBe(0);
    },
    delaiTest,
  );

  it(
    'refuse si la déclaration est absente sur main, sans podman run, et réussit pour un dépôt qui la déclare',
    async () => {
      const depot = await creerDepotMinimal(racine, 'depot-sans-declaration');
      config.depots = [
        { id: depotId, url: depot.chemin },
        { id: depotIdHeureux, url: depotSource.chemin },
      ];
      const instance = nomInstanceDepot({
        depot: depotId,
        tete: depot.shaTete,
        main: depot.shaMain,
        job: jobNom,
      });
      const code = await lancer(instance, config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(false);

      expect(await lancer(instanceHeureuse(depotIdHeureux), config)).toBe(0);
    },
    delaiTest,
  );

  it(
    'refuse si la déclaration de main n’est pas un JSON valide, sans podman run, et réussit pour un dépôt dont la déclaration est valide',
    async () => {
      const depot = await creerDepotMinimal(
        racine,
        'depot-declaration-invalide',
        async (chemin) => {
          await mkdir(join(chemin, '.aid'), { recursive: true });
          await writeFile(join(chemin, '.aid', 'ci.json'), '{ ceci n’est pas du json');
        },
      );
      config.depots = [
        { id: depotId, url: depot.chemin },
        { id: depotIdHeureux, url: depotSource.chemin },
      ];
      const instance = nomInstanceDepot({
        depot: depotId,
        tete: depot.shaTete,
        main: depot.shaMain,
        job: jobNom,
      });
      const code = await lancer(instance, config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(false);

      expect(await lancer(instanceHeureuse(depotIdHeureux), config)).toBe(0);
    },
    delaiTest,
  );

  it(
    'refuse si le job de l’instance est introuvable dans la déclaration de main, sans podman run, et réussit pour le job qui y figure',
    async () => {
      const depot = await creerDepotMinimal(racine, 'depot-job-introuvable', async (chemin) => {
        await ecrireDeclaration(chemin, {
          schema: 'aid-ci-declaration/1',
          jobs: [{ nom: 'un-autre-job', image: 'node22', etapes: ['echo x'], delaiMinutes: 5 }],
        });
      });
      config.depots = [
        { id: depotId, url: depot.chemin },
        { id: depotIdHeureux, url: depotSource.chemin },
      ];
      const instance = nomInstanceDepot({
        depot: depotId,
        tete: depot.shaTete,
        main: depot.shaMain,
        job: jobNom,
      });
      const code = await lancer(instance, config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(false);

      expect(await lancer(instanceHeureuse(depotIdHeureux), config)).toBe(0);
    },
    delaiTest,
  );

  it(
    'construit et exécute le job avec l’image et les étapes déclarées sur main, jamais celles de la tête',
    async () => {
      const code = await lancer(instanceHeureuse(), config);
      expect(code).toBe(0);

      const appels = await historique();
      const construction = appels.find(
        ({ argv }) => argv[0] === 'build' || (argv[0] === 'image' && argv[1] === 'build'),
      );
      expect(construction).toBeDefined();
      const image = IMAGES['python3.12'];
      expect([
        ...valeurs(construction!.argv, '--file'),
        ...valeurs(construction!.argv, '-f'),
      ]).toEqual([join(installation, image.recette)]);
      expect(valeurs(construction!.argv, '--build-arg')).toEqual([image.argument]);
      const etiquette = [
        ...valeurs(construction!.argv, '--tag'),
        ...valeurs(construction!.argv, '-t'),
      ][0];
      expect(etiquette).toBeTruthy();

      const executions = appels.filter(({ argv }) => argv[0] === 'run');
      expect(executions).toHaveLength(1);
      const { argv } = executions[0]!;

      expect(argv).toContain('--init');
      expect(argv).toContain('--pull=never');
      expect(argv).toEqual(
        expect.arrayContaining([
          '--memory=6g',
          '--memory-swap=6g',
          '--pids-limit=1024',
          '--cpus=5',
        ]),
      );
      expect(valeurs(argv, '--user')).toEqual(['1000:1000']);
      expect(valeurs(argv, '--userns')).toEqual(['keep-id:uid=1000,gid=1000']);
      expect(valeurs(argv, '--security-opt')).toEqual(['no-new-privileges']);
      expect(valeurs(argv, '--cap-drop')).toEqual(['all']);
      expect(valeurs(argv, '--device')).toEqual([]);
      expect(valeurs(argv, '--entrypoint')).toEqual(['bash']);
      const env = valeurs(argv, '--env');
      expect(env).toContain('HOME=/home/node');

      const positionImage = argv.indexOf(etiquette!);
      expect(positionImage).toBeGreaterThan(0);
      const commande = argv.slice(positionImage + 1);
      // D77.4-w : le pilote est un texte constant, les étapes sont des arguments positionnels.
      expect(commande.slice(0, 2)).toEqual(['-c', PILOTE_ETAPES]);
      expect(commande.slice(2)).toEqual([NOM_PILOTE, ...declarationMain.jobs[0]!.etapes]);
      expect(commande).toHaveLength(2 + 1 + declarationMain.jobs[0]!.etapes.length);

      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTest,
  );

  it(
    'traduit la sortie 125 du conteneur en panne de l’hôte (86)',
    async () => {
      await scenariser({ sortie: 125 });
      const code = await lancer(instanceHeureuse(), config);
      expect(code).toBe(CODE_PANNE_HOTE);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(true);
      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTest,
  );

  it(
    'utilise le délai déclaré par le job (minimum 1 minute), pas un repli interne plus court',
    async () => {
      await scenariser({ attendreArret: true });
      const code = await lancer(instanceHeureuse(), config);
      // Le faux Podman abandonne de lui-même après 8 s réelles sans qu'aucun arrêt n'ait
      // été demandé : le délai réellement utilisé (le délai déclaré, au moins 1 minute)
      // est donc bien plus long que ce repli, preuve qu'il n'utilise pas un délai interne
      // de quelques secondes.
      expect(code).toBe(99);
      expect(
        (await historique()).some(({ argv }) => argv[0] === 'stop' || argv[0] === 'kill'),
      ).toBe(false);
      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTestLong,
  );
  // 77.4.5 (D77.4-ag, ak) : la garde du processus pause vaut aussi pour les dépôts inscrits.
  const refuserLecture = (refuse: (chemin: string) => boolean) => async (chemin: string) => {
    if (refuse(resolve(chemin))) {
      throw Object.assign(new Error(`EACCES: ${chemin}`), { code: 'EACCES' });
    }
    return await readFile(chemin, 'utf8');
  };
  it.each([
    ['enregistrement absent', () => rm(join(racine, 'run-aid-ci-pause', 'identite'))],
    [
      'enregistrement illisible',
      async () => {
        const enregistrement = join(racine, 'run-aid-ci-pause', 'identite');
        config.lireFichier = refuserLecture((chemin) => chemin === enregistrement);
      },
    ],
    [
      'enregistrement d’un autre propriétaire',
      async () => {
        config.uidProprietaireEnregistrement = uidLanceur + 1;
      },
    ],
    ['pause.pid absent', () => rm(join(racine, 'run', 'libpod', 'tmp', 'pause.pid'))],
    [
      'pause.pid différent de l’enregistrement',
      async () => {
        await mkdir(join(racine, 'proc', '4243', 'root', 'tmp'), { recursive: true });
        await writeFile(join(racine, 'proc', '4243', 'stat'), statPause('4243', '987654'));
        await writeFile(join(racine, 'proc', '4243', 'status'), statusPause(uidLanceur));
        await writeFile(join(racine, 'run', 'libpod', 'tmp', 'pause.pid'), '4243');
      },
    ],
    [
      'starttime différente',
      () => writeFile(join(racine, 'proc', '4242', 'stat'), statPause('4242', '987655')),
    ],
    [
      'uid réel différent',
      () => writeFile(join(racine, 'proc', '4242', 'status'), statusPause(uidLanceur + 1)),
    ],
    ['/tmp perdu', () => rm(join(racine, 'proc', '4242', 'root', 'tmp'), { recursive: true })],
    [
      '/proc illisible',
      async () => {
        const proc = join(racine, 'proc');
        config.lireFichier = refuserLecture((chemin) => chemin.startsWith(proc + '/'));
      },
    ],
  ] as const)(
    'rend 86 avec la raison fixe, sans clone ni podman, pour un dépôt inscrit si %s',
    async (_cas, preparer) => {
      await preparer();
      const journal: string[] = [];
      const espion = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        journal.push(args.map(String).join(' '));
      });
      let code: number;
      try {
        code = await lancer(instanceHeureuse(), config);
      } finally {
        espion.mockRestore();
      }
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal.join('\n')).toContain(
        'Processus pause de Podman absent, hors de son unité, ou /tmp perdu',
      );
      // L'historique est celui du faux podman : vide, podman n'a jamais été appelé.
      expect(await historique()).toEqual([]);
      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTest,
  );

  it(
    'lance le job d’un dépôt inscrit quand le processus pause est celui enregistré',
    async () => {
      const lus: string[] = [];
      config.lireFichier = async (chemin: string) => {
        lus.push(resolve(chemin));
        return await readFile(chemin, 'utf8');
      };
      expect(await lancer(instanceHeureuse(), config)).toBe(0);
      expect(lus).toContain(join(racine, 'run-aid-ci-pause', 'identite'));
      expect(lus).toContain(join(racine, 'proc', '4242', 'stat'));
      expect(lus).toContain(join(racine, 'proc', '4242', 'status'));
      expect(lus.filter((chemin) => /\/cgroup$/.test(chemin))).toEqual([]);
      expect((await historique()).some(({ argv }) => argv[0] === 'run')).toBe(true);
    },
    delaiTest,
  );

  // Review Codex, constat 6 : la garde est refaite juste avant chaque appel à podman.
  it(
    'n’appelle pas podman pour un dépôt inscrit si la pause disparaît pendant le clone',
    async () => {
      const enregistrement = join(racine, 'run-aid-ci-pause', 'identite');
      let gardes = 0;
      config.lireFichier = async (chemin: string) => {
        if (resolve(chemin) === enregistrement && ++gardes > 1) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return await readFile(chemin, 'utf8');
      };
      const journal: string[] = [];
      const espion = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        journal.push(args.map(String).join(' '));
      });
      let code: number;
      try {
        code = await lancer(instanceHeureuse(), config);
      } finally {
        espion.mockRestore();
      }
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal.join('\n')).toContain(
        'Processus pause de Podman absent, hors de son unité, ou /tmp perdu',
      );
      expect(gardes).toBeGreaterThan(1);
      expect(await historique()).toEqual([]);
      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTest,
  );
});

// B1 / D77.4-w (review Codex) : le pilote des étapes, exécuté par le vrai bash de la machine,
// sans Podman ni conteneur. C'est lui qui garantit qu'aucune étape n'est sautée en silence.
describe('pilote des étapes d’un job déclaré (D77.4-w)', () => {
  function executerPilote(etapes: readonly string[]): { code: number; sortie: string } {
    const resultat = spawnSync('bash', ['-c', PILOTE_ETAPES, NOM_PILOTE, ...etapes], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (resultat.error) throw resultat.error;
    return { code: resultat.status ?? -1, sortie: resultat.stdout };
  }

  it('rend un code non nul dès qu’une étape échoue, même après un exit 0 (cas B1)', () => {
    // Avant la correction, `exit 0` terminait le shell unique et le `false` suivant
    // n'était jamais exécuté : le job sortait en 0.
    const { code, sortie } = executerPilote(['exit 0', 'false']);
    expect(code).not.toBe(0);
    expect(sortie).toContain('+ exit 0');
    expect(sortie).toContain('+ false');
  }, 15_000);

  it('rend un code non nul pour une première étape fausse, sans exécuter la suivante (cas B1)', () => {
    // `false && true` isolé dans son propre `bash -euo pipefail -c` sort en 1 : la liste
    // ET-OU rend 1 et plus aucune étape ne suit.
    const { code, sortie } = executerPilote(['false && true', 'true']);
    expect(code).toBe(1);
    expect(sortie).toBe('+ false && true\n');
  }, 15_000);

  it('sort au premier code non nul avec ce code et n’exécute pas les étapes suivantes', () => {
    const { code, sortie } = executerPilote(['true', 'exit 3', 'true']);
    expect(code).toBe(3);
    expect(sortie).toBe('+ true\n+ exit 3\n');
  }, 15_000);

  it('ne rend 0 qu’après la dernière étape', () => {
    const { code, sortie } = executerPilote(['true', 'true', 'true']);
    expect(code).toBe(0);
    expect(sortie).toBe('+ true\n+ true\n+ true\n');
  }, 15_000);

  it('passe chaque étape telle quelle, dollars, guillemets, point-virgule et accents graves compris', () => {
    const etape = 'printf "%s\\n" "$((1+1));a" "`echo b`" \'$NON_SUBSTITUE\'';
    const { code, sortie } = executerPilote([etape]);
    expect(code).toBe(0);
    // Le texte de l'étape est journalisé verbatim, puis interprété par son propre bash.
    expect(sortie).toBe(`+ ${etape}\n2;a\nb\n$NON_SUBSTITUE\n`);
  }, 15_000);

  it('n’expose pas les étapes précédentes : rien ne passe d’une étape à l’autre', () => {
    const { code, sortie } = executerPilote(['VARIABLE=1', 'echo "[${VARIABLE:-absente}]"']);
    expect(code).toBe(0);
    expect(sortie).toContain('[absente]');
  }, 15_000);
});
