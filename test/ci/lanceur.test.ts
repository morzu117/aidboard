import { lstat, utimes } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_PANNE_HOTE, JOBS } from '../../ci/jobs.js';
// Review Codex (77.4.5) : insertion seule, liens et témoin du conteneur.
import { existsSync } from 'node:fs';
import { symlink } from 'node:fs/promises';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, chmod: vi.fn(fs.chmod), rm: vi.fn(fs.rm) };
});

const sha = 'a'.repeat(40);
const autreSha = 'b'.repeat(40);
const depot = 'https://example.com/depot.git';
const installation = resolve('ci');
const seuilDisque = 16e9;
const temoins = {
  GH_TOKEN: 'jeton-fictif',
  SSH_AUTH_SOCK: 'socket-fictive',
  AID_HOME: 'aid-fictif',
  HTTPS_PROXY: 'https://example.com/proxy-fictif',
};
const messageConteneur = 'sortie du conteneur fictif';

interface Config {
  domicile?: string;
  depot: string;
  travail: string;
  installation: string;
  chemin: string;
  seuilDisque: number;
  placeLibre: (dossier: string) => number;
  delaiMinutes?: number;
  // 77.4.5 (D77.4-ag) : injections de la garde du processus pause.
  repertoireExecution?: string;
  proc?: string;
  lireFichier?: (chemin: string) => Promise<string>;
  // D77.4-ak : l'enregistrement écrit par l'unité pause, et son propriétaire attendu (root).
  identitePause?: string;
  uidProprietaireEnregistrement?: number;
}

interface Appel {
  outil: 'git' | 'podman';
  argv: string[];
  env: Record<string, string>;
  dossier: string;
}

interface Scenario {
  cloneEnEchec?: boolean;
  headDifferent?: boolean;
  imageEnEchec?: boolean;
  sortie?: number;
  attendreArret?: boolean;
  copieProtegee?: boolean;
}

const delaiTest = 15_000;
// 77.4.5 (D77.4-ag, ak) : la raison fixe de la garde, et l'identité du processus pause
// écrite par l'unité (`<pid> <starttime>`), relue dans /proc/<pid>/stat et /proc/<pid>/status.
const raisonPause = 'Processus pause de Podman absent, hors de son unité, ou /tmp perdu';
const debutPause = '987654';
const uidLanceur = process.getuid?.() ?? 0;
// Champ 22 = starttime ; les champs voisins (21 et 23) diffèrent pour qu'un décalage se voie.
const statPause = (pid: string, debut = debutPause, nom = 'catatonit') =>
  `${pid} (${nom}) S 1 ${pid} ${pid} 0 -1 4194560 104 0 0 0 0 0 0 0 20 0 1 0 ${debut} 2232320 52 ` +
  '18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 17 1 0 0 0 0 0\n';
const statusPause = (pid: string, uid: string = String(uidLanceur)) =>
  `Name:\tcatatonit\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t${pid}\nNgid:\t0\n` +
  `Pid:\t${pid}\nPPid:\t1\nTracerPid:\t0\nUid:\t${uid}\t${uidLanceur}\t${uidLanceur}\t${uidLanceur}\n` +
  `Gid:\t${uidLanceur}\t${uidLanceur}\t${uidLanceur}\t${uidLanceur}\n`;

function scriptFauxOutils(racine: string, gitSysteme: string): string {
  const parametres = JSON.stringify({ racine, gitSysteme, sha, autreSha, messageConteneur });
  return `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { basename, join, resolve } = require('node:path');
const { racine, gitSysteme, sha, autreSha, messageConteneur } = ${parametres};
const outil = basename(process.argv[1]);
const argv = process.argv.slice(2);
const dossier = process.cwd();
fs.appendFileSync(join(racine, 'appels.jsonl'), JSON.stringify({
  outil, argv, env: process.env, dossier,
}) + '\\n');
const scenario = JSON.parse(fs.readFileSync(join(racine, 'scenario.json'), 'utf8'));

function gitReel(copie, ...args) {
  const resultat = spawnSync(gitSysteme, ['-C', copie, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: racine, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  if (resultat.status !== 0) throw new Error(resultat.stderr || 'git local en échec');
  return resultat.stdout.trim();
}

function valeurs(args, option) {
  return args.flatMap((arg, i) => {
    if (arg === option) return [args[i + 1]];
    return arg.startsWith(option + '=') ? [arg.slice(option.length + 1)] : [];
  });
}

if (outil === 'git') {
  const copie = resolve(dossier, valeurs(argv, '-C').at(-1) || '.');
  if (argv.includes('clone')) {
    const destination = resolve(copie, argv.at(-1));
    if (fs.existsSync(destination) && fs.readdirSync(destination).length) process.exit(2);
    fs.mkdirSync(join(destination, 'ci'), { recursive: true });
    fs.writeFileSync(join(destination, 'ci', 'seccomp.json'), '{"defaultAction":"SCMP_ACT_ALLOW"}');
    fs.writeFileSync(join(destination, 'ci', 'Containerfile'), 'FROM example.com/image-fictive');
    fs.writeFileSync(join(destination, 'ci', 'Containerfile.labo'), 'FROM example.com/labo-fictif');
    fs.writeFileSync(join(destination, 'ci', 'jobs.ts'), 'export const JOBS = []');
    if (scenario.cloneEnEchec) process.exit(1);
    gitReel(destination, 'init', '-q');
    gitReel(destination, 'add', '.');
    gitReel(destination, '-c', 'user.name=CI fictive', '-c', 'user.email=ci@example.com',
      'commit', '-qm', 'checkout fictif');
    fs.writeFileSync(join(destination, '.git', 'sha-fictif'), gitReel(destination, 'rev-parse', 'HEAD'));
    process.exit(0);
  }
  if (argv.includes('checkout') && argv.includes('--detach') && argv.at(-1) === sha) {
    gitReel(copie, 'checkout', '--detach', fs.readFileSync(join(copie, '.git', 'sha-fictif'), 'utf8'));
    process.exit(0);
  }
  if (argv.includes('rev-parse') && argv.includes('HEAD')) {
    const tete = gitReel(copie, 'rev-parse', 'HEAD');
    if (tete !== fs.readFileSync(join(copie, '.git', 'sha-fictif'), 'utf8')) process.exit(2);
    console.log(scenario.headDifferent ? autreSha : sha);
    process.exit(0);
  }
  process.exit(2);
}

const images = join(racine, 'images.json');
const noms = fs.existsSync(images) ? JSON.parse(fs.readFileSync(images, 'utf8')) : [];
const idImage = (nom) => createHash('sha256').update(nom).digest('hex');
const [action, sousAction] = argv;
const identifiant = 'f'.repeat(64);
const conteneur = join(racine, 'conteneur.json');
const arret = join(racine, 'arret');
if (action === 'build' || (action === 'image' && sousAction === 'build')) {
  if (scenario.imageEnEchec) process.exit(1);
  const etiquettes = [...valeurs(argv, '--tag'), ...valeurs(argv, '-t')];
  if (!etiquettes.length) process.exit(2);
  fs.writeFileSync(images, JSON.stringify([...new Set([...noms, ...etiquettes])]));
  console.log(idImage(etiquettes[0]));
  process.exit(0);
}
if ((action === 'image' && sousAction === 'exists') || argv.includes('inspect')) {
  const nom = noms.find((nom) => argv.some((arg) => [nom, idImage(nom), 'sha256:' + idImage(nom)].includes(arg)));
  if (!nom) process.exit(1);
  if (argv.includes('inspect')) {
    const digest = 'sha256:' + idImage(nom);
    const format = [...valeurs(argv, '--format'), ...valeurs(argv, '-f')][0];
    console.log(format ? digest : JSON.stringify([{ Id: digest, Digest: digest, RepoTags: [nom] }]));
  }
  process.exit(0);
}
if (action === 'run') {
  const volume = [...valeurs(argv, '--volume'), ...valeurs(argv, '-v')][0] || '';
  const copie = volume.split(':')[0];
  const nom = valeurs(argv, '--name')[0] || identifiant;
  const cidfile = valeurs(argv, '--cidfile')[0];
  if (cidfile) fs.writeFileSync(cidfile, identifiant);
  fs.writeFileSync(conteneur, JSON.stringify({ copie, nom, identifiant }));
  if (scenario.copieProtegee && copie && fs.existsSync(join(copie, '.git'))) {
    const repertoire = join(copie, 'fichiers-du-conteneur');
    fs.mkdirSync(repertoire);
    fs.writeFileSync(join(repertoire, 'temoin'), 'fichier fictif');
    fs.chmodSync(repertoire, 0o500);
  }
  console.log(messageConteneur);
  function terminer(code) {
    if (argv.includes('--rm') && fs.existsSync(conteneur)) fs.unlinkSync(conteneur);
    process.exit(code);
  }
  if (scenario.attendreArret) {
    const debut = Date.now();
    setInterval(() => {
      if (fs.existsSync(arret)) terminer(143);
      if (Date.now() - debut > 8000) {
        fs.writeFileSync(join(racine, 'expiration-factice'), '');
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
} else if (action === 'unshare' && sousAction === 'rm') {
  const copie = resolve(argv.at(-1));
  if (copie === racine || !copie.startsWith(join(racine, 'travail') + '/')) process.exit(2);
  const protege = join(copie, 'fichiers-du-conteneur');
  if (fs.existsSync(protege)) fs.chmodSync(protege, 0o700);
  fs.rmSync(copie, { recursive: true, force: true });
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

function etiquetteImage(argv: string[]): string {
  const [etiquette] = [...valeurs(argv, '--tag'), ...valeurs(argv, '-t')];
  expect(etiquette).toBeTruthy();
  return etiquette!;
}

function referencesImage(argv: string[]): string[] {
  const etiquette = etiquetteImage(argv);
  const id = createHash('sha256').update(etiquette).digest('hex');
  return [etiquette, id, `sha256:${id}`];
}

function argumentsConstruction(appels: Appel[]): string[][] {
  return appels
    .filter(({ outil, argv }) => outil === 'podman' && argv.slice(0, 2).includes('build'))
    .map(({ argv }) => argv);
}

describe('lanceur de CI locale (75.3b)', () => {
  let lancer: (instance: string, config: Config) => Promise<number>;
  let racine = '';
  let config: Config;
  const cheminInitial = process.env.PATH ?? '';

  beforeAll(async () => {
    // Le module est livré par le développement qui suit cette acceptation.
    const moduleLanceur = '../../ci/lanceur.ts';
    ({ lancer } = await import(moduleLanceur));
  }, delaiTest);

  beforeEach(async () => {
    racine = await mkdtemp(join(tmpdir(), 'aid-ci-lanceur-'));
    const outils = join(racine, 'outils');
    const travail = join(racine, 'travail');
    await Promise.all([mkdir(travail), mkdir(outils)]);
    const gitSysteme = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
      env: { PATH: cheminInitial },
      timeout: 2000,
    }).trim();
    const script = scriptFauxOutils(racine, gitSysteme);
    await Promise.all(
      ['git', 'podman'].map((outil) => writeFile(join(outils, outil), script, { mode: 0o700 })),
    );
    config = {
      depot,
      travail,
      installation,
      // Le PATH isolé ne permet aucun repli sur le vrai Podman.
      chemin: outils,
      seuilDisque,
      placeLibre: () => seuilDisque,
    };
    await scenariser({});
    // 77.4.5 : un processus pause sain, enregistré par son unité (D77.4-ak), sous un faux
    // runtime et un faux /proc. Le propriétaire attendu de l'enregistrement (root en production)
    // est injecté : le test ne tourne pas sous root.
    config.repertoireExecution = join(racine, 'run');
    config.proc = join(racine, 'proc');
    config.identitePause = join(racine, 'run-aid-ci-pause', 'identite');
    config.uidProprietaireEnregistrement = uidLanceur;
    await mkdir(join(racine, 'run-aid-ci-pause'), { recursive: true });
    await writeFile(config.identitePause, `4242 ${debutPause}\n`);
    await mkdir(join(racine, 'run', 'libpod', 'tmp'), { recursive: true });
    await writeFile(join(racine, 'run', 'libpod', 'tmp', 'pause.pid'), '4242');
    await mkdir(join(racine, 'proc', '4242', 'root', 'tmp'), { recursive: true });
    await writeFile(join(racine, 'proc', '4242', 'stat'), statPause('4242'));
    await writeFile(join(racine, 'proc', '4242', 'status'), statusPause('4242'));
    vi.stubEnv('PATH', config.chemin);
    for (const [nom, valeur] of Object.entries(temoins)) vi.stubEnv(nom, valeur);
  }, delaiTest);

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (!racine) return;
    // Répare le témoin de permissions même si le lanceur oublie son repli.
    const travail = join(racine, 'travail');
    for (const copie of await readdir(travail).catch(() => [])) {
      await chmod(join(travail, copie, 'fichiers-du-conteneur'), 0o700).catch(() => {});
    }
    await rm(racine, { recursive: true, force: true });
    racine = '';
  }, delaiTest);

  function scenariser(scenario: Scenario): Promise<void> {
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

  async function executer(cle = 'gate-22'): Promise<number> {
    const code = await lancer(`${sha}-${cle}`, config);
    for (const { env } of await historique()) {
      for (const nom of Object.keys(temoins)) expect(Object.hasOwn(env, nom), nom).toBe(false);
    }
    return code;
  }

  it.each([true, false])(
    'réserve TMPDIR à Podman quand un domicile est défini (domicile=%s)',
    async (avecDomicile) => {
      const dossier = join(racine, 'tmp-images');
      if (avecDomicile) config.domicile = racine;
      expect(await executer()).toBe(0);
      if (avecDomicile) expect((await lstat(dossier)).mode & 0o777).toBe(0o700);
      const appels = await historique();
      expect(appels.map(({ outil }) => outil)).toEqual(expect.arrayContaining(['git', 'podman']));
      for (const { outil, env, argv } of appels) {
        expect(env.TMPDIR).toBe(avecDomicile && outil === 'podman' ? dossier : undefined);
        expect(valeurs(argv, '--env')).not.toContainEqual(expect.stringMatching(/^TMPDIR=/));
      }
    },
    delaiTest,
  );

  it(
    'ramène les permissions de tmp-images de 0755 à 0700',
    async () => {
      config.domicile = racine;
      const dossier = join(racine, 'tmp-images');
      await mkdir(dossier);
      await chmod(dossier, 0o755);
      expect(await executer()).toBe(0);
      expect((await lstat(dossier)).mode & 0o777).toBe(0o700);
    },
    delaiTest,
  );

  it('refuse un lien symbolique vers un dossier à la place de tmp-images', async () => {
    config.domicile = racine;
    await symlink(config.travail, join(racine, 'tmp-images'));
    expect(await executer()).toBe(CODE_PANNE_HOTE);
    expect(await historique()).toEqual([]);
  });

  it('signale une panne de l’hôte si chmod échoue sur tmp-images', async () => {
    config.domicile = racine;
    const droits = vi.mocked(chmod).mockRejectedValueOnce(new Error('EPERM'));
    const journal = vi.spyOn(console, 'log');
    try {
      expect(await executer()).toBe(CODE_PANNE_HOTE);
      expect(droits).toHaveBeenCalledWith(join(racine, 'tmp-images'), 0o700);
      expect(journal).toHaveBeenCalledWith(
        'Panne de l’hôte pendant préparation du dossier temporaire de Podman',
      );
      expect(await historique()).toEqual([]);
    } finally {
      droits.mockRestore();
      journal.mockRestore();
    }
  });

  it(
    'poursuit la purge et le job si rm puis podman unshare échouent sur une entrée',
    async () => {
      config.domicile = racine;
      const dossier = join(racine, 'tmp-images');
      await mkdir(dossier);
      const hier = new Date(Date.now() - 25 * 3600_000);
      for (const nom of ['a', 'b']) {
        const chemin = join(dossier, nom);
        await writeFile(chemin, '');
        await utimes(chemin, hier, hier);
      }
      // Le faux Podman refuse toute suppression hors du répertoire de travail.
      const suppression = vi.mocked(rm).mockClear().mockRejectedValueOnce(new Error('EACCES'));
      const avertissement = vi.spyOn(console, 'warn');
      try {
        expect(await executer()).toBe(0);
        const chemin = suppression.mock.calls[0]![0];
        expect(await readdir(dossier)).toHaveLength(1);
        expect(existsSync(chemin)).toBe(true);
        const repli = (await historique()).find(({ argv }) => argv[0] === 'unshare');
        expect(repli?.argv).toEqual(['unshare', 'rm', '-rf', '--', chemin]);
        expect(repli?.env.TMPDIR).toBe(dossier);
        expect(avertissement).toHaveBeenCalledOnce();
      } finally {
        suppression.mockRestore();
        avertissement.mockRestore();
      }
    },
    delaiTest,
  );

  it('signale une panne de l’hôte si tmp-images est un fichier', async () => {
    config.domicile = racine;
    await writeFile(join(racine, 'tmp-images'), '');
    expect(await executer()).toBe(CODE_PANNE_HOTE);
    expect(await historique()).toEqual([]);
  });

  it(
    'purge seulement les entrées de tmp-images de plus de 24 h',
    async () => {
      config.domicile = racine;
      const dossier = join(racine, 'tmp-images');
      const ancien = join(dossier, 'ancien');
      await mkdir(ancien, { recursive: true });
      await writeFile(join(ancien, 'reste'), '');
      await writeFile(join(dossier, 'récent'), '');
      const hier = new Date(Date.now() - 25 * 3600_000);
      await utimes(ancien, hier, hier);
      expect(await executer()).toBe(0);
      expect(await readdir(dossier)).toEqual(['récent']);
    },
    delaiTest,
  );

  function executerAvecSortie(cle: string, octetsLibres = seuilDisque) {
    // Un processus distinct capture autant console.log que le descripteur hérité par Podman.
    const script = `
      import { createServer } from 'vite';
      const [instance, contenu, octetsLibres] = process.argv.slice(1);
      const serveur = await createServer({ configFile: false, logLevel: 'silent',
        server: { middlewareMode: true, watch: null, ws: false } });
      try {
        const { lancer } = await serveur.ssrLoadModule('/ci/lanceur.ts');
        const config = JSON.parse(contenu);
        const placeLibre = (dossier) => {
          if (dossier !== config.travail) throw new Error('Mauvais dossier pour la garde disque');
          return Number(octetsLibres);
        };
        process.exitCode = await lancer(instance, { ...config, placeLibre });
      } finally {
        await serveur.close();
      }
    `;
    const execution = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        script,
        `${sha}-${cle}`,
        JSON.stringify(config),
        String(octetsLibres),
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(execution.error).toBeUndefined();
    return execution;
  }

  async function verifierNettoyage(): Promise<void> {
    expect(await readdir(config.travail)).toEqual([]);
    expect(await readdir(racine)).not.toContain('conteneur.json');
  }

  it.each(['invalide', `${sha}-inconnu`, `${sha}-gate-22 gate-24`])(
    'refuse l’instance %s avant tout appel externe',
    async (instance) => {
      expect(await lancer(instance, config)).toBe(CODE_PANNE_HOTE);
      expect(await historique()).toHaveLength(0);
    },
    delaiTest,
  );

  it(
    'signale le manque de place disque avant le clone',
    async () => {
      const execution = executerAvecSortie('gate-22', seuilDisque - 1);
      expect(execution.status).toBe(CODE_PANNE_HOTE);
      expect(execution.stdout).toMatch(/place disque/i);
      expect(await historique()).toHaveLength(0);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'clone dans une copie neuve et vérifie HEAD après le checkout détaché',
    async () => {
      expect(await executer()).toBe(0);
      expect(await executer()).toBe(0);
      const appels = await historique();
      const git = appels.filter(({ outil }) => outil === 'git');
      const copies = git
        .filter(({ argv }) => argv.includes('clone'))
        .map(({ argv, dossier }) => {
          expect(argv).toContain(depot);
          const copie = resolve(dossier, argv.at(-1)!);
          expect(copie.startsWith(config.travail + '/')).toBe(true);
          return copie;
        });
      expect(copies).toHaveLength(2);
      expect(new Set(copies).size).toBe(2);
      for (const copie of copies) {
        const dansCopie = git.filter(
          ({ argv, dossier }) => resolve(dossier, valeurs(argv, '-C').at(-1) ?? '.') === copie,
        );
        const checkout = dansCopie.findIndex(({ argv }) => argv.includes('checkout'));
        const controle = dansCopie.findIndex(
          ({ argv }) => argv.includes('rev-parse') && argv.includes('HEAD'),
        );
        expect(checkout).toBeGreaterThanOrEqual(0);
        expect(dansCopie[checkout]?.argv).toEqual(expect.arrayContaining(['--detach', sha]));
        expect(controle).toBeGreaterThan(checkout);
        const clone = appels.findIndex(
          ({ argv, dossier }) => argv.includes('clone') && resolve(dossier, argv.at(-1)!) === copie,
        );
        const run = appels.findIndex(
          ({ argv }) =>
            argv[0] === 'run' &&
            valeurs(argv, '--volume').some((volume) => volume.startsWith(copie + ':')),
        );
        expect(appels.indexOf(dansCopie[checkout]!)).toBeGreaterThan(clone);
        expect(run).toBeGreaterThan(appels.indexOf(dansCopie[controle]!));
      }
      for (const { env } of git) {
        expect(env.GIT_TERMINAL_PROMPT).toBe('0');
        expect(env.GIT_CONFIG_NOSYSTEM === '1' || env.GIT_CONFIG_SYSTEM === '/dev/null').toBe(true);
        expect(
          env.GIT_CONFIG_GLOBAL === '/dev/null' ||
            (env.HOME !== process.env.HOME &&
              env.XDG_CONFIG_HOME !==
                (process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '', '.config'))),
        ).toBe(true);
      }
      await verifierNettoyage();
    },
    delaiTest,
  );

  it.each([
    ['clone en échec', { cloneEnEchec: true }],
    ['HEAD différent', { headDifferent: true }],
    ['construction en échec', { imageEnEchec: true }],
  ] as const)(
    'rend 86 et nettoie si %s',
    async (_cas, scenario) => {
      await scenariser(scenario);
      expect(await executer()).toBe(CODE_PANNE_HOTE);
      const appels = await historique();
      expect(appels.some(({ outil, argv }) => outil === 'podman' && argv[0] === 'run')).toBe(false);
      if ('cloneEnEchec' in scenario)
        expect(appels.some(({ argv }) => argv.includes('clone'))).toBe(true);
      if ('headDifferent' in scenario)
        expect(appels.some(({ argv }) => argv.includes('rev-parse') && argv.includes('HEAD'))).toBe(
          true,
        );
      if ('imageEnEchec' in scenario) expect(argumentsConstruction(appels)).toHaveLength(1);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'réutilise l’image du même Containerfile installé lors du job suivant',
    async () => {
      expect(await executer()).toBe(0);
      expect(await executer()).toBe(0);
      const appels = await historique();
      expect(argumentsConstruction(appels)).toHaveLength(1);
      expect(
        appels.filter(({ outil, argv }) => outil === 'podman' && argv[0] === 'run'),
      ).toHaveLength(2);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'reconstruit l’image si le Containerfile installé change',
    async () => {
      config.installation = join(racine, 'installation');
      await cp(installation, config.installation, { recursive: true });
      expect(await executer()).toBe(0);
      const fichier = join(config.installation, 'Containerfile');
      await writeFile(fichier, '\n# variation fictive du fichier installé\n', { flag: 'a' });
      expect(await executer()).toBe(0);
      const constructions = argumentsConstruction(await historique());
      expect(constructions).toHaveLength(2);
      const etiquettes = constructions.map(etiquetteImage);
      expect(new Set(etiquettes).size).toBe(2);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it.each(JOBS)(
    'construit et exécute $cle avec la configuration installée',
    async (job) => {
      expect(await executer(job.cle)).toBe(0);
      const appels = await historique();
      const constructions = argumentsConstruction(appels);
      const fichierConstruit = (argv: string[]) => [
        ...valeurs(argv, '--file'),
        ...valeurs(argv, '-f'),
      ];
      const argumentsImage = (argv: string[]) => valeurs(argv, '--build-arg');

      expect(constructions).toHaveLength(job.image === 'labo' ? 2 : 1);
      const base = constructions[0]!;
      expect(fichierConstruit(base)).toEqual([join(installation, 'Containerfile')]);
      const version = job.image === 'node24' ? '24' : '22';
      const versionExplicite = argumentsImage(base).filter((arg) =>
        arg.startsWith('NODE_VERSION='),
      );
      if (version === '24' || versionExplicite.length) {
        expect(versionExplicite).toEqual([`NODE_VERSION=${version}`]);
      }

      const construction = constructions.at(-1)!;
      if (job.image === 'labo') {
        expect(fichierConstruit(construction)).toEqual([join(installation, 'Containerfile.labo')]);
        const imageBase = argumentsImage(construction)
          .find((argument) => argument.startsWith('IMAGE_NODE22='))
          ?.slice('IMAGE_NODE22='.length);
        expect(referencesImage(base)).toContain(imageBase);
        expect(
          resolve(appels.find(({ argv }) => argv === construction)!.dossier, construction.at(-1)!),
        ).toBe(installation);
      }

      const executions = appels.filter(
        ({ outil, argv }) => outil === 'podman' && argv[0] === 'run',
      );
      expect(executions).toHaveLength(1);
      const { argv } = executions[0]!;
      expect(argv).toContain('--pull=never');
      expect(valeurs(argv, '--user')).toEqual([`${job.uidInterne}:${job.uidInterne}`]);
      expect(valeurs(argv, '--userns')).toEqual([
        job.uidInterne === 0 ? 'host' : 'keep-id:uid=1000,gid=1000',
      ]);
      expect(valeurs(argv, '--device').map((device) => device.split(':')[0])).toEqual(
        job.tun ? ['/dev/net/tun'] : [],
      );
      expect(valeurs(argv, '--security-opt').sort()).toEqual(
        job.palier === 'proc'
          ? [`seccomp=${join(installation, 'seccomp.json')}`, 'unmask=/proc/*'].sort()
          : [],
      );
      const clone = appels.find(({ outil, argv }) => outil === 'git' && argv.includes('clone'))!;
      const copie = resolve(clone.dossier, clone.argv.at(-1)!);
      expect(valeurs(argv, '-v')).toEqual([]);
      expect(valeurs(argv, '--volume')).toHaveLength(1);
      expect(valeurs(argv, '--volume')[0]?.split(':').slice(0, 2)).toEqual([copie, '/src']);
      expect(valeurs(argv, '--workdir')).toEqual(['/src']);

      const references = referencesImage(construction);
      const positionImage = argv.findIndex((argument) => references.includes(argument));
      expect(positionImage).toBeGreaterThan(0);
      const options = argv.slice(1, positionImage);
      expect(options).toContain('--init');
      expect(options).toEqual(
        expect.arrayContaining([
          '--memory=6g',
          '--memory-swap=6g',
          '--pids-limit=1024',
          '--cpus=5',
        ]),
      );
      expect(
        options.filter(
          (arg) =>
            /^(?:--privileged|--cap-add|--mount|--env-host|--env-file|--volumes-from)(?:=|$)/.test(
              arg,
            ) || /seccomp=unconfined|(?:podman|docker)\.sock/.test(arg),
        ),
      ).toEqual([]);
      expect(valeurs(options, '-e')).toEqual([]);
      const env = valeurs(options, '--env');
      for (const variable of env) expect(variable).toMatch(/^[A-Z][A-Z_0-9]*=.+$/);
      const variables = Object.fromEntries(
        env.map((variable) => {
          const separateur = variable.indexOf('=');
          return [variable.slice(0, separateur), variable.slice(separateur + 1)];
        }),
      );
      expect(Object.keys(variables)).toHaveLength(env.length);
      expect(variables).toMatchObject({
        ...job.env,
        CI: 'true',
        HOME: job.uidInterne === 0 ? '/root' : '/home/node',
        RUNNER_TEMP: expect.stringMatching(/^\/.+/),
      });
      for (const nom of Object.keys(variables)) {
        expect([
          'CI',
          'HOME',
          'RUNNER_TEMP',
          'NO_COLOR',
          'DEBIAN_FRONTEND',
          'GITHUB_PATH',
          ...Object.keys(job.env),
        ]).toContain(nom);
      }

      const commande = argv.slice(positionImage + 1);
      const entree = valeurs(options, '--entrypoint')[0];
      const [shell, ...argumentsShell] = entree ? [entree, ...commande] : commande;
      expect(shell?.split('/').at(-1)).toBe('bash');
      expect(argumentsShell.slice(0, 4)).toEqual(['-euo', 'pipefail', '-c', expect.any(String)]);
      expect(argumentsShell).toHaveLength(4);
      expect(
        argumentsShell[3]
          ?.trim()
          .split(/\s*&&\s*|\r?\n/)
          .map((etape) => etape.trim()),
      ).toEqual(job.etapes);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it.each([
    [0, 0],
    [3, 3],
    [86, 1],
    [125, CODE_PANNE_HOTE],
  ])(
    'traduit la sortie %i en %i et nettoie le conteneur et la copie',
    async (codePodman, codeAttendu) => {
      await scenariser({ sortie: codePodman });
      expect(await executer()).toBe(codeAttendu);
      expect(
        (await historique()).some(({ outil, argv }) => outil === 'podman' && argv[0] === 'run'),
      ).toBe(true);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'arrête le conteneur au délai, rend 124 et nettoie',
    async () => {
      config.delaiMinutes = 0.02;
      await scenariser({ attendreArret: true });
      expect(await executer()).toBe(124);
      expect(await readdir(racine)).not.toContain('expiration-factice');
      const appels = await historique();
      const run = appels.findIndex(({ outil, argv }) => outil === 'podman' && argv[0] === 'run');
      expect(run).toBeGreaterThanOrEqual(0);
      expect(
        appels.findIndex(
          ({ outil, argv }) => outil === 'podman' && ['stop', 'kill'].includes(argv[0]!),
        ),
      ).toBeGreaterThan(run);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it.skipIf(process.getuid?.() === 0)(
    'retire une copie protégée avec podman unshare rm',
    async () => {
      await scenariser({ copieProtegee: true });
      expect(await executer()).toBe(0);
      const appels = await historique();
      const run = appels.findIndex(({ outil, argv }) => outil === 'podman' && argv[0] === 'run');
      expect(run).toBeGreaterThanOrEqual(0);
      const copie = valeurs(appels[run]!.argv, '--volume')[0]?.split(':')[0];
      const repli = appels.findIndex(
        ({ outil, argv }) =>
          outil === 'podman' && argv[0] === 'unshare' && argv[1] === 'rm' && argv.at(-1) === copie,
      );
      expect(repli).toBeGreaterThan(run);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'écrit le SHA, le job, l’image et la commande avant la sortie du conteneur',
    async () => {
      const execution = executerAvecSortie('gate-22');
      expect(execution.status).toBe(0);
      const position = execution.stdout.indexOf(messageConteneur);
      expect(position).toBeGreaterThan(0);
      const entete = execution.stdout.slice(0, position);
      const [construction] = argumentsConstruction(await historique());
      expect(construction).toBeDefined();
      expect(entete).toContain(sha);
      expect(entete).toContain('gate-22');
      expect(referencesImage(construction!).some((reference) => entete.includes(reference))).toBe(
        true,
      );
      for (const etape of JOBS.find(({ cle }) => cle === 'gate-22')!.etapes)
        expect(entete).toContain(etape);
    },
    delaiTest,
  );

  // 77.4.5 (D77.4-ag, ak) : avant tout podman, le processus pause doit être celui que
  // aid-ci-podman-pause.service a enregistré (même pid, même starttime, uid réel du lanceur) et
  // voir son /tmp. Égalité exacte partout, illisible = panne, et jamais de recréation.
  async function executerGarde(cle = 'gate-22') {
    const journal: string[] = [];
    const espion = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      journal.push(args.map(String).join(' '));
    });
    try {
      const code = await executer(cle);
      return { code, journal: journal.join('\n') };
    } finally {
      espion.mockRestore();
    }
  }

  const pid = () => join(racine, 'run', 'libpod', 'tmp', 'pause.pid');
  const identite = () => join(racine, 'run-aid-ci-pause', 'identite');
  const stat = (numero = '4242') => join(racine, 'proc', numero, 'stat');
  const status = (numero = '4242') => join(racine, 'proc', numero, 'status');
  // Un second processus sain sous /proc : seul l'enregistrement le distingue du bon.
  async function autreProcessusSain(numero: string) {
    await mkdir(join(racine, 'proc', numero, 'root', 'tmp'), { recursive: true });
    await writeFile(stat(numero), statPause(numero));
    await writeFile(status(numero), statusPause(numero));
  }
  const lecteurRefusant = (refuse: (chemin: string) => boolean) => async (chemin: string) => {
    if (refuse(resolve(chemin))) {
      throw Object.assign(new Error(`EACCES: ${chemin}`), { code: 'EACCES' });
    }
    return await readFile(chemin, 'utf8');
  };

  it.each([
    // L'enregistrement de l'unité.
    ['enregistrement absent', () => rm(identite())],
    [
      'enregistrement illisible par le lecteur injecté',
      async () => {
        config.lireFichier = lecteurRefusant((chemin) => chemin === identite());
      },
    ],
    ['enregistrement vide', () => writeFile(identite(), '')],
    ['enregistrement sans starttime', () => writeFile(identite(), '4242\n')],
    ['enregistrement à trois champs', () => writeFile(identite(), `4242 ${debutPause} 0\n`)],
    ['enregistrement non numérique', () => writeFile(identite(), 'self 987654\n')],
    [
      'enregistrement d’un autre propriétaire que celui attendu',
      async () => {
        config.uidProprietaireEnregistrement = uidLanceur + 1;
      },
    ],
    // pause.pid, comparé à l'enregistrement.
    ['pause.pid absent', () => rm(pid())],
    ['pause.pid vide', () => writeFile(pid(), '')],
    ['pause.pid non numérique', () => writeFile(pid(), 'self')],
    ['pause.pid hors de /proc', () => writeFile(pid(), '../4242')],
    [
      'pause.pid différent de l’enregistrement, vers un processus pourtant sain',
      async () => {
        await autreProcessusSain('4243');
        await writeFile(pid(), '4243');
      },
    ],
    [
      'pause.pid préfixe du pid enregistré',
      async () => {
        await autreProcessusSain('424');
        await writeFile(pid(), '424');
      },
    ],
    [
      'pause.pid à zéro de tête',
      async () => {
        await writeFile(pid(), '04242');
      },
    ],
    ['processus pause disparu', () => rm(join(racine, 'proc', '4242'), { recursive: true })],
    // La starttime (champ 22 de /proc/<pid>/stat).
    ['starttime différente', () => writeFile(stat(), statPause('4242', '987655'))],
    [
      'starttime enregistrée préfixe de la réelle',
      () => writeFile(stat(), statPause('4242', `${debutPause}0`)),
    ],
    ['stat absent', () => rm(stat())],
    ['stat tronqué avant le champ 22', () => writeFile(stat(), '4242 (catatonit) S 1 4242\n')],
    // L'uid réel (première valeur de la ligne Uid:).
    [
      'uid réel différent, uid effectif identique',
      () => writeFile(status(), statusPause('4242', String(uidLanceur + 1))),
    ],
    [
      'uid réel dont l’uid du lanceur n’est que le préfixe',
      () => writeFile(status(), statusPause('4242', `${uidLanceur}0`)),
    ],
    ['status sans ligne Uid', () => writeFile(status(), 'Name:\tcatatonit\nPid:\t4242\n')],
    ['status absent', () => rm(status())],
    // Le /tmp de l'espace de montage du processus pause.
    [
      '/proc/<pid>/root/tmp absent',
      () => rm(join(racine, 'proc', '4242', 'root', 'tmp'), { recursive: true }),
    ],
    [
      '/proc/<pid>/root/tmp qui n’est pas un dossier',
      async () => {
        await rm(join(racine, 'proc', '4242', 'root', 'tmp'), { recursive: true });
        await writeFile(join(racine, 'proc', '4242', 'root', 'tmp'), '');
      },
    ],
    [
      '/proc illisible par le lecteur injecté',
      async () => {
        const proc = join(racine, 'proc');
        config.lireFichier = lecteurRefusant((chemin) => chemin.startsWith(proc + '/'));
      },
    ],
    [
      'runtime non configuré',
      async () => {
        delete config.repertoireExecution;
      },
    ],
  ] as const)(
    'rend 86 avec la raison fixe, sans clone ni podman, si %s',
    async (_cas, preparer) => {
      await preparer();
      const identiteAvant = await readFile(identite(), 'utf8').catch(() => null);
      const { code, journal } = await executerGarde();
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal).toContain(raisonPause);
      const appels = await historique();
      expect(appels.filter(({ outil }) => outil === 'podman')).toEqual([]);
      // Choix du testeur : la garde passe avant tout appel externe, clone compris.
      expect(appels).toEqual([]);
      expect(await readdir(config.travail)).toEqual([]);
      // La garde ne recrée jamais le processus pause, et ne réécrit jamais l'enregistrement.
      expect(await readFile(identite(), 'utf8').catch(() => null)).toBe(identiteAvant);
      if (_cas === 'pause.pid absent') {
        expect(await readdir(join(racine, 'run', 'libpod', 'tmp'))).toEqual([]);
      }
    },
    delaiTest,
  );

  it.skipIf(uidLanceur === 0)(
    'rend 86 avec la raison fixe si /proc/<pid> est illisible',
    async () => {
      const dossier = join(racine, 'proc', '4242');
      await chmod(dossier, 0o000);
      try {
        const { code, journal } = await executerGarde();
        expect(code).toBe(CODE_PANNE_HOTE);
        expect(journal).toContain(raisonPause);
        expect(await historique()).toEqual([]);
      } finally {
        await chmod(dossier, 0o755);
      }
    },
    delaiTest,
  );

  it.skipIf(uidLanceur === 0)(
    'rend 86 avec la raison fixe si l’enregistrement est illisible sur le disque',
    async () => {
      await chmod(identite(), 0o000);
      const { code, journal } = await executerGarde();
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal).toContain(raisonPause);
      expect(await historique()).toEqual([]);
    },
    delaiTest,
  );

  it.skipIf(uidLanceur === 0)(
    'attend par défaut un enregistrement appartenant à root',
    async () => {
      delete config.uidProprietaireEnregistrement;
      const { code, journal } = await executerGarde();
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal).toContain(raisonPause);
      expect(await historique()).toEqual([]);
    },
    delaiTest,
  );

  it('lit par défaut l’enregistrement sous /run/aid-ci-pause/identite', async () => {
    const sources = await Promise.all(
      ['ci/lanceur.ts', 'ci/entree-lanceur.ts'].map((fichier) => readFile(fichier, 'utf8')),
    );
    expect(sources.join('\n')).toContain('/run/aid-ci-pause/identite');
  });

  it(
    'lance le job quand le processus pause est celui enregistré, et lit tout par le lecteur injecté',
    async () => {
      const lus: string[] = [];
      config.lireFichier = async (chemin: string) => {
        lus.push(resolve(chemin));
        return await readFile(chemin, 'utf8');
      };
      const { code, journal } = await executerGarde();
      expect(code).toBe(0);
      expect(journal).not.toContain(raisonPause);
      expect(lus).toContain(identite());
      expect(lus).toContain(pid());
      expect(lus).toContain(stat());
      expect(lus).toContain(status());
      // D77.4-ak : la garde ne lit plus de cgroup.
      expect(lus.filter((chemin) => /\/cgroup$/.test(chemin))).toEqual([]);
      const appels = await historique();
      expect(appels.some(({ outil, argv }) => outil === 'podman' && argv[0] === 'run')).toBe(true);
      await verifierNettoyage();
    },
    delaiTest,
  );

  // Review Codex, constat 3 : pause.pid, contrôlé par aid-ci, n'est lu que s'il est un fichier
  // ordinaire et pas un lien, 32 octets au plus, et vaut exactement un pid suivi au plus d'un LF.
  it.each([
    [
      'pause.pid lien vers un fichier au bon pid',
      async () => {
        await writeFile(join(racine, 'pid-ailleurs'), '4242\n');
        await rm(pid());
        await symlink(join(racine, 'pid-ailleurs'), pid());
      },
    ],
    [
      'pause.pid FIFO',
      async () => {
        await rm(pid());
        expect(spawnSync('mkfifo', [pid()], { env: { PATH: '/usr/bin:/bin' } }).status).toBe(0);
      },
    ],
    ['pause.pid suivi d’un NUL', () => writeFile(pid(), '4242\0')],
    ['pause.pid à deux sauts de ligne', () => writeFile(pid(), '4242\n\n')],
    ['pause.pid précédé d’une espace', () => writeFile(pid(), ' 4242')],
    ['pause.pid au-delà de 32 octets', () => writeFile(pid(), `4242\n${' '.repeat(40)}`)],
  ] as const)(
    'rend 86 avec la raison fixe, sans clone ni podman, si %s',
    async (_cas, preparer) => {
      await preparer();
      const { code, journal } = await executerGarde();
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal).toContain(raisonPause);
      expect(await historique()).toEqual([]);
    },
    delaiTest,
  );

  // Review Codex, constat 6 : la garde est refaite juste avant chaque appel à podman.
  it(
    'refait la garde avant chaque appel à podman, nettoyage compris',
    async () => {
      let gardes = 0;
      config.lireFichier = async (chemin: string) => {
        if (resolve(chemin) === identite()) gardes += 1;
        return await readFile(chemin, 'utf8');
      };
      const { code } = await executerGarde();
      expect(code).toBe(0);
      const podman = (await historique()).filter(({ outil }) => outil === 'podman');
      expect(podman.map(({ argv }) => argv[0])).toContain('rm');
      // La garde initiale, puis une par appel à podman.
      expect(gardes).toBe(podman.length + 1);
    },
    delaiTest,
  );

  it(
    'n’appelle pas podman si la pause disparaît pendant le clone',
    async () => {
      let gardes = 0;
      config.lireFichier = async (chemin: string) => {
        if (resolve(chemin) === identite() && ++gardes > 1) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return await readFile(chemin, 'utf8');
      };
      const { code, journal } = await executerGarde();
      expect(code).toBe(CODE_PANNE_HOTE);
      expect(journal).toContain(raisonPause);
      const appels = await historique();
      expect(appels.some(({ outil, argv }) => outil === 'git' && argv.includes('clone'))).toBe(
        true,
      );
      expect(appels.filter(({ outil }) => outil === 'podman')).toEqual([]);
      await verifierNettoyage();
    },
    delaiTest,
  );

  it(
    'ne nettoie pas par podman si la pause disparaît pendant le conteneur',
    async () => {
      config.lireFichier = async (chemin: string) => {
        if (resolve(chemin) === identite() && existsSync(join(racine, 'conteneur.json'))) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return await readFile(chemin, 'utf8');
      };
      const { journal } = await executerGarde();
      expect(journal).toContain(raisonPause);
      expect(journal).toContain('Suppression du conteneur en échec');
      const podman = (await historique()).filter(({ outil }) => outil === 'podman');
      expect(podman.map(({ argv }) => argv[0])).toContain('run');
      expect(podman.map(({ argv }) => argv[0])).not.toContain('rm');
      expect(await readdir(config.travail)).toEqual([]);
    },
    delaiTest,
  );
});
