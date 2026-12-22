import { observerGit } from './transport-git.js';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOBS } from '../../ci/jobs.js';
import { nomInstanceDepot, nomUniteDepot, UNITE_DEPOT_RE, UNITE_RE } from '../../ci/instance.js';
import { RAISON_PLACE_DISQUE } from '../../ci/superviseur.js';
import { validerResultatDepot, type ResultatDepot } from '../../ci/resultat-depot.js';

const invocationAvant = '1'.repeat(32);
const invocation = '2'.repeat(32);

const enCours = {
  ActiveState: 'active',
  SubState: 'running',
  InvocationID: invocation,
  Result: 'success',
  ExecMainCode: '0',
  ExecMainStatus: '0',
};
const succes = { ...enCours, SubState: 'exited', ExecMainCode: '1' };
const echecJob = {
  ...succes,
  ActiveState: 'failed',
  SubState: 'failed',
  Result: 'exit-code',
  ExecMainStatus: '1',
};
const panneHote = { ...echecJob, ExecMainStatus: '86' };
const jourMs = 24 * 60 * 60 * 1000;

interface DepotEntree {
  id: string;
  url: string;
  prefixe?: string;
}

interface Config {
  depot: string;
  chemin: string;
  resultats: string;
  travail: string;
  travailDeclarations?: string;
  remise?: string;
  depots?: DepotEntree[];
  maxBranchesParDepot?: number;
  seuilDisque: number;
  placeLibre: (dossier: string) => number | Promise<number>;
  intervalleMs: number;
  delaiReessaiDisqueMs?: number;
  sondageMs: number;
  margeDelaiMs: number;
  maintenant?: () => number;
}

interface TeteDepot {
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  jobs: readonly { nom: string; delaiMinutes: number }[];
}

interface Appel {
  outil: 'systemctl' | 'journalctl';
  argv: string[];
  instant: number;
  verbe?: 'stop' | 'start' | 'show';
  unite?: string;
  proprietes?: Record<string, string>;
  actives?: string[];
}

interface Bilan {
  schema: string;
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  jobs: string[];
  conclusion: string;
}

let api: {
  superviser: (config: Config, signal: AbortSignal) => Promise<void>;
  jugerTeteDepot: (
    tete: TeteDepot,
    config: Config,
    signal?: AbortSignal,
  ) => Promise<ResultatDepot[]>;
};

// Ce module sera complété par le développement qui suit l’acceptation ; l’import est fait sur un
// chemin non littéral pour que l’absence de `jugerTeteDepot` ne casse pas la vérification de type.
beforeAll(async () => {
  const moduleSuperviseur = '../../ci/superviseur.ts';
  api = await import(moduleSuperviseur);
}, 20_000);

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

function git(chemin: string, env: NodeJS.ProcessEnv): (args: string[]) => string {
  return (args) =>
    execFileSync('git', args, { cwd: chemin, env, encoding: 'utf8', timeout: 5000 }).trim();
}

async function ecrireDeclaration(chemin: string, declaration: unknown): Promise<void> {
  await mkdir(join(chemin, '.aid'), { recursive: true });
  const contenu = typeof declaration === 'string' ? declaration : JSON.stringify(declaration);
  await writeFile(join(chemin, '.aid', 'ci.json'), contenu);
}

interface DepotFixture {
  chemin: string;
  env: NodeJS.ProcessEnv;
  shaMain: string;
}

/** Un vrai dépôt git local, dont `main` porte (ou non) une déclaration `.aid/ci.json`. */
async function creerDepot(
  racine: string,
  nom: string,
  declarationMain: unknown,
): Promise<DepotFixture> {
  const chemin = join(racine, nom);
  const home = join(racine, `home-${nom}`);
  await mkdir(chemin, { recursive: true });
  await mkdir(home, { recursive: true });
  const env = envGitHermetique(home);
  const g = git(chemin, env);
  g(['init', '--quiet', '-b', 'main']);
  await writeFile(join(chemin, 'README.txt'), 'dépôt de test');
  if (declarationMain !== undefined) await ecrireDeclaration(chemin, declarationMain);
  g(['add', '.']);
  g(['commit', '--quiet', '-m', 'déclaration initiale sur main']);
  const shaMain = g(['rev-parse', 'HEAD']);
  return { chemin, env, shaMain };
}

async function creerBranche(
  depot: DepotFixture,
  nom: string,
  ecrireSurBranche?: (chemin: string) => Promise<void>,
): Promise<string> {
  const g = git(depot.chemin, depot.env);
  g(['checkout', '--quiet', '-b', nom, 'main']);
  await writeFile(join(depot.chemin, `temoin-${nom.replace(/\W+/g, '-')}.txt`), 'contenu');
  if (ecrireSurBranche) await ecrireSurBranche(depot.chemin);
  g(['add', '.']);
  g(['commit', '--quiet', '-m', `travail sur ${nom}`]);
  const sha = g(['rev-parse', 'HEAD']);
  g(['checkout', '--quiet', 'main']);
  return sha;
}

async function pousserNouveauCommit(depot: DepotFixture, branche: string): Promise<string> {
  const g = git(depot.chemin, depot.env);
  g(['checkout', '--quiet', branche]);
  await writeFile(join(depot.chemin, `nouveau-push-${Date.now()}.txt`), 'nouveau push');
  g(['add', '.']);
  g(['commit', '--quiet', '-m', 'nouveau push']);
  const sha = g(['rev-parse', 'HEAD']);
  g(['checkout', '--quiet', 'main']);
  return sha;
}

/** Ramène une branche existante sur un SHA déjà poussé, sans nouveau commit. */
function deplacerBranche(depot: DepotFixture, branche: string, sha: string): void {
  git(depot.chemin, depot.env)(['update-ref', `refs/heads/${branche}`, sha]);
}

/** Supprime une branche : sa voie disparaît de la file commune au tour suivant. */
function supprimerBranche(depot: DepotFixture, branche: string): void {
  git(depot.chemin, depot.env)(['update-ref', '-d', `refs/heads/${branche}`]);
}

async function avancerMainSansChangerDeclaration(depot: DepotFixture): Promise<string> {
  const g = git(depot.chemin, depot.env);
  g(['checkout', '--quiet', 'main']);
  await writeFile(join(depot.chemin, `notes-${Date.now()}.txt`), 'rien à voir avec la déclaration');
  g(['add', '.']);
  g(['commit', '--quiet', '-m', 'avance sans changer la déclaration']);
  return g(['rev-parse', 'HEAD']);
}

async function changerDeclarationSurMain(
  depot: DepotFixture,
  declaration: unknown,
): Promise<string> {
  const g = git(depot.chemin, depot.env);
  g(['checkout', '--quiet', 'main']);
  await ecrireDeclaration(depot.chemin, declaration);
  g(['add', '.']);
  g(['commit', '--quiet', '-m', 'change la déclaration sur main']);
  return g(['rev-parse', 'HEAD']);
}

async function empreinteDeclaration(depot: DepotFixture, revision = 'main'): Promise<string> {
  const g = git(depot.chemin, depot.env);
  const ligne = g(['ls-tree', revision, '--', '.aid/ci.json']);
  const correspondance = /^100644 blob ([0-9a-f]{40})\t/.exec(ligne);
  if (!correspondance) throw new Error('déclaration absente à cette révision');
  return correspondance[1]!;
}

async function creerDepotAidboardVide(racine: string): Promise<string> {
  const chemin = join(racine, 'aidboard-vide');
  await mkdir(chemin, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare'], { cwd: chemin, timeout: 5000 });
  return chemin;
}

async function creerDepotAidboardAvecPR(racine: string): Promise<string> {
  const chemin = join(racine, 'aidboard-pr');
  const home = join(racine, 'home-aidboard-pr');
  await mkdir(chemin, { recursive: true });
  await mkdir(home, { recursive: true });
  const env = envGitHermetique(home);
  const g = git(chemin, env);
  g(['init', '--quiet', '-b', 'une-branche']);
  await writeFile(join(chemin, 'f.txt'), 'contenu');
  g(['add', '.']);
  g(['commit', '--quiet', '-m', 'commit de PR']);
  const sha = g(['rev-parse', 'HEAD']);
  g(['update-ref', 'refs/pull/7/head', sha]);
  return chemin;
}

function scriptFauxSystemd(): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');
const outil = basename(process.argv[1]);
const dossier = dirname(process.argv[1]);
const argv = process.argv.slice(2);
const appel = { outil, argv, instant: Date.now() };
function finir(code, sortie = '') {
  fs.appendFileSync(join(dossier, 'appels.jsonl'), JSON.stringify(appel) + '\\n');
  process.stdout.write(sortie);
  process.exitCode = code;
}
const scenario = JSON.parse(fs.readFileSync(join(dossier, 'scenario.json'), 'utf8') || '{}');
if (outil === 'journalctl') {
  finir(scenario.journalEnEchec ? 1 : 0, scenario.journal ?? '');
} else {
  const verbe = argv.find((arg) => ['start', 'stop', 'show'].includes(arg));
  const unite = argv.find((arg) => ${UNITE_RE}.test(arg) || ${UNITE_DEPOT_RE}.test(arg));
  Object.assign(appel, { verbe, unite });
  if (!verbe || !unite) {
    finir(2);
  } else {
    const fichier = join(dossier, 'unites.json');
    const unites = JSON.parse(fs.readFileSync(fichier, 'utf8') || '{}');
    const etapes = scenario.unites?.[unite] ?? scenario.etapes ?? ${JSON.stringify([enCours, succes])};
    const ancienne = {
      ActiveState: 'inactive', SubState: 'dead', InvocationID: '${invocationAvant}',
      Result: 'success', ExecMainCode: '1', ExecMainStatus: '0',
    };
    const execution = unites[unite];
    if (verbe === 'stop') {
      delete unites[unite];
      fs.writeFileSync(fichier, JSON.stringify(unites));
      finir(0);
    } else if (verbe === 'start') {
      appel.actives = Object.entries(unites)
        .filter(([, e]) => !e.terminee)
        .map(([nom]) => nom);
      unites[unite] = { index: 0, terminee: false };
      fs.writeFileSync(fichier, JSON.stringify(unites));
      finir(0);
    } else {
      const proprietes = argv.flatMap((arg, i) => {
        if (arg === '-p' || arg === '--property') return (argv[i + 1] ?? '').split(',');
        if (arg.startsWith('--property=')) return arg.slice(11).split(',');
        return [];
      });
      const litEtat =
        proprietes.length === 0 ||
        proprietes.some((nom) => ['ActiveState', 'SubState'].includes(nom));
      const etat = execution ? { ...etapes[execution.index] } : ancienne;
      // La progression d'une unité peut être retenue tant qu'un fichier n'existe pas : le test
      // synchronise ainsi son décor avec le jugement en cours, sans dépendre de la charge.
      const porte = (scenario.attendFichier ?? {})[unite];
      const bloque = Boolean(porte) && !fs.existsSync(porte);
      if (execution && litEtat && !execution.terminee && !bloque) {
        execution.terminee =
          ['failed', 'inactive'].includes(etat.ActiveState) ||
          (etat.ActiveState === 'active' && etat.SubState === 'exited');
        if (!execution.terminee && execution.index + 1 < etapes.length) execution.index++;
        fs.writeFileSync(fichier, JSON.stringify(unites));
      }
      appel.proprietes = Object.fromEntries(
        (proprietes.length ? proprietes : Object.keys(etat)).map((nom) => [nom, etat[nom] ?? '']),
      );
      const sortie = Object.entries(appel.proprietes)
        .map(([nom, valeur]) => nom + '=' + valeur + '\\n')
        .join('');
      finir(0, sortie);
    }
  }
}
`;
}

async function outilsSysteme(racine: string): Promise<string> {
  const outils = join(racine, 'outils');
  await mkdir(outils, { recursive: true });
  const gitReel = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
    timeout: 2000,
  }).trim();
  await symlink(gitReel, join(outils, 'git'));
  const script = scriptFauxSystemd();
  await Promise.all([
    writeFile(join(outils, 'systemctl'), script, { mode: 0o700 }),
    writeFile(join(outils, 'journalctl'), script, { mode: 0o700 }),
    writeFile(join(outils, 'appels.jsonl'), ''),
    writeFile(join(outils, 'unites.json'), '{}'),
    writeFile(join(outils, 'scenario.json'), '{}'),
  ]);
  return outils;
}

async function scenariser(outils: string, valeur: Record<string, unknown>): Promise<void> {
  const temporaire = join(outils, 'scenario.suivant');
  await writeFile(temporaire, JSON.stringify(valeur));
  await rename(temporaire, join(outils, 'scenario.json'));
}

async function appels(outils: string): Promise<Appel[]> {
  const texte = await readFile(join(outils, 'appels.jsonl'), 'utf8');
  return texte
    .split('\n')
    .filter(Boolean)
    .map((ligne) => JSON.parse(ligne) as Appel);
}

function demarrages(liste: readonly Appel[]): Appel[] {
  return liste.filter(({ verbe }) => verbe === 'start');
}

function verifierSequentiel(liste: readonly Appel[]): void {
  for (const appel of demarrages(liste)) expect(appel.actives ?? []).toEqual([]);
}

function dossierEmpreinte(config: Config, id: string, tete: string, empreinte: string): string {
  return join(config.resultats, 'depots', id, tete, empreinte);
}

function cheminBilan(config: Config, id: string, tete: string, empreinte: string): string {
  return join(dossierEmpreinte(config, id, tete, empreinte), 'bilan.json');
}

function cheminResultatJob(
  config: Config,
  id: string,
  tete: string,
  empreinte: string,
  job: string,
): string {
  return join(dossierEmpreinte(config, id, tete, empreinte), `${job}.json`);
}

async function lireJSON<T>(chemin: string): Promise<T> {
  return JSON.parse(await readFile(chemin, 'utf8')) as T;
}

async function existe(chemin: string): Promise<boolean> {
  return stat(chemin)
    .then(() => true)
    .catch(() => false);
}

async function verifierMode600(chemin: string): Promise<void> {
  expect((await stat(chemin)).mode & 0o777).toBe(0o600);
}

async function lireResultatJobValide(
  config: Config,
  id: string,
  tete: string,
  empreinte: string,
  job: string,
): Promise<ResultatDepot> {
  const chemin = cheminResultatJob(config, id, tete, empreinte, job);
  await verifierMode600(chemin);
  const resultat = validerResultatDepot(await lireJSON(chemin));
  expect(resultat).not.toBeNull();
  return resultat!;
}

describe('superviseur multi-dépôts (77.4.3b)', () => {
  let racine: string;
  let outils: string;
  let aidboardVide: string;
  let config: Config;

  beforeEach(async () => {
    racine = await mkdtemp(join(tmpdir(), 'aid-ci-superviseur-depots-'));
    outils = await outilsSysteme(racine);
    aidboardVide = await creerDepotAidboardVide(racine);
    await Promise.all([
      mkdir(join(racine, 'resultats')),
      mkdir(join(racine, 'travail')),
      mkdir(join(racine, 'travail-declarations')),
    ]);
    config = {
      depot: aidboardVide,
      chemin: outils,
      resultats: join(racine, 'resultats'),
      travail: join(racine, 'travail'),
      travailDeclarations: join(racine, 'travail-declarations'),
      seuilDisque: 15e9,
      placeLibre: () => 15e9,
      intervalleMs: 120,
      sondageMs: 20,
      margeDelaiMs: 1000,
    };
  }, 20_000);

  afterEach(async () => {
    if (racine) await rm(racine, { recursive: true, force: true });
  }, 20_000);

  it.each([true, false])(
    'limite la clé du statut à la voie concernée (prive=%s)',
    async (prive) => {
      const id = 'exemple';
      const depot = await creerDepot(racine, id, {
        schema: 'aid-ci-declaration/1',
        jobs: [{ nom: 'essai', image: 'node22', etapes: ['echo ok'], delaiMinutes: 1 }],
      });
      const sha = await creerBranche(depot, 'aid/w');
      const dossier = dossierEmpreinte(config, id, sha, await empreinteDeclaration(depot));
      const verifier = await observerGit(outils, depot.chemin);
      const url = prive ? 'ssh://git@github.com/exemple/confidentiel.git' : depot.chemin;
      const controleur = new AbortController();
      const depots = [{ id, url, prive, prefixe: 'aid/' }];
      const remise = join(racine, 'remise');
      await mkdir(remise);
      const boucle = api.superviser({ ...config, depots, remise }, controleur.signal);
      try {
        await attendreCondition(
          async () => expect(await existe(join(dossier, '_revue.json'))).toBe(true),
          10000,
        );
      } finally {
        controleur.abort();
        await boucle;
      }
      expect(await readdir(remise)).toEqual([]);
      const cle = '/var/lib/aid-ci-statut/lecture/exemple';
      if (prive) {
        await verifier(cle, true, ['bundle']);
        expect(await lireJSON(join(dossier, 'essai.json'))).toMatchObject({
          conclusion: 'success',
          journal: '',
        });
      }
      await verifier(cle, prive, ['ls-remote', '--depth=1', '--filter=blob:none']);
      for (const fichier of ['essai.json', 'bilan.json', '_revue.json']) {
        const contenu = await readFile(join(dossier, fichier), 'utf8');
        expect(contenu).not.toContain(cle);
        expect(contenu).not.toContain('exemple/confidentiel');
      }
    },
    15000,
  );

  it.each([
    'Identity file not accessible',
    'Permission denied (publickey)',
    'Host key verification failed',
  ])(
    'ferme chaque accès privé sans publier le diagnostic Git (%s)',
    async (cause) => {
      const id = 'exemple';
      const nom = 'exemple/confidentiel';
      const depot = await creerDepot(racine, id, {
        schema: 'aid-ci-declaration/1',
        jobs: [{ nom: 'essai', image: 'node22', etapes: ['echo ok'], delaiMinutes: 1 }],
      });
      const tete = await creerBranche(depot, 'aid/' + nom);
      const empreinte = await empreinteDeclaration(depot);
      const remise = join(racine, 'remise');
      await mkdir(remise);
      await observerGit(outils, depot.chemin);
      await writeFile(join(outils, 'refus'), cause + '\n');
      const depots = [
        { id, url: 'ssh://git@github.com/' + nom + '.git', prive: true, prefixe: 'aid/' },
      ];
      const contexte = { ...config, depots, remise };
      const journal = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const controleur = new AbortController();
      const boucle = api.superviser(contexte, controleur.signal);
      try {
        await attendreCondition(
          async () => expect(journal).toHaveBeenCalledWith('Découverte du dépôt privé en échec'),
          5000,
        );
        await writeFile(join(outils, 'decouverte-ok'), '');
        await attendreCondition(
          async () =>
            expect(journal).toHaveBeenCalledWith('Lecture de la déclaration privée en échec'),
          5000,
        );
        controleur.abort();
        await boucle;
        const resultats = await api.jugerTeteDepot(
          {
            depot: id,
            tete,
            main: depot.shaMain,
            empreinte,
            jobs: [{ nom: 'essai', delaiMinutes: 1 }],
          },
          contexte,
        );
        expect(resultats[0]).toMatchObject({
          conclusion: 'action_required',
          raison: 'Échec pendant préparation du bundle privé',
          invocation: null,
          journal: '',
        });
        expect((await appels(outils)).some(({ verbe }) => verbe === 'start')).toBe(false);
        expect(await readdir(remise)).toEqual([]);
        const dossier = dossierEmpreinte(config, id, tete, empreinte);
        const revue = await lireJSON(join(dossier, '_revue.json'));
        expect(revue).toMatchObject({ illisible: true });
        const sorties = JSON.stringify([
          resultats,
          revue,
          journal.mock.calls,
          await lireJSON(join(dossier, 'bilan.json')),
        ]);
        expect(sorties).not.toContain(nom);
        expect(sorties).not.toContain(cause);
      } finally {
        controleur.abort();
        await boucle;
        journal.mockRestore();
      }
    },
    20000,
  );

  // Cas 1 : une branche d’un dépôt inscrit est jugée, un job déclaré à la fois, dans l’ordre.
  it('juge une branche d’un dépôt inscrit, un job par job déclaré, dans l’ordre, au bon chemin et mode', async () => {
    const id = 'depot-ordre';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [
        { nom: 'premier', image: 'node22', etapes: ['echo un'], delaiMinutes: 1 },
        { nom: 'second', image: 'node22', etapes: ['echo deux'], delaiMinutes: 1 },
      ],
    });
    const sha = await creerBranche(depot, 'aid/w');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    const premier = await lireResultatJobValide(config, id, sha, empreinte, 'premier');
    const second = await lireResultatJobValide(config, id, sha, empreinte, 'second');
    expect(premier).toMatchObject({
      schema: 'aid-ci-resultat-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      job: 'premier',
      conclusion: 'success',
    });
    expect(second).toMatchObject({ job: 'second', conclusion: 'success' });

    const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
    await verifierMode600(cheminBilan(config, id, sha, empreinte));
    expect(bilan).toEqual({
      schema: 'aid-ci-bilan-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      jobs: ['premier', 'second'],
      conclusion: 'success',
    });

    const unitePremier = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'premier' }),
    );
    const uniteSecond = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'second' }),
    );
    expect(unitePremier).toMatch(UNITE_DEPOT_RE);
    const ordre = demarrages(await appels(outils)).map(({ unite }) => unite);
    expect(ordre).toEqual([unitePremier, uniteSecond]);
    verifierSequentiel(await appels(outils));
  }, 15_000);

  // Cas 2 : la conclusion du bilan dépend des conclusions des jobs.
  it.each([
    ['tous succès', succes, succes, 'success'],
    ['un échec', echecJob, succes, 'failure'],
    ['une panne hôte sans échec', panneHote, succes, 'action_required'],
  ] as const)(
    'conclut le bilan en %s',
    async (_cas, etatJ1, etatJ2, conclusionAttendue) => {
      const id = 'depot-bilan';
      const tete = 'a'.repeat(40);
      const main = 'b'.repeat(40);
      const empreinte = 'c'.repeat(40);
      const uniteJ1 = nomUniteDepot(nomInstanceDepot({ depot: id, tete, main, job: 'j1' }));
      const uniteJ2 = nomUniteDepot(nomInstanceDepot({ depot: id, tete, main, job: 'j2' }));
      await scenariser(outils, {
        unites: { [uniteJ1]: [enCours, etatJ1], [uniteJ2]: [enCours, etatJ2] },
      });
      const teteDepot: TeteDepot = {
        depot: id,
        tete,
        main,
        empreinte,
        jobs: [
          { nom: 'j1', delaiMinutes: 1 },
          { nom: 'j2', delaiMinutes: 1 },
        ],
      };
      const resultats = await api.jugerTeteDepot(teteDepot, config);
      expect(resultats.map(({ job }) => job)).toEqual(['j1', 'j2']);
      const bilan = await lireJSON<Bilan>(cheminBilan(config, id, tete, empreinte));
      expect(bilan.conclusion).toBe(conclusionAttendue);
      expect(bilan.jobs).toEqual(['j1', 'j2']);
    },
    15_000,
  );

  // Cas 3 : la déclaration est toujours lue sur main, jamais sur la branche jugée.
  it('lit la déclaration sur main et ignore une déclaration différente sur la branche jugée', async () => {
    const id = 'depot-lecture-main';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'depuis-main', image: 'node22', etapes: ['echo main'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/y', async (chemin) => {
      await ecrireDeclaration(chemin, {
        schema: 'aid-ci-declaration/1',
        jobs: [
          { nom: 'depuis-branche', image: 'node22', etapes: ['echo branche'], delaiMinutes: 1 },
        ],
      });
    });
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
    expect(bilan.jobs).toEqual(['depuis-main']);
    expect(await existe(cheminResultatJob(config, id, sha, empreinte, 'depuis-branche'))).toBe(
      false,
    );
  }, 15_000);

  // Cas 4 : une tête est rejugée seulement quand l’empreinte de la déclaration change.
  it('rejuge la même tête seulement quand la déclaration de main change (nouvelle empreinte)', async () => {
    const id = 'depot-empreinte';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo un'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/z');
    const empreinteA = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinteA))).toBe(true),
        8000,
      );
      const bilanInitial = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinteA));
      expect(bilanInitial.main).toBe(depot.shaMain);

      await avancerMainSansChangerDeclaration(depot);
      await attendre(config.intervalleMs * 3);
      expect(await readdir(join(config.resultats, 'depots', id, sha))).toEqual([empreinteA]);
      expect(await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinteA))).toEqual(bilanInitial);

      const mainB = await changerDeclarationSurMain(depot, {
        schema: 'aid-ci-declaration/1',
        jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo un', 'echo deux'], delaiMinutes: 1 }],
      });
      const empreinteB = await empreinteDeclaration(depot);
      expect(empreinteB).not.toBe(empreinteA);
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinteB))).toBe(true),
        8000,
      );
      const bilanB = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinteB));
      expect(bilanB.main).toBe(mainB);
      expect(await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinteA))).toEqual(bilanInitial);
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 18_000);

  // Cas 5 : un nouveau push sur la branche en jugement annule l’unité en cours et juge la nouvelle tête.
  it('arrête l’unité en cours et juge la nouvelle tête quand la branche reçoit un nouveau push', async () => {
    const id = 'depot-annulation';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'longue', image: 'node22', etapes: ['echo longue'], delaiMinutes: 1 }],
    });
    const sha1 = await creerBranche(depot, 'aid/push');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const unite1 = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha1, main: depot.shaMain, job: 'longue' }),
    );
    await scenariser(outils, { unites: { [unite1]: [enCours] } });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        const demarrage = (await appels(outils)).find(
          ({ unite, verbe }) => unite === unite1 && verbe === 'start',
        );
        expect(demarrage).toBeDefined();
      }, 8000);
      await attendreCondition(async () => {
        const lectures = (await appels(outils)).filter(
          ({ unite, proprietes }) => unite === unite1 && proprietes?.SubState === 'running',
        );
        expect(lectures.length).toBeGreaterThanOrEqual(1);
      }, 8000);

      const sha2 = await pousserNouveauCommit(depot, 'aid/push');
      const unite2 = nomUniteDepot(
        nomInstanceDepot({ depot: id, tete: sha2, main: depot.shaMain, job: 'longue' }),
      );
      await scenariser(outils, {
        unites: { [unite1]: [enCours], [unite2]: [enCours, succes] },
      });

      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha2, empreinte))).toBe(true),
        8000,
      );
      const traces1 = (await appels(outils)).filter(({ unite }) => unite === unite1);
      const indexDemarrage = traces1.findIndex(({ verbe }) => verbe === 'start');
      expect(traces1.slice(indexDemarrage + 1).some(({ verbe }) => verbe === 'stop')).toBe(true);
      expect(await existe(cheminBilan(config, id, sha1, empreinte))).toBe(false);
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 18_000);

  // Cas 6 : seules les branches au préfixe comptent, plafonnées à maxBranchesParDepot.
  it('ne juge que les branches au préfixe, plafonnées aux premières par nom', async () => {
    const id = 'depot-plafond';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'build', image: 'node22', etapes: ['echo build'], delaiMinutes: 1 }],
    });
    const shaAlpha = await creerBranche(depot, 'aid/alpha');
    const shaBeta = await creerBranche(depot, 'aid/beta');
    const shaGamma = await creerBranche(depot, 'aid/gamma');
    await creerBranche(depot, 'sujet/hors-prefixe');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 2;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(await existe(cheminBilan(config, id, shaAlpha, empreinte))).toBe(true);
        expect(await existe(cheminBilan(config, id, shaBeta, empreinte))).toBe(true);
      }, 8000);
      await attendre(config.intervalleMs * 3);
      expect(await existe(join(config.resultats, 'depots', id, shaGamma))).toBe(false);
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 15_000);

  // Cas 7 : une déclaration absente ou invalide sur main ne bloque pas les autres dépôts, et
  // l’avertissement ne recopie jamais le contenu du fichier.
  it('saute un dépôt dont la déclaration est absente ou invalide sans bloquer les autres, sans fuite', async () => {
    const marqueur = 'MARQUEUR-SECRET-9F3A-NE-DOIT-JAMAIS-APPARAITRE';
    const depotSansDeclaration = await creerDepot(racine, 'depot-sans-decl', undefined);
    await creerBranche(depotSansDeclaration, 'aid/sans-decl');
    const depotInvalide = await creerDepot(
      racine,
      'depot-invalide',
      `{ ceci n'est pas du json ${marqueur}`,
    );
    await creerBranche(depotInvalide, 'aid/invalide');
    const depotSain = await creerDepot(racine, 'depot-sain', {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'sain-job', image: 'node22', etapes: ['echo sain'], delaiMinutes: 1 }],
    });
    const shaSain = await creerBranche(depotSain, 'aid/sain');
    const empreinteSain = await empreinteDeclaration(depotSain);

    config.depots = [
      { id: 'depot-sans-decl', url: depotSansDeclaration.chemin, prefixe: 'aid/' },
      { id: 'depot-invalide', url: depotInvalide.chemin, prefixe: 'aid/' },
      { id: 'depot-sain', url: depotSain.chemin, prefixe: 'aid/' },
    ];
    config.maxBranchesParDepot = 5;

    const avertissements: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      avertissements.push(args.map((arg) => String(arg)).join(' '));
    };

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () =>
          expect(await existe(cheminBilan(config, 'depot-sain', shaSain, empreinteSain))).toBe(
            true,
          ),
        8000,
      );
      expect(await existe(join(config.resultats, 'depots', 'depot-sans-decl'))).toBe(false);
      expect(await existe(join(config.resultats, 'depots', 'depot-invalide'))).toBe(false);
      expect(avertissements.length).toBeGreaterThan(0);
      expect(avertissements.some((ligne) => ligne.includes(marqueur))).toBe(false);
    } finally {
      console.warn = original;
      controleur.abort();
      await boucle;
    }
  }, 18_000);

  // Cas 8 : la reprise ne rejuge pas une tête dont le bilan.json est valide.
  it('ne rejuge pas au démarrage une tête de dépôt dont le bilan.json est déjà valide', async () => {
    const id = 'depot-reprise';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'reprise-job', image: 'node22', etapes: ['echo reprise'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/reprise');
    const empreinte = await empreinteDeclaration(depot);
    const dossier = dossierEmpreinte(config, id, sha, empreinte);
    await mkdir(dossier, { recursive: true, mode: 0o700 });
    const resultatStocke: ResultatDepot = {
      schema: 'aid-ci-resultat-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      job: 'reprise-job',
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: new Date().toISOString(),
      fin: new Date().toISOString(),
      invocation: invocationAvant,
      journal: 'résultat déjà écrit',
    };
    await writeFile(join(dossier, 'reprise-job.json'), JSON.stringify(resultatStocke), {
      mode: 0o600,
    });
    const bilanStocke: Bilan = {
      schema: 'aid-ci-bilan-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      jobs: ['reprise-job'],
      conclusion: 'success',
    };
    await writeFile(join(dossier, 'bilan.json'), JSON.stringify(bilanStocke), { mode: 0o600 });

    const autreDepot = await creerDepot(racine, 'depot-reprise-autre', {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'autre-job', image: 'node22', etapes: ['echo autre'], delaiMinutes: 1 }],
    });
    const shaAutre = await creerBranche(autreDepot, 'aid/autre');
    const empreinteAutre = await empreinteDeclaration(autreDepot);

    config.depots = [
      { id, url: depot.chemin, prefixe: 'aid/' },
      { id: 'depot-reprise-autre', url: autreDepot.chemin, prefixe: 'aid/' },
    ];
    config.maxBranchesParDepot = 5;

    const uniteReprise = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'reprise-job' }),
    );
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () =>
          expect(
            await existe(cheminBilan(config, 'depot-reprise-autre', shaAutre, empreinteAutre)),
          ).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }
    expect((await appels(outils)).some(({ unite }) => unite === uniteReprise)).toBe(false);
    expect(await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte))).toEqual(bilanStocke);
  }, 15_000);

  // Cas 9 : la file est commune entre un dépôt inscrit et aidboard, un seul job à la fois.
  it('partage une seule file entre un dépôt inscrit et aidboard, un job à la fois', async () => {
    const id = 'depot-cohabitation';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'cohab-job', image: 'node22', etapes: ['echo cohab'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/cohab');
    const empreinte = await empreinteDeclaration(depot);
    config.depot = await creerDepotAidboardAvecPR(racine);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true);
        const dossiersResultats = await readdir(config.resultats);
        expect(dossiersResultats.some((nom) => nom.length === 40)).toBe(true);
      }, 15000);
      const dossiersResultats = await readdir(config.resultats);
      const dossierPr = dossiersResultats.find((nom) => nom.length === 40);
      expect(dossierPr).toBeDefined();
      await attendreCondition(async () => {
        expect(await readdir(join(config.resultats, dossierPr!))).toHaveLength(JOBS.length);
      }, 15000);
    } finally {
      controleur.abort();
      await boucle;
    }
    verifierSequentiel(await appels(outils));
  }, 20_000);

  // Cas 10 : une place disque insuffisante reporte la tête sans écrire de bilan, puis la juge au
  // retour de la place.
  it('reporte une tête de dépôt pour place disque insuffisante, sans bilan, puis la juge', async () => {
    const id = 'depot-disque';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo x'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/disque');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.delaiReessaiDisqueMs = 300;
    let place = config.seuilDisque - 1;
    config.placeLibre = () => place;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        const resultat = await lireJSON<ResultatDepot>(
          cheminResultatJob(config, id, sha, empreinte, 'seul'),
        );
        expect(resultat).toMatchObject({
          conclusion: 'action_required',
          raison: RAISON_PLACE_DISQUE,
        });
      }, 8000);
      expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(false);

      place = config.seuilDisque;
      await attendreCondition(async () => {
        expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true);
      }, 8000);
      const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
      expect(bilan.conclusion).toBe('success');
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 18_000);

  // Cas 11 : `jugerTeteDepot` est exporté, juge et écrit le bilan, et ne rejuge pas un résultat
  // définitif déjà stocké.
  it('jugerTeteDepot juge, écrit le bilan et ne rejuge pas un résultat définitif déjà stocké', async () => {
    const id = 'depot-direct';
    const tete = 'd'.repeat(40);
    const main = 'e'.repeat(40);
    const empreinte = 'f'.repeat(40);
    const job = 'seul';
    const unite = nomUniteDepot(nomInstanceDepot({ depot: id, tete, main, job }));
    await scenariser(outils, { unites: { [unite]: [enCours, succes] } });

    const teteDepot: TeteDepot = {
      depot: id,
      tete,
      main,
      empreinte,
      jobs: [{ nom: job, delaiMinutes: 1 }],
    };
    const premiers = await api.jugerTeteDepot(teteDepot, config);
    expect(premiers).toHaveLength(1);
    expect(premiers[0]).toMatchObject({
      depot: id,
      tete,
      main,
      empreinte,
      job,
      conclusion: 'success',
    });
    await verifierMode600(cheminResultatJob(config, id, tete, empreinte, job));
    await verifierMode600(cheminBilan(config, id, tete, empreinte));

    const avant = demarrages(await appels(outils)).length;
    const seconds = await api.jugerTeteDepot(teteDepot, config);
    expect(seconds).toEqual(premiers);
    const apres = demarrages(await appels(outils)).length;
    expect(apres).toBe(avant);
  }, 10_000);

  // Cas 12 (review 1) : une panne de découverte d’un dépôt n’annule pas le jugement en cours ;
  // la voie garde ses derniers candidats connus et le jugement va à son terme.
  it('garde les candidats d’un dépôt dont le ls-remote tombe en panne pendant le jugement', async () => {
    const id = 'depot-panne-git';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'longue', image: 'node22', etapes: ['echo longue'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/panne');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.sondageMs = 200;

    const unite = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'longue' }),
    );
    await scenariser(outils, {
      unites: { [unite]: [...Array<unknown>(10).fill(enCours), succes] },
    });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite: u }) => u === unite)).toBe(true);
      }, 8000);
      // L’URL inscrite devient injoignable : la découverte de ce dépôt tombe en panne.
      await rename(depot.chemin, `${depot.chemin}-deplace`);
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
    expect(bilan.conclusion).toBe('success');
    const resultat = await lireResultatJobValide(config, id, sha, empreinte, 'longue');
    expect(resultat.conclusion).toBe('success');
    expect(demarrages(await appels(outils)).filter(({ unite: u }) => u === unite)).toHaveLength(1);
  }, 20_000);

  // Cas 13 (review 1) : une panne de découverte d’aidboard ne lui fait pas perdre ses fils, et ne
  // retire pas non plus les candidats d’un dépôt inscrit.
  it('garde les candidats d’aidboard dont le ls-remote tombe en panne pendant un jugement', async () => {
    // L’identifiant trie avant « aidboard# » : la branche du dépôt est jugée la première.
    const id = 'aaa-depot';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'longue', image: 'node22', etapes: ['echo longue'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/premier');
    const empreinte = await empreinteDeclaration(depot);
    const aidboard = await creerDepotAidboardAvecPR(racine);
    config.depot = aidboard;
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.sondageMs = 200;

    const unite = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'longue' }),
    );
    await scenariser(outils, {
      unites: { [unite]: [...Array<unknown>(10).fill(enCours), succes] },
    });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite: u }) => u === unite)).toBe(true);
      }, 8000);
      await rename(aidboard, `${aidboard}-deplace`);
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
      // La tête de PR d’aidboard reste dans la file malgré la panne : elle est jugée ensuite.
      await attendreCondition(async () => {
        const dossierPr = (await readdir(config.resultats)).find((nom) => nom.length === 40);
        expect(dossierPr).toBeDefined();
        expect(await readdir(join(config.resultats, dossierPr!))).toHaveLength(JOBS.length);
      }, 15000);
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 30_000);

  // Cas 14 (review 2) : les purges sont découplées — celle d’un dépôt inscrit ne dépend que de sa
  // propre découverte, pas de celle d’aidboard.
  it('purge un dépôt inscrit même quand la découverte d’aidboard est en panne', async () => {
    const id = 'depot-purge-seule';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'bref', image: 'node22', etapes: ['echo bref'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/purge');
    const empreinte = await empreinteDeclaration(depot);
    // Aucun dépôt à cette URL : la découverte d’aidboard est en panne à tous les tours.
    config.depot = join(racine, 'aidboard-absent');
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const vieilleTete = '9'.repeat(40);
    const dossierVieux = dossierEmpreinte(config, id, vieilleTete, '8'.repeat(40));
    await mkdir(dossierVieux, { recursive: true });
    const fichierVieux = join(dossierVieux, 'vieux.json');
    await writeFile(fichierVieux, '{}');
    const instantVieux = (Date.now() - 40 * jourMs) / 1000;
    await utimes(fichierVieux, instantVieux, instantVieux);

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () =>
          expect(await existe(join(config.resultats, 'depots', id, vieilleTete))).toBe(false),
        8000,
      );
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 20_000);

  // Cas 15 (review 3) : la tête inscrite en cours de jugement est protégée de la purge, même
  // quand sa branche vient de disparaître.
  it('ne purge pas la tête d’un dépôt en cours de jugement', async () => {
    const id = 'depot-tete-active';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'longue', image: 'node22', etapes: ['echo longue'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/active');
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.sondageMs = 200;
    let date = Date.now();
    config.maintenant = () => date;
    // Le saut d’un jour, nécessaire à la cadence de purge, ne doit pas périmer le job en cours.
    config.margeDelaiMs = 5 * jourMs;

    const dossierVieux = dossierEmpreinte(config, id, sha, '7'.repeat(40));
    await mkdir(dossierVieux, { recursive: true });
    const fichierVieux = join(dossierVieux, 'vieux.json');
    await writeFile(fichierVieux, '{}');
    const instantVieux = (date - 40 * jourMs) / 1000;
    await utimes(fichierVieux, instantVieux, instantVieux);

    const unite = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'longue' }),
    );
    await scenariser(outils, {
      unites: { [unite]: [...Array<unknown>(60).fill(enCours), succes] },
    });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite: u }) => u === unite)).toBe(true);
      }, 8000);
      // La branche disparaît : la tête n’est plus courante, mais elle est encore jugée.
      git(depot.chemin, depot.env)(['branch', '-D', 'aid/active']);
      date += jourMs + 1000;
      // L’arrêt de l’unité suit la purge du même tour : l’observer, c’est l’avoir laissée passer.
      await attendreCondition(async () => {
        const traces = (await appels(outils)).filter(({ unite: u }) => u === unite);
        const demarrage = traces.findIndex(({ verbe }) => verbe === 'start');
        expect(demarrage).toBeGreaterThanOrEqual(0);
        expect(traces.slice(demarrage + 1).some(({ verbe }) => verbe === 'stop')).toBe(true);
      }, 8000);
      expect(await existe(dossierVieux)).toBe(true);
    } finally {
      controleur.abort();
      await boucle;
    }
  }, 20_000);

  // Cas 16 (review Codex, M1) : une annulation n'est pas une terminaison. La tête A, annulée par
  // un push B, est jugée quand la branche revient sur elle, sans redémarrage du superviseur.
  it('rejuge une tête annulée par un push quand la branche y revient, sans redémarrage', async () => {
    const id = 'depot-retour';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'retour', image: 'node22', etapes: ['echo retour'], delaiMinutes: 1 }],
    });
    const sha1 = await creerBranche(depot, 'aid/retour');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;

    const unite = (tete: string) =>
      nomUniteDepot(nomInstanceDepot({ depot: id, tete, main: depot.shaMain, job: 'retour' }));
    const unite1 = unite(sha1);
    // A reste en cours tant que B n'est pas poussée : elle sera annulée.
    await scenariser(outils, { unites: { [unite1]: [enCours] } });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        const demarrage = (await appels(outils)).find(
          ({ unite: nom, verbe }) => nom === unite1 && verbe === 'start',
        );
        expect(demarrage).toBeDefined();
      }, 8000);
      await attendreCondition(async () => {
        const lectures = (await appels(outils)).filter(
          ({ unite: nom, proprietes }) => nom === unite1 && proprietes?.SubState === 'running',
        );
        expect(lectures.length).toBeGreaterThanOrEqual(1);
      }, 8000);

      const sha2 = await pousserNouveauCommit(depot, 'aid/retour');
      // A reste bloquée en cours : son seul bilan possible viendra de son nouveau jugement.
      await scenariser(outils, {
        unites: { [unite1]: [enCours], [unite(sha2)]: [enCours, succes] },
      });
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha2, empreinte))).toBe(true),
        8000,
      );
      expect(await existe(cheminBilan(config, id, sha1, empreinte))).toBe(false);

      // La branche revient sur A : sa clé n'a jamais été terminée, elle doit être jugée.
      await scenariser(outils, { unites: { [unite1]: [enCours, succes] } });
      deplacerBranche(depot, 'aid/retour', sha1);
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha1, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    expect(await lireJSON<Bilan>(cheminBilan(config, id, sha1, empreinte))).toMatchObject({
      tete: sha1,
      conclusion: 'success',
    });
  }, 20_000);

  // Cas 17 (review Codex, M3) : un bilan n'est une preuve que s'il est appuyé par les résultats
  // des jobs qu'il liste. Un résultat manquant fait rejuger la tête.
  it('rejuge au démarrage une tête dont le bilan liste un job sans résultat sur disque', async () => {
    const id = 'depot-bilan-sans-preuve';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'preuve', image: 'node22', etapes: ['echo preuve'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/preuve');
    const empreinte = await empreinteDeclaration(depot);
    const dossier = dossierEmpreinte(config, id, sha, empreinte);
    await mkdir(dossier, { recursive: true, mode: 0o700 });
    const bilanStocke: Bilan = {
      schema: 'aid-ci-bilan-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      jobs: ['preuve'],
      conclusion: 'success',
    };
    await writeFile(join(dossier, 'bilan.json'), JSON.stringify(bilanStocke), { mode: 0o600 });

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    const uniteJob = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'preuve' }),
    );

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () =>
          expect(await existe(cheminResultatJob(config, id, sha, empreinte, 'preuve'))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }
    expect(demarrages(await appels(outils)).some(({ unite }) => unite === uniteJob)).toBe(true);
    const resultat = await lireResultatJobValide(config, id, sha, empreinte, 'preuve');
    expect(resultat).toMatchObject({ job: 'preuve', conclusion: 'success' });
  }, 15_000);

  // Cas 18 (review Codex, M3) : une conclusion de bilan qui ne correspond pas à ses résultats
  // n'est pas une preuve non plus — ici un bilan vert sur un job rouge.
  it('rejuge au démarrage une tête dont le bilan vert contredit un résultat en échec', async () => {
    const id = 'depot-bilan-menteur';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'rouge', image: 'node22', etapes: ['echo rouge'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/rouge');
    const empreinte = await empreinteDeclaration(depot);
    const dossier = dossierEmpreinte(config, id, sha, empreinte);
    await mkdir(dossier, { recursive: true, mode: 0o700 });
    const resultatStocke: ResultatDepot = {
      schema: 'aid-ci-resultat-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      job: 'rouge',
      conclusion: 'failure',
      raison: 'Sortie 1',
      debut: new Date().toISOString(),
      fin: new Date().toISOString(),
      invocation: invocationAvant,
      journal: 'job en échec',
    };
    await writeFile(join(dossier, 'rouge.json'), JSON.stringify(resultatStocke), { mode: 0o600 });
    await writeFile(
      join(dossier, 'bilan.json'),
      JSON.stringify({
        schema: 'aid-ci-bilan-depot/1',
        depot: id,
        tete: sha,
        main: depot.shaMain,
        empreinte,
        jobs: ['rouge'],
        conclusion: 'success',
      }),
      { mode: 0o600 },
    );

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    const uniteJob = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'rouge' }),
    );

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
        expect(bilan.conclusion).toBe('failure');
      }, 8000);
    } finally {
      controleur.abort();
      await boucle;
    }
    // Le résultat rouge est définitif : la tête est rejugée sans relancer l'unité.
    expect(demarrages(await appels(outils)).some(({ unite }) => unite === uniteJob)).toBe(false);
    expect(
      await lireJSON<ResultatDepot>(cheminResultatJob(config, id, sha, empreinte, 'rouge')),
    ).toMatchObject({ conclusion: 'failure' });
  }, 15_000);

  // Cas 19 (review Codex, M4) : la mémoire du tour ne garde que les clés encore candidates. Une
  // tête qui disparaît puis réapparaît est jugée de nouveau, sans redémarrage, et réutilise ses
  // résultats définitifs encore sur disque.
  it('rejuge une tête terminée qui disparaît puis réapparaît, sans relancer ses unités', async () => {
    const id = 'depot-reapparition';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'cycle', image: 'node22', etapes: ['echo cycle'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'aid/cycle');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    const uniteJob = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: sha, main: depot.shaMain, job: 'cycle' }),
    );

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
      expect(
        demarrages(await appels(outils)).filter(({ unite }) => unite === uniteJob),
      ).toHaveLength(1);

      // Le bilan est retiré : seule une nouvelle instruction de jugement peut le réécrire.
      await rm(cheminBilan(config, id, sha, empreinte));
      supprimerBranche(depot, 'aid/cycle');
      // Plusieurs tours sans la branche : sa clé doit sortir des terminées.
      await attendre(500);
      deplacerBranche(depot, 'aid/cycle', sha);

      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    // Le résultat du job est resté définitif sur disque : aucune unité n'est relancée.
    expect(demarrages(await appels(outils)).filter(({ unite }) => unite === uniteJob)).toHaveLength(
      1,
    );
    expect(await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte))).toMatchObject({
      tete: sha,
      conclusion: 'success',
    });
  }, 20_000);

  // Cas 20 (DM158) : un dépôt inscrit sans préfixe déclaré juge toutes ses branches, ici feat/x.
  it('juge la branche d’un dépôt inscrit sans préfixe déclaré (DM158)', async () => {
    const id = 'depot-sans-prefixe';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo un'], delaiMinutes: 1 }],
    });
    const sha = await creerBranche(depot, 'feat/x');
    const empreinte = await empreinteDeclaration(depot);
    config.depots = [{ id, url: depot.chemin }];
    config.maxBranchesParDepot = 5;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(
        async () => expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true),
        8000,
      );
    } finally {
      controleur.abort();
      await boucle;
    }

    const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
    expect(bilan.conclusion).toBe('success');
  }, 15_000);

  // Cas 21 (review Codex, M3.1 — D77.4-x) : un bilan ne listant qu'une partie des jobs de la
  // déclaration ne vaut plus jugement. Plus aucune clé de dépôt n'est terminée d'office : la tête
  // est jugée de nouveau, le job manquant est démarré, celui déjà jugé est réutilisé.
  it('juge au démarrage le job que le bilan stocké ne liste pas', async () => {
    const vue = await repriseDepuisBilanIncomplet(
      racine,
      outils,
      config,
      'depot-bilan-partiel',
      'aid/partiel',
      ['lint'],
      false,
    );
    expect(vue.demarres.filter((unite) => unite.endsWith('-tests.service'))).toHaveLength(1);
    expect(vue.demarres.some((unite) => unite.endsWith('-lint.service'))).toBe(false);
    expect(vue.bilan).toEqual({
      schema: 'aid-ci-bilan-depot/1',
      depot: 'depot-bilan-partiel',
      tete: vue.sha,
      main: vue.mainJuge,
      empreinte: vue.empreinte,
      jobs: ['lint', 'tests'],
      conclusion: 'success',
    });
  }, 20_000);

  // Cas 22 (review Codex, M3.1 — D77.4-x) : un bilan qui compte deux fois le même job ne masque
  // pas davantage le job manquant.
  it('juge au démarrage le job manquant malgré un bilan stocké qui répète un job', async () => {
    const vue = await repriseDepuisBilanIncomplet(
      racine,
      outils,
      config,
      'depot-bilan-double',
      'aid/double',
      ['lint', 'lint'],
      false,
    );
    expect(vue.demarres.filter((unite) => unite.endsWith('-tests.service'))).toHaveLength(1);
    expect(vue.demarres.some((unite) => unite.endsWith('-lint.service'))).toBe(false);
    expect(vue.bilan).toEqual({
      schema: 'aid-ci-bilan-depot/1',
      depot: 'depot-bilan-double',
      tete: vue.sha,
      main: vue.mainJuge,
      empreinte: vue.empreinte,
      jobs: ['lint', 'tests'],
      conclusion: 'success',
    });
  }, 20_000);

  // Cas 23 (review Codex, M3.2 — D77.4-x, RÉVISÉ par D77.5-w au 77.5.1) : main avance sans
  // changer la déclaration après un jugement partiel. Le publieur exige que chaque résultat porte
  // le main du bilan (M2) : un résultat d'un autre main n'est donc pas réutilisable. Le job déjà
  // jugé sous l'ancien main est relancé sous le nouveau, et bilan et résultats portent tous ce main.
  it('relance le job jugé sous un autre main, même à empreinte constante (D77.5-w)', async () => {
    const vue = await repriseDepuisBilanIncomplet(
      racine,
      outils,
      config,
      'depot-main-avance',
      'aid/main-avance',
      ['lint'],
      true,
    );
    expect(vue.mainJuge).not.toBe(vue.mainInitial);
    for (const job of ['lint', 'tests']) {
      expect(vue.demarres).toContain(
        nomUniteDepot(
          nomInstanceDepot({
            depot: 'depot-main-avance',
            tete: vue.sha,
            main: vue.mainJuge,
            job,
          }),
        ),
      );
    }
    expect(vue.bilan).toEqual({
      schema: 'aid-ci-bilan-depot/1',
      depot: 'depot-main-avance',
      tete: vue.sha,
      main: vue.mainJuge,
      empreinte: vue.empreinte,
      jobs: ['lint', 'tests'],
      conclusion: 'success',
    });
    const lint = await lireResultatJobValide(
      config,
      'depot-main-avance',
      vue.sha,
      vue.empreinte,
      'lint',
    );
    expect(lint).toMatchObject({ main: vue.mainJuge });
    expect(lint?.journal).not.toBe('lint déjà jugé');
  }, 20_000);

  // M3.3 : un jugement satisfait par des résultats déjà stockés se termine en quelques
  // millisecondes ; une file de plusieurs têtes complètes se vide donc en tours rapprochés,
  // sans attendre `intervalleMs` entre chacune, et sans démarrer la moindre unité.
  it('M3.3 : écrit les bilans de plusieurs têtes déjà jugées en bien moins d’un intervalle, sans démarrer d’unité', async () => {
    const id = 'depot-rattrapage';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo seul'], delaiMinutes: 1 }],
    });
    const empreinte = await empreinteDeclaration(depot);
    const shas: string[] = [];
    for (const branche of ['aid/un', 'aid/deux', 'aid/trois']) {
      const sha = await creerBranche(depot, branche);
      shas.push(sha);
      const dossier = dossierEmpreinte(config, id, sha, empreinte);
      await mkdir(dossier, { recursive: true, mode: 0o700 });
      const resultat: ResultatDepot = {
        schema: 'aid-ci-resultat-depot/1',
        depot: id,
        tete: sha,
        main: depot.shaMain,
        empreinte,
        job: 'seul',
        conclusion: 'success',
        raison: 'Sortie 0',
        debut: new Date().toISOString(),
        fin: new Date().toISOString(),
        invocation: invocationAvant,
        journal: 'déjà jugé',
      };
      await writeFile(join(dossier, 'seul.json'), JSON.stringify(resultat), { mode: 0o600 });
    }

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.intervalleMs = 60_000;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => {
        for (const sha of shas) {
          expect(await existe(cheminBilan(config, id, sha, empreinte))).toBe(true);
        }
      }, 5000);
    } finally {
      controleur.abort();
      await boucle;
    }
    expect(demarrages(await appels(outils))).toHaveLength(0);
  }, 10_000);

  // M3.3 : une nouvelle tête apparue pendant un jugement en cours est jugée dès la fin de celui-ci,
  // sans attendre `intervalleMs` (choisi long pour que l’attente, si elle avait lieu, soit visible).
  it('M3.3 : juge une tête apparue pendant un jugement dès la fin de celui-ci, sans attendre intervalleMs', async () => {
    const id = 'depot-reveil';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'long', image: 'node22', etapes: ['echo long'], delaiMinutes: 1 }],
    });
    const shaUn = await creerBranche(depot, 'aid/premiere');
    const uniteUn = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: shaUn, main: depot.shaMain, job: 'long' }),
    );
    // La première unité ne peut pas finir avant que la seconde branche existe : le faux
    // systemctl reste sur `enCours` tant que la porte est absente. Le test ne dépend donc plus
    // de la vitesse à laquelle la machine crée la branche.
    const porte = join(racine, 'seconde-branche-creee');
    await scenariser(outils, {
      unites: { [uniteUn]: [enCours, succes] },
      attendFichier: { [uniteUn]: porte },
    });

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.intervalleMs = 60_000;
    config.sondageMs = 80;

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    let uniteDeux = '';
    try {
      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite }) => unite === uniteUn)).toBe(true);
      }, 8000);

      const shaDeux = await creerBranche(depot, 'aid/seconde');
      uniteDeux = nomUniteDepot(
        nomInstanceDepot({ depot: id, tete: shaDeux, main: depot.shaMain, job: 'long' }),
      );
      // Branche en place : la première unité a le droit de se terminer.
      await writeFile(porte, '');

      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite }) => unite === uniteDeux)).toBe(
          true,
        );
      }, 10_000);
    } finally {
      controleur.abort();
      await boucle;
    }

    const liste = await appels(outils);
    const arretFinalUn = [...liste]
      .reverse()
      .find(({ verbe, unite }) => verbe === 'stop' && unite === uniteUn);
    const demarrageDeux = demarrages(liste).find(({ unite }) => unite === uniteDeux);
    expect(arretFinalUn).toBeDefined();
    expect(demarrageDeux).toBeDefined();
    expect(demarrageDeux!.instant - arretFinalUn!.instant).toBeLessThan(8000);
    verifierSequentiel(liste);
  }, 20_000);

  // Review Codex (77.4 suite) : un jugement reporté faute de place disque rend la main aussitôt.
  // Le réveil de la boucle ne vaut que pour une terminaison ou une annulation : sur un report,
  // avec un délai de réessai court, il enchaînerait les découvertes git sans la moindre pause.
  it('M3.3 : un jugement reporté pour place disque ne réveille pas la boucle', async () => {
    const id = 'depot-report';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'seul', image: 'node22', etapes: ['echo seul'], delaiMinutes: 1 }],
    });
    await creerBranche(depot, 'aid/reportee');

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    // Un tour spontané ne peut pas tomber dans la fenêtre d'observation.
    config.intervalleMs = 5000;
    // La clé est réessayable aussitôt : seule la pause de la boucle la retient encore.
    config.delaiReessaiDisqueMs = 0;
    let mesures = 0;
    config.placeLibre = () => {
      mesures += 1;
      return 0;
    };

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreCondition(async () => expect(mesures).toBeGreaterThan(0), 8000);
      await attendre(1500);
      expect(mesures).toBe(1);
    } finally {
      controleur.abort();
      await boucle;
    }
    expect(demarrages(await appels(outils))).toHaveLength(0);
  }, 20_000);

  // Alarme du lab : une tête candidate qui attend (une autre tête de la file étant active)
  // au-delà de `config.alarmeAttenteMs` déclenche un avertissement, une seule fois par clé même
  // sur plusieurs tours, et sans jamais recopier le contenu du dépôt dans le message.
  it('avertit une fois par clé quand une tête candidate attend au-delà du seuil d’alarme, sans contenu du dépôt', async () => {
    const marqueur = 'MARQUEUR-SECRET-ATTENTE-7C2D-NE-DOIT-JAMAIS-APPARAITRE';
    const id = 'depot-alarme';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'long', image: 'node22', etapes: [`echo ${marqueur}`], delaiMinutes: 1 }],
    });
    const shaActive = await creerBranche(depot, 'aid/active');
    await creerBranche(depot, 'aid/attend');
    const empreinte = await empreinteDeclaration(depot);
    const uniteActive = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: shaActive, main: depot.shaMain, job: 'long' }),
    );
    await scenariser(outils, {
      unites: { [uniteActive]: [enCours, enCours, enCours, enCours, enCours, succes] },
    });

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.intervalleMs = 50;
    config.sondageMs = 80;
    let horloge = Date.now();
    config.maintenant = () => (horloge += 500);
    const configAlarme = { ...config, alarmeAttenteMs: 1 };

    const avertissements: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      avertissements.push(args.map((arg) => String(arg)).join(' '));
    };

    const controleur = new AbortController();
    const boucle = api.superviser(configAlarme, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(await existe(cheminBilan(config, id, shaActive, empreinte))).toBe(true);
      }, 10_000);
    } finally {
      console.warn = original;
      controleur.abort();
      await boucle;
    }

    const fil = `${id}:aid/attend`;
    const pertinents = avertissements.filter((ligne) => ligne.includes(fil));
    expect(pertinents).toHaveLength(1);
    expect(avertissements.some((ligne) => ligne.includes(marqueur))).toBe(false);
  }, 20_000);

  // Review Codex (77.4 suite) : une file longue met toutes ses clés au-delà du seuil au même
  // tour. L'alarme n'en signale alors qu'une — la plus anciennement vue — au lieu de noyer le
  // journal du lab. L'horloge est pilotée par le test : les instants de première vue sont donc
  // exacts, quelle que soit la charge de la machine.
  it('ne signale que la plus ancienne des têtes en attente au-delà du seuil', async () => {
    const id = 'depot-alarme-plus-ancienne';
    const depot = await creerDepot(racine, id, {
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'long', image: 'node22', etapes: ['echo long'], delaiMinutes: 1 }],
    });
    // `aid/a-active` trie en premier : elle est jugée ; les deux autres, vues au même tour,
    // attendent, et `aid/attend-1` est la plus ancienne par départage de fil.
    const shaActive = await creerBranche(depot, 'aid/a-active');
    await creerBranche(depot, 'aid/attend-1');
    await creerBranche(depot, 'aid/attend-2');
    const uniteActive = nomUniteDepot(
      nomInstanceDepot({ depot: id, tete: shaActive, main: depot.shaMain, job: 'long' }),
    );
    // Une seule étape « en cours » : l'unité active ne finit jamais, les autres têtes attendent.
    await scenariser(outils, { unites: { [uniteActive]: [enCours] } });

    config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
    config.maxBranchesParDepot = 5;
    config.intervalleMs = 50;
    config.sondageMs = 80;
    const t0 = Date.now();
    let horloge = t0;
    config.maintenant = () => horloge;
    const configAlarme = { ...config, alarmeAttenteMs: 5000 };

    const avertissements: string[] = [];
    const controleur = new AbortController();
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      avertissements.push(args.map((arg) => String(arg)).join(' '));
    };

    const boucle = api.superviser(configAlarme, controleur.signal);
    try {
      await attendreCondition(async () => {
        expect(demarrages(await appels(outils)).some(({ unite }) => unite === uniteActive)).toBe(
          true,
        );
      }, 8000);
      // Les deux attentes franchissent le seuil ensemble, puis plusieurs tours passent :
      // seule la plus ancienne est signalée, et une seule fois (review Codex sur 5d99fee).
      horloge = t0 + 10_000;
      await attendreCondition(async () => {
        expect(avertissements.length).toBeGreaterThan(0);
      }, 10_000);
      await attendre(800);
    } finally {
      console.warn = original;
      controleur.abort();
      await boucle;
    }

    const alarmes = avertissements.filter((texte) => texte.includes(`${id}:`));
    expect(alarmes).toHaveLength(1);
    expect(alarmes[0]).toContain(`${id}:aid/attend-1`);
  }, 20_000);
});

async function attendreCondition(
  verification: () => Promise<void>,
  timeout: number,
): Promise<void> {
  const debut = Date.now();
  let derniereErreur: unknown;
  while (Date.now() - debut < timeout) {
    try {
      await verification();
      return;
    } catch (erreur) {
      derniereErreur = erreur;
      await attendre(30);
    }
  }
  throw derniereErreur;
}

/**
 * Prépare une tête de dépôt inscrit dont la déclaration porte `lint` puis `tests`, avec le seul
 * `lint.json` définitif sur disque et un `bilan.json` qui n'appuie pas toute la déclaration, fait
 * éventuellement avancer main à empreinte constante, puis lance un tour de superviseur. Rend les
 * unités démarrées et le bilan final.
 */
async function repriseDepuisBilanIncomplet(
  racine: string,
  outils: string,
  config: Config,
  id: string,
  branche: string,
  jobsBilan: readonly string[],
  avancerMain: boolean,
): Promise<{
  sha: string;
  empreinte: string;
  mainInitial: string;
  mainJuge: string;
  demarres: string[];
  bilan: Bilan;
}> {
  const depot = await creerDepot(racine, id, {
    schema: 'aid-ci-declaration/1',
    jobs: [
      { nom: 'lint', image: 'node22', etapes: ['echo lint'], delaiMinutes: 1 },
      { nom: 'tests', image: 'node22', etapes: ['echo tests'], delaiMinutes: 1 },
    ],
  });
  const sha = await creerBranche(depot, branche);
  const empreinte = await empreinteDeclaration(depot);
  const mainJuge = avancerMain ? await avancerMainSansChangerDeclaration(depot) : depot.shaMain;
  const dossier = dossierEmpreinte(config, id, sha, empreinte);
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  const lint: ResultatDepot = {
    schema: 'aid-ci-resultat-depot/1',
    depot: id,
    tete: sha,
    main: depot.shaMain,
    empreinte,
    job: 'lint',
    conclusion: 'success',
    raison: 'Sortie 0',
    debut: new Date().toISOString(),
    fin: new Date().toISOString(),
    invocation: invocationAvant,
    journal: 'lint déjà jugé',
  };
  await writeFile(join(dossier, 'lint.json'), JSON.stringify(lint), { mode: 0o600 });
  await writeFile(
    join(dossier, 'bilan.json'),
    JSON.stringify({
      schema: 'aid-ci-bilan-depot/1',
      depot: id,
      tete: sha,
      main: depot.shaMain,
      empreinte,
      jobs: jobsBilan,
      conclusion: 'success',
    }),
    { mode: 0o600 },
  );
  config.depots = [{ id, url: depot.chemin, prefixe: 'aid/' }];
  config.maxBranchesParDepot = 5;
  const controleur = new AbortController();
  const boucle = api.superviser(config, controleur.signal);
  try {
    await attendreCondition(async () => {
      const bilan = await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte));
      expect(bilan.jobs).toEqual(['lint', 'tests']);
    }, 10_000);
  } finally {
    controleur.abort();
    await boucle;
  }
  return {
    sha,
    empreinte,
    mainInitial: depot.shaMain,
    mainJuge,
    demarres: demarrages(await appels(outils)).flatMap(({ unite }) => unite ?? []),
    bilan: await lireJSON<Bilan>(cheminBilan(config, id, sha, empreinte)),
  };
}
