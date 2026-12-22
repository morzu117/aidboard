import { ChildProcess } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { decider, etatInitial } from '../../ci/file.js';
import { nomInstance, nomUnite, UNITE_RE } from '../../ci/instance.js';
import { JOBS, type CleJob } from '../../ci/jobs.js';
import { finJournal, LIMITE_JOURNAL } from '../../ci/journal.js';
import { validerResultat, type Resultat } from '../../ci/resultat.js';
import * as verdict from '../../ci/verdict.js';

const sha = 'a'.repeat(40);
const autreSha = 'b'.repeat(40);
const depot = 'https://example.com/depot.git';
const premier = JOBS[0];
const invocationAvant = '1'.repeat(32);
const invocation = '2'.repeat(32);
const autreInvocation = '3'.repeat(32);
const date = Date.UTC(2026, 11, 7);
const delaiTest = 12_000;
const delaiObservation = 6_000;

const enCours = {
  ActiveState: 'active',
  SubState: 'running',
  InvocationID: invocation,
  Result: 'success',
  ExecMainCode: '0',
  ExecMainStatus: '0',
};
const sorti = { ...enCours, SubState: 'exited', ExecMainCode: '1' };
const rouge = {
  ...sorti,
  ActiveState: 'failed',
  SubState: 'failed',
  Result: 'exit-code',
  ExecMainStatus: '1',
};

interface Config {
  depot: string;
  chemin: string;
  resultats: string;
  travail: string;
  seuilDisque: number;
  placeLibre: (dossier: string) => number;
  intervalleMs: number;
  delaiReessaiDisqueMs?: number;
  sondageMs: number;
  margeDelaiMs: number;
  maintenant: () => number;
}

interface Scenario {
  refs?: string;
  gitEnEchec?: boolean;
  journal?: string;
  journalEnEchec?: boolean;
  startEnEchec?: boolean;
  invocationAuStart?: string;
  etapes?: Record<string, string>[];
  unites?: Record<string, Record<string, string>[]>;
}

interface Appel {
  outil: 'git' | 'systemctl' | 'journalctl';
  argv: string[];
  env: Record<string, string>;
  instant: number;
  verbe?: 'stop' | 'start' | 'show';
  unite?: string;
  proprietes?: Record<string, string>;
  etat?: Record<string, string>;
  actives?: string[];
}

let api: {
  jugerJob: (sha: string, cle: CleJob, config: Config) => Promise<Resultat>;
  jugerTete: (sha: string, config: Config, signal?: AbortSignal) => Promise<Resultat[]>;
  tour: (
    etat: ReturnType<typeof etatInitial>,
    config: Config,
  ) => Promise<ReturnType<typeof decider>>;
  superviser: (config: Config, signal: AbortSignal) => Promise<void>;
};
let racine: string;
let config: Config;

function unite(tete = sha, cle: CleJob = premier.cle): string {
  return nomUnite(nomInstance(tete, cle));
}

function refs(tete: string): string {
  return `${tete}\trefs/heads/branche-fictive\n${tete}\trefs/pull/7/head\n`;
}

function scriptFauxOutils(): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');
const outil = basename(process.argv[1]);
const dossier = dirname(process.argv[1]);
const argv = process.argv.slice(2);
const appel = { outil, argv, env: process.env, instant: Date.now() };
function finir(code, sortie = '') {
  fs.appendFileSync(join(dossier, 'appels.jsonl'), JSON.stringify(appel) + '\\n');
  process.stdout.write(sortie);
  process.exitCode = code;
}
const scenario = JSON.parse(fs.readFileSync(join(dossier, 'scenario.json'), 'utf8'));
if (outil === 'git') {
  finir(scenario.gitEnEchec ? 1 : 0, scenario.refs ?? '');
} else if (outil === 'journalctl') {
  finir(scenario.journalEnEchec ? 1 : 0, scenario.journal ?? '');
} else {
  const verbe = argv.find(arg => ['start', 'stop', 'show'].includes(arg));
  const unite = argv.find(arg => ${UNITE_RE}.test(arg));
  Object.assign(appel, { verbe, unite });
  if (!verbe || !unite) {
    finir(2);
  } else {
    const fichier = join(dossier, 'unites.json');
    const unites = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    const etapes = scenario.unites?.[unite] ?? scenario.etapes ?? ${JSON.stringify([enCours, sorti])};
    const ancienne = { ActiveState: 'inactive', SubState: 'dead', InvocationID: '${invocationAvant}',
      Result: 'success', ExecMainCode: '1', ExecMainStatus: '0' };
    const execution = unites[unite];
    if (verbe === 'stop') {
      delete unites[unite];
      fs.writeFileSync(fichier, JSON.stringify(unites));
      finir(0);
    } else if (verbe === 'start') {
      appel.actives = Object.entries(unites)
        .filter(([, execution]) => !execution.terminee).map(([nom]) => nom);
      if (!scenario.startEnEchec) {
        unites[unite] = { index: 0, terminee: false };
        fs.writeFileSync(fichier, JSON.stringify(unites));
      }
      finir(scenario.startEnEchec ? 1 : 0);
    } else {
      const proprietes = argv.flatMap((arg, i) => {
        if (arg === '-p' || arg === '--property') return (argv[i + 1] ?? '').split(',');
        if (arg.startsWith('--property=')) return arg.slice(11).split(',');
        if (arg.startsWith('-p') && arg.length > 2) return arg.slice(2).split(',');
        return [];
      });
      const litEtat = proprietes.length === 0 ||
        proprietes.some(nom => ['ActiveState', 'SubState'].includes(nom));
      const etat = execution ? { ...etapes[execution.index] } : ancienne;
      if (execution && scenario.invocationAuStart !== undefined) {
        etat.InvocationID = scenario.invocationAuStart;
      }
      if (execution && litEtat && !execution.terminee) {
        execution.terminee = ['failed', 'inactive'].includes(etat.ActiveState) ||
          (etat.ActiveState === 'active' && etat.SubState === 'exited');
        if (!execution.terminee && execution.index + 1 < etapes.length) {
          execution.index++;
        }
        fs.writeFileSync(fichier, JSON.stringify(unites));
      }
      appel.etat = etat;
      appel.proprietes = Object.fromEntries(
        (proprietes.length ? proprietes : Object.keys(etat)).map(nom => [nom, etat[nom] ?? ''])
      );
      const sortie = Object.entries(appel.proprietes)
        .map(([nom, valeur]) => argv.includes('--value') ? valeur + '\\n' : nom + '=' + valeur + '\\n')
        .join('');
      finir(0, sortie);
    }
  }
}
`;
}

async function scenario(valeur: Scenario): Promise<void> {
  const temporaire = join(racine, 'scenario.suivant');
  await writeFile(temporaire, JSON.stringify(valeur));
  await rename(temporaire, join(racine, 'scenario.json'));
}

async function appels(): Promise<Appel[]> {
  const texte = await readFile(join(racine, 'appels.jsonl'), 'utf8');
  return texte
    .split('\n')
    .filter(Boolean)
    .map((ligne) => JSON.parse(ligne) as Appel);
}

async function lecturesEnCours(nom: string): Promise<Appel[]> {
  return (await appels()).filter(
    (appel) => appel.unite === nom && appel.proprietes?.SubState === 'running',
  );
}

async function lireResultat(tete: string, cle: CleJob): Promise<Resultat> {
  const fichier = join(config.resultats, tete, `${cle}.json`);
  const contenu: unknown = JSON.parse(await readFile(fichier, 'utf8'));
  const resultat = validerResultat(contenu);
  expect(resultat).not.toBeNull();
  expect((await stat(fichier)).mode & 0o777).toBe(0o600);
  expect(resultat).toMatchObject({
    sha: tete,
    cle,
    nomCheck: JOBS.find((job) => job.cle === cle)?.nomCheck,
  });
  return resultat!;
}

async function verifierTete(tete: string): Promise<Resultat[]> {
  expect((await readdir(join(config.resultats, tete))).sort()).toEqual(
    JOBS.map(({ cle }) => `${cle}.json`).sort(),
  );
  return Promise.all(JOBS.map(({ cle }) => lireResultat(tete, cle)));
}

function verifierOrdre(desAppels: Appel[], attendues: string[]): void {
  const demarrages = desAppels.filter(({ verbe }) => verbe === 'start');
  expect(demarrages.map(({ unite }) => unite)).toEqual(attendues);
  for (const appel of demarrages) expect(appel.actives).toEqual([]);
}

beforeAll(async () => {
  // Ce module sera livré par le développement qui suit l’acceptation.
  const moduleSuperviseur = '../../ci/superviseur.ts';
  api = await import(moduleSuperviseur);
});

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-superviseur-'));
  config = {
    depot,
    chemin: racine,
    resultats: join(racine, 'resultats'),
    travail: join(racine, 'travail'),
    seuilDisque: 15e9,
    placeLibre: () => 15e9,
    intervalleMs: 50,
    sondageMs: 10,
    margeDelaiMs: 750,
    maintenant: () => date,
  };
  await Promise.all([
    mkdir(config.resultats),
    mkdir(config.travail),
    writeFile(join(racine, 'appels.jsonl'), ''),
    writeFile(join(racine, 'unites.json'), '{}'),
    scenario({}),
    ...['git', 'systemctl', 'journalctl'].map((nom) =>
      writeFile(join(racine, nom), scriptFauxOutils(), { mode: 0o700 }),
    ),
  ]);
  vi.stubEnv('GH_TOKEN', 'jeton-fictif');
  vi.stubEnv('AID_HOME', 'aid-fictif');
  vi.stubEnv('HTTPS_PROXY', 'https://example.com/proxy-fictif');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (racine) await rm(racine, { recursive: true, force: true });
});

it(
  'transmet les arguments et un environnement minimal aux trois outils',
  async () => {
    // Node a déjà résolu l’option shell quand il appelle cette méthode.
    const prototype = ChildProcess.prototype as unknown as {
      spawn: (options: { file: string; args: string[] }) => unknown;
    };
    const processus = vi.spyOn(prototype, 'spawn');
    await scenario({ refs: refs(sha), journal: 'journal fictif' });
    await api.tour(etatInitial(), config);
    expect((await api.jugerJob(sha, premier.cle, config)).conclusion).toBe('success');

    const traces = await appels();
    expect(processus.mock.calls).toHaveLength(traces.length);
    for (const [index, { outil, argv }] of traces.entries()) {
      const options = processus.mock.calls[index]?.[0];
      expect([outil, join(config.chemin, outil)]).toContain(options?.file);
      expect(options?.args.slice(1)).toEqual(argv);
    }
    expect(new Set(traces.map(({ outil }) => outil))).toEqual(
      new Set(['git', 'systemctl', 'journalctl']),
    );
    for (const { outil, argv, env, verbe } of traces) {
      expect(env.PATH).toBe(config.chemin);
      for (const variable of ['GH_TOKEN', 'AID_HOME', 'HTTPS_PROXY'])
        expect(Object.hasOwn(env, variable), variable).toBe(false);
      const autorisees = ['PATH', 'LANG', 'LC_ALL', 'LANGUAGE'];
      if (outil === 'git')
        autorisees.push('GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL');
      expect(Object.keys(env).filter((cle) => !autorisees.includes(cle))).toEqual([]);
      expect(argv).not.toContain('--user');
      if (outil === 'systemctl') {
        expect(argv).toContain('--no-ask-password');
        expect(['start', 'stop', 'show']).toContain(verbe);
        expect(argv.filter((arg) => arg.endsWith('.service'))).toEqual([unite()]);
        expect(unite()).toMatch(UNITE_RE);
        expect(argv).not.toContain('reset-failed');
        expect(argv).not.toContain('kill');
        if (verbe !== 'show') {
          expect(argv.filter((arg) => arg !== '--' && arg !== '--no-ask-password')).toEqual([
            verbe,
            unite(),
          ]);
        }
      }
    }
    const [git] = traces.filter(({ outil }) => outil === 'git');
    expect(git?.argv.filter((arg) => arg !== '--').slice(0, 2)).toEqual(['ls-remote', depot]);
    expect(
      git?.argv
        .filter((arg) => arg !== '--')
        .slice(2)
        .sort(),
    ).toEqual(['refs/heads/*', 'refs/pull/*/head']);
    expect(git?.env.GIT_TERMINAL_PROMPT).toBe('0');
  },
  delaiTest,
);

it(
  'lie le verdict à une nouvelle invocation après stop, lecture puis start',
  async () => {
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(resultat.invocation).toMatch(verdict.INVOCATION_RE);
    expect(resultat.invocation).toBe(invocation);

    const systeme = (await appels()).filter(({ outil }) => outil === 'systemctl');
    const demarrage = systeme.findIndex(({ verbe }) => verbe === 'start');
    expect(systeme[0]?.verbe).toBe('stop');
    expect(systeme.slice(1, demarrage)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          verbe: 'show',
          proprietes: expect.objectContaining({ InvocationID: invocationAvant }),
        }),
      ]),
    );
    expect(systeme.slice(demarrage + 1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          verbe: 'show',
          proprietes: expect.objectContaining({ InvocationID: invocation }),
        }),
      ]),
    );
  },
  delaiTest,
);

it.each([
  ['start en échec', { startEnEchec: true }, /démarr|start/i],
  ['invocation absente', { invocationAuStart: '' }, /invocation/i],
  ['invocation inchangée', { invocationAuStart: invocationAvant }, /invocation/i],
  ['invocation mal formée', { invocationAuStart: 'invocation-invalide' }, /invocation/i],
] as const)(
  'clôt en action_required sans verdict si %s',
  async (_cas, donnees, raison) => {
    const lireVerdict = vi.spyOn(verdict, 'verdictUnite');
    await scenario({ ...donnees, etapes: [sorti] });
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(resultat).toMatchObject({
      conclusion: 'action_required',
      invocation: null,
      raison: expect.stringMatching(raison),
    });
    expect(await lireResultat(sha, premier.cle)).toEqual(resultat);

    expect(lireVerdict).not.toHaveBeenCalled();
    const traces = await appels();
    expect(traces.some(({ verbe }) => verbe === 'start')).toBe(true);
    expect(traces.some(({ outil }) => outil === 'journalctl')).toBe(false);
    const apresStart = traces.slice(traces.findIndex(({ verbe }) => verbe === 'start') + 1);
    expect(
      apresStart.some(
        ({ proprietes }) =>
          proprietes &&
          !('InvocationID' in proprietes) &&
          ['Result', 'ExecMainCode', 'ExecMainStatus'].some((champ) => champ in proprietes),
      ),
    ).toBe(false);
    if ('startEnEchec' in donnees) {
      expect(apresStart.some(({ verbe }) => verbe === 'show')).toBe(false);
    }
  },
  delaiTest,
);

const vide = {
  ActiveState: 'inactive',
  SubState: 'dead',
  InvocationID: '',
  Result: '',
  ExecMainCode: '',
  ExecMainStatus: '',
};

it.each([
  ['active/exited, sortie 0', sorti, 'success'],
  ['failed, sortie 1', rouge, 'failure'],
  ['failed, sortie 86', { ...rouge, ExecMainStatus: '86' }, 'action_required'],
  [
    'failed, signal',
    { ...rouge, Result: 'signal', ExecMainCode: '2', ExecMainStatus: '15' },
    'failure',
  ],
  ['active/exited, invocation différente', { ...sorti, InvocationID: autreInvocation }, 'failure'],
  ['inactive, propriétés vides', vide, 'failure'],
  [
    'inactive, sortie 0 prouvée',
    { ...sorti, ActiveState: 'inactive', SubState: 'dead' },
    'success',
  ],
] as const)(
  'attend un état terminal et applique le verdict pour %s',
  async (_cas, terminal, conclusion) => {
    config.sondageMs = 120;
    await scenario({ etapes: [enCours, enCours, terminal] });
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(resultat).toMatchObject({
      ...verdict.verdictUnite(terminal, invocation),
      conclusion,
      invocation,
    });
    expect(await lireResultat(sha, premier.cle)).toEqual(resultat);
    const lectures = await lecturesEnCours(unite());
    expect(lectures).toHaveLength(2);
    expect(lectures[1]!.instant - lectures[0]!.instant).toBeGreaterThanOrEqual(
      config.sondageMs - 40,
    );
    const lecturesTerminales = (await appels()).filter(
      ({ proprietes, etat }) =>
        proprietes &&
        etat?.ActiveState === terminal.ActiveState &&
        etat?.SubState === terminal.SubState,
    );
    const champsLus = lecturesTerminales.flatMap(({ proprietes }) => Object.keys(proprietes ?? {}));
    expect(champsLus).toEqual(
      expect.arrayContaining(['Result', 'ExecMainCode', 'ExecMainStatus', 'InvocationID']),
    );
  },
  delaiTest,
);

it(
  'respecte le délai du job et sa marge, puis arrête l’unité',
  async () => {
    await scenario({ etapes: [enCours] });
    const horloge = { instant: date };
    config.maintenant = () => horloge.instant;
    const jugement = api.jugerJob(sha, premier.cle, config);
    const limite = date + premier.delaiMinutes * 60_000 + config.margeDelaiMs;
    let resultat: Resultat;
    try {
      await vi.waitFor(
        async () => expect((await lecturesEnCours(unite())).length).toBeGreaterThan(0),
        { timeout: delaiObservation },
      );
      horloge.instant = limite - 1;
      const avant = (await lecturesEnCours(unite())).length;
      await vi.waitFor(
        async () => expect((await lecturesEnCours(unite())).length).toBeGreaterThan(avant + 1),
        { timeout: delaiObservation },
      );
      expect((await appels()).filter(({ verbe }) => verbe === 'stop')).toHaveLength(1);
    } finally {
      horloge.instant = limite + 1;
      resultat = await jugement;
    }
    expect(resultat).toMatchObject({
      conclusion: 'failure',
      raison: expect.stringMatching(/délai dépassé/i),
      invocation,
    });
    const traces = (await appels()).filter(({ unite: nom }) => nom === unite());
    expect(traces.filter(({ verbe }) => verbe === 'stop')).toHaveLength(2);
    const dernierArret = traces.findLastIndex(({ verbe }) => verbe === 'stop');
    expect(dernierArret).toBeGreaterThan(traces.findIndex(({ verbe }) => verbe === 'start'));
    expect(await lireResultat(sha, premier.cle)).toEqual(resultat);
  },
  delaiTest,
);

it(
  'clôt pour place disque sous le seuil sans démarrer de job',
  async () => {
    const placeLibre = vi.fn(() => config.seuilDisque - 1);
    config.placeLibre = placeLibre;
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(placeLibre).toHaveBeenCalledWith(config.travail);
    expect(resultat).toMatchObject({
      conclusion: 'action_required',
      raison: expect.stringMatching(/place disque/i),
      invocation: null,
    });
    expect((await appels()).some(({ verbe }) => verbe === 'start')).toBe(false);
    expect(await lireResultat(sha, premier.cle)).toEqual(resultat);
  },
  delaiTest,
);

it.each([invocation, autreInvocation])(
  'lit le journal de l’invocation notée et neutralise son faux verdict (InvocationID terminal %s)',
  async (invocationTerminale) => {
    const gauche = 'M'.repeat(256);
    const droite = 'Q'.repeat(256);
    const jeton = ['gh', 'p', '_', gauche, droite].join('');
    const fauxResultat: Resultat = {
      schema: 'aid-ci-resultat/1',
      sha,
      cle: premier.cle,
      nomCheck: premier.nomCheck,
      conclusion: 'success',
      raison: 'Sortie 0',
      invocation,
      debut: new Date(date).toISOString(),
      fin: new Date(date).toISOString(),
      journal: '',
    };
    const fausseSortie = '\nsuccess\n' + JSON.stringify(fauxResultat);
    const suffixe =
      '\n' + 'x'.repeat(LIMITE_JOURNAL - droite.length - fausseSortie.length - 1) + fausseSortie;
    const journal = 'début à couper\n' + 'x'.repeat(LIMITE_JOURNAL) + '\n' + jeton + suffixe;
    expect(journal.slice(-LIMITE_JOURNAL)).toBe(droite + suffixe);
    await scenario({ etapes: [enCours, { ...rouge, InvocationID: invocationTerminale }], journal });
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(resultat.conclusion).toBe('failure');
    expect(resultat.invocation).toBe(invocation);
    expect(resultat.journal).toBe(finJournal(journal));
    expect(resultat.journal.length).toBeLessThanOrEqual(LIMITE_JOURNAL);
    expect(resultat.journal).not.toContain('début à couper');
    expect(resultat.journal).not.toMatch(/M{2,}|Q{2,}/);
    expect(resultat.journal).toContain(fausseSortie);

    const journaux = (await appels()).filter(({ outil }) => outil === 'journalctl');
    expect(journaux).toHaveLength(1);
    const argv = journaux[0]!.argv;
    expect(argv.filter((arg) => arg.startsWith('_SYSTEMD_INVOCATION_ID='))).toEqual([
      `_SYSTEMD_INVOCATION_ID=${invocation}`,
    ]);
    expect(argv).toContain('--namespace=aid-ci');
    expect(argv).toContain('--no-pager');
    expect(argv[argv.indexOf('-o') + 1]).toBe('cat');
    expect(argv).not.toContain('--user');
  },
  delaiTest,
);

it.each([sorti, rouge])(
  'signale un journal illisible en préservant le verdict systemd ($Result)',
  async (terminal) => {
    await scenario({ etapes: [enCours, terminal], journalEnEchec: true });
    const resultat = await api.jugerJob(sha, premier.cle, config);
    expect(resultat).toMatchObject({ ...verdict.verdictUnite(terminal, invocation), invocation });
    expect(resultat.journal).toMatch(/illisible/i);
    expect((await appels()).some(({ outil }) => outil === 'journalctl')).toBe(true);
  },
  delaiTest,
);

it(
  'remplace le résultat par renommage d’un fichier temporaire du même dossier, en mode 600',
  async () => {
    const dossier = join(config.resultats, sha);
    const nom = `${premier.cle}.json`;
    const fichier = join(dossier, nom);
    await mkdir(dossier);
    await writeFile(fichier, '{}', { mode: 0o644 });
    const inodeAvant = (await stat(fichier)).ino;
    const renommages: string[] = [];
    const observation = watch(dossier, (evenement, entree) => {
      if (evenement === 'rename' && entree) renommages.push(entree);
    });
    try {
      const resultat = await api.jugerJob(sha, premier.cle, config);
      expect(await lireResultat(sha, premier.cle)).toEqual(resultat);
      expect((await stat(fichier)).ino).not.toBe(inodeAvant);
      await vi.waitFor(
        () => {
          expect(renommages).toContain(nom);
          expect(
            renommages.slice(0, renommages.indexOf(nom)).some((entree) => entree !== nom),
          ).toBe(true);
        },
        { timeout: 1_000 },
      );
      expect(await readdir(dossier)).toEqual([nom]);
    } finally {
      observation.close();
    }
  },
  delaiTest,
);

it(
  'juge les six jobs en série dans l’ordre de JOBS, même après un résultat rouge',
  async () => {
    await scenario({ unites: { [unite()]: [enCours, rouge] } });
    const resultats = await api.jugerTete(sha, config);
    expect(resultats.map(({ cle }) => cle)).toEqual(JOBS.map(({ cle }) => cle));
    expect(resultats.map(({ conclusion }) => conclusion)).toEqual([
      'failure',
      'success',
      'success',
      'success',
      'success',
      'success',
    ]);
    expect(await verifierTete(sha)).toEqual(resultats);
    verifierOrdre(
      await appels(),
      JOBS.map(({ cle }) => unite(sha, cle)),
    );
  },
  delaiTest,
);

async function attendreJobEnCours(tete: string): Promise<void> {
  await vi.waitFor(
    async () => {
      expect((await lecturesEnCours(unite(tete))).length).toBeGreaterThanOrEqual(2);
    },
    { timeout: delaiObservation },
  );
}

async function verifierAnnulation(tete: string): Promise<Resultat[]> {
  const resultats = await verifierTete(tete);
  expect(resultats.map(({ conclusion }) => conclusion)).toEqual(JOBS.map(() => 'cancelled'));
  expect(resultats.map((resultat) => resultat.invocation)).toEqual(
    JOBS.map(({ cle }) => (cle === premier.cle ? invocation : null)),
  );
  const traces = (await appels()).filter((appel) => appel.unite === unite(tete));
  const demarrage = traces.findIndex(({ verbe }) => verbe === 'start');
  expect(demarrage).toBeGreaterThanOrEqual(0);
  expect(traces.slice(demarrage + 1).some(({ verbe }) => verbe === 'stop')).toBe(true);
  return resultats;
}

it(
  'arrête le job en cours sur signal et écrit les suivants cancelled sans les démarrer',
  async () => {
    await scenario({ etapes: [enCours] });
    const controleur = new AbortController();
    const jugement = api.jugerTete(sha, config, controleur.signal);
    let resultats: Resultat[];
    try {
      await attendreJobEnCours(sha);
    } finally {
      controleur.abort();
      resultats = await jugement;
    }
    expect(resultats).toEqual(await verifierAnnulation(sha));
    verifierOrdre(await appels(), [unite()]);
  },
  delaiTest,
);

it(
  'découvre les têtes admissibles et exclut la PR de fork de la file',
  async () => {
    // La PR de fork aurait la priorité sur la PR admissible si elle entrait dans la file.
    await scenario({ refs: refs(sha) + `${autreSha}\trefs/pull/1/head\n` });
    const etat = etatInitial();
    expect(await api.tour(etat, config)).toEqual(decider(etat, [{ pr: 7, sha }]));
    const dejaJugee = { ...etat, terminees: new Set([sha]) };
    expect(await api.tour(dejaJugee, config)).toEqual({ etat: dejaJugee, actions: [] });
    expect((await appels()).map(({ outil }) => outil)).toEqual(['git', 'git']);
    expect(await readdir(config.resultats)).toEqual([]);
  },
  delaiTest,
);

it(
  'conserve la file active et ne publie aucun fichier si ls-remote échoue',
  async () => {
    await scenario({ refs: refs(autreSha), gitEnEchec: true });
    const etat = { ...etatInitial(), active: { pr: 7, sha }, terminees: new Set([autreSha]) };
    expect(await api.tour(etat, config)).toEqual({ etat, actions: [] });
    expect(etat.active).toEqual({ pr: 7, sha });
    expect(etat.terminees).toEqual(new Set([autreSha]));
    expect((await appels()).map(({ outil }) => outil)).toEqual(['git']);
    expect(await readdir(config.resultats)).toEqual([]);
  },
  delaiTest,
);

it(
  'continue la découverte pendant le jugement, arrête l’ancienne tête et juge la nouvelle',
  async () => {
    config.intervalleMs = 160;
    const ancienneUnite = unite();
    const unites = { [ancienneUnite]: [enCours] };
    await scenario({ refs: refs(sha), unites });
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await attendreJobEnCours(sha);
      const avant = await appels();
      const demarrage = avant.findIndex(({ verbe }) => verbe === 'start');
      expect(demarrage).toBeGreaterThanOrEqual(0);
      await vi.waitFor(
        async () => {
          const decouvertes = (await appels())
            .slice(demarrage + 1)
            .filter(({ outil }) => outil === 'git');
          expect(decouvertes.length).toBeGreaterThanOrEqual(2);
          expect(decouvertes[1]!.instant - decouvertes[0]!.instant).toBeGreaterThanOrEqual(
            config.intervalleMs - 40,
          );
        },
        { timeout: delaiObservation },
      );

      await scenario({ refs: refs(autreSha), unites });
      await vi.waitFor(
        async () => {
          expect(await readdir(join(config.resultats, autreSha))).toContain(
            `${JOBS.at(-1)!.cle}.json`,
          );
        },
        { timeout: delaiObservation },
      );
      expect((await verifierTete(autreSha)).map(({ conclusion }) => conclusion)).toEqual(
        JOBS.map(() => 'success'),
      );
      await verifierAnnulation(sha);
    } finally {
      controleur.abort();
      await boucle;
    }
    verifierOrdre(await appels(), [ancienneUnite, ...JOBS.map(({ cle }) => unite(autreSha, cle))]);
  },
  delaiTest,
);

it(
  'rejuge au démarrage une tête dont les six résultats incluent une annulation',
  async () => {
    const dossier = join(config.resultats, sha);
    await mkdir(dossier);
    const stockes = JOBS.map(({ cle, nomCheck }): Resultat => ({
      schema: 'aid-ci-resultat/1',
      sha,
      cle,
      nomCheck,
      conclusion: cle === premier.cle ? 'cancelled' : 'success',
      raison: cle === premier.cle ? 'Jugement annulé' : 'Sortie 0',
      debut: new Date(date).toISOString(),
      fin: new Date(date).toISOString(),
      invocation: invocationAvant,
      journal: 'résultat déjà écrit',
    }));
    await Promise.all(
      stockes.map((resultat) =>
        writeFile(join(dossier, `${resultat.cle}.json`), JSON.stringify(resultat), { mode: 0o600 }),
      ),
    );
    expect(await verifierTete(sha)).toEqual(stockes);

    await scenario({ refs: refs(sha) });
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await vi.waitFor(
        async () => {
          expect((await appels()).find(({ verbe }) => verbe === 'start')?.unite).toBe(unite());
          expect(await verifierTete(sha)).toMatchObject(
            JOBS.map(({ cle }) => ({
              conclusion: 'success',
              invocation: cle === premier.cle ? invocation : invocationAvant,
            })),
          );
        },
        { timeout: delaiObservation },
      );
    } finally {
      controleur.abort();
      await boucle;
    }
    verifierOrdre(await appels(), [unite()]);
  },
  delaiTest,
);

it(
  'reprend les résultats complets au démarrage et arrête proprement un jugement au signal',
  async () => {
    const dossier = join(config.resultats, sha);
    await mkdir(dossier);
    const stockes = JOBS.map(({ cle, nomCheck }): Resultat => ({
      schema: 'aid-ci-resultat/1',
      sha,
      cle,
      nomCheck,
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: new Date(date).toISOString(),
      fin: new Date(date).toISOString(),
      invocation: invocationAvant,
      journal: 'résultat déjà écrit',
    }));
    await Promise.all(
      stockes.map((resultat) =>
        writeFile(join(dossier, `${resultat.cle}.json`), JSON.stringify(resultat), { mode: 0o600 }),
      ),
    );

    const ancien = { refs: refs(sha) };
    await scenario(ancien);
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await vi.waitFor(
        async () => {
          expect(
            (await appels()).filter(({ outil }) => outil === 'git').length,
          ).toBeGreaterThanOrEqual(2);
        },
        { timeout: delaiObservation },
      );
      verifierOrdre(await appels(), []);
      expect(await verifierTete(sha)).toEqual(stockes);

      await scenario({ refs: refs(autreSha), etapes: [enCours] });
      await attendreJobEnCours(autreSha);
    } finally {
      controleur.abort();
      await boucle;
    }
    await verifierAnnulation(autreSha);
    verifierOrdre(await appels(), [unite(autreSha)]);
    expect(JSON.parse(await readFile(join(racine, 'unites.json'), 'utf8'))).toEqual({});
  },
  delaiTest,
);

it(
  'laisse passer une autre tête et relance seulement les jobs bloqués à l’échéance suivante',
  async () => {
    const delai = 100;
    let horloge = date;
    let controles = 0;
    let place = 0;
    config.delaiReessaiDisqueMs = delai;
    config.maintenant = () => horloge;
    config.placeLibre = () => (++controles === 1 ? config.seuilDisque : place);

    await scenario({ refs: refs(sha) });
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    const dernier = JOBS.at(-1)!.cle;
    const raisonDisque = 'Place disque insuffisante';
    try {
      await vi.waitFor(
        async () =>
          expect(await lireResultat(sha, dernier)).toMatchObject({ raison: raisonDisque }),
        { timeout: delaiObservation },
      );
      const premierPassage = await verifierTete(sha);
      verifierOrdre(await appels(), [unite()]);
      expect(premierPassage.slice(1).map(({ raison }) => raison)).toEqual(
        JOBS.slice(1).map(() => raisonDisque),
      );

      horloge = date + delai - 1;
      place = config.seuilDisque;
      await scenario({ refs: refs(sha) + refs(autreSha).replace('pull/7/', 'pull/8/') });
      await vi.waitFor(
        async () =>
          expect(await lireResultat(autreSha, dernier)).toMatchObject({ conclusion: 'success' }),
        { timeout: delaiObservation },
      );
      const demarragesAvant = [unite(), ...JOBS.map(({ cle }) => unite(autreSha, cle))];
      verifierOrdre(await appels(), demarragesAvant);
      expect(await verifierTete(sha)).toEqual(premierPassage);
      expect(controles).toBe(2 * JOBS.length);

      place = 0;
      horloge = date + delai;
      await vi.waitFor(
        async () =>
          expect(await lireResultat(sha, dernier)).toMatchObject({
            raison: raisonDisque,
            fin: new Date(horloge).toISOString(),
          }),
        { timeout: delaiObservation },
      );
      horloge = date + 2 * delai - 1;
      const decouvertes = (await appels()).filter(({ outil }) => outil === 'git').length;
      await vi.waitFor(
        async () =>
          expect(
            (await appels()).filter(({ outil }) => outil === 'git').length,
          ).toBeGreaterThanOrEqual(decouvertes + 2),
        { timeout: delaiObservation },
      );
      expect(controles).toBe(3 * JOBS.length - 1);
      verifierOrdre(await appels(), demarragesAvant);

      place = config.seuilDisque;
      horloge = date + 2 * delai;
      await vi.waitFor(
        async () =>
          expect(await lireResultat(sha, dernier)).toMatchObject({ conclusion: 'success' }),
        { timeout: delaiObservation },
      );
      const finaux = await verifierTete(sha);
      expect(finaux[0]).toEqual(premierPassage[0]);
      expect(finaux.slice(1)).toMatchObject(
        JOBS.slice(1).map(() => ({
          conclusion: 'success',
          invocation,
          fin: new Date(horloge).toISOString(),
        })),
      );
      verifierOrdre(await appels(), [
        ...demarragesAvant,
        ...JOBS.slice(1).map(({ cle }) => unite(sha, cle)),
      ]);
    } finally {
      controleur.abort();
      await boucle;
    }
  },
  delaiTest,
);

it.each([true, false])(
  'reprend une tête stockée selon qu’un résultat attend de la place (%s)',
  async (disque) => {
    const dossier = join(config.resultats, sha);
    await mkdir(dossier);
    const stockes = JOBS.map(({ cle, nomCheck }, index): Resultat => ({
      schema: 'aid-ci-resultat/1',
      sha,
      cle,
      nomCheck,
      conclusion: index === 0 ? 'action_required' : index === 1 ? 'failure' : 'success',
      raison: index === 0 && disque ? 'Place disque insuffisante' : 'Verdict stocké',
      debut: new Date(date).toISOString(),
      fin: new Date(date).toISOString(),
      invocation: index === 0 && disque ? null : invocationAvant,
      journal: '',
    }));
    await Promise.all(
      stockes.map((resultat) =>
        writeFile(join(dossier, `${resultat.cle}.json`), JSON.stringify(resultat), { mode: 0o600 }),
      ),
    );

    await scenario({ refs: refs(sha) });
    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    try {
      await vi.waitFor(
        async () => {
          expect(
            (await appels()).filter(({ outil }) => outil === 'git').length,
          ).toBeGreaterThanOrEqual(2);
          if (disque)
            expect(await lireResultat(sha, premier.cle)).toMatchObject({
              conclusion: 'success',
              invocation,
            });
        },
        { timeout: delaiObservation },
      );
    } finally {
      controleur.abort();
      await boucle;
    }
    const resultats = await verifierTete(sha);
    expect(resultats.slice(1)).toEqual(stockes.slice(1));
    if (!disque) {
      expect(resultats).toEqual(stockes);
      expect(await api.jugerTete(sha, config)).toEqual(stockes);
    }
    verifierOrdre(await appels(), disque ? [unite()] : []);
  },
  delaiTest,
);

// 77.4.5 (D77.4-ah) : un start refusé ne se masque plus derrière l'échec de l'arrêt qui suit.
it(
  'garde la raison du démarrage quand le start échoue sans InvocationID et que l’arrêt échoue aussi',
  async () => {
    // Un systemctl dédié : start et stop échouent, l'unité reste inactive et sans invocation.
    await writeFile(
      join(racine, 'systemctl'),
      `#!${process.execPath}
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(join(dirname(process.argv[1]), 'systemctl-refus.jsonl'), JSON.stringify(argv) + '\\n');
const verbe = argv.find((arg) => ['start', 'stop', 'show'].includes(arg));
if (verbe !== 'show') process.exit(1);
const etat = { ActiveState: 'inactive', SubState: 'dead', Job: '', InvocationID: '',
  Result: 'success', ExecMainCode: '0', ExecMainStatus: '0' };
const proprietes = argv.flatMap((arg, i) => {
  if (arg === '-p' || arg === '--property') return (argv[i + 1] ?? '').split(',');
  if (arg.startsWith('--property=')) return arg.slice(11).split(',');
  if (arg.startsWith('-p') && arg.length > 2) return arg.slice(2).split(',');
  return [];
});
const noms = proprietes.length ? proprietes : Object.keys(etat);
process.stdout.write(noms.map((nom) =>
  argv.includes('--value') ? (etat[nom] ?? '') + '\\n' : nom + '=' + (etat[nom] ?? '') + '\\n').join(''));
`,
      { mode: 0o700 },
    );

    // L'arrêt reste incertain : jugerJob écrit le résultat puis lève, comme avant, mais avec la
    // raison du démarrage refusé.
    await expect(api.jugerJob(sha, premier.cle, config)).rejects.toThrow(
      'Échec pendant démarrage de l’unité',
    );
    expect(await lireResultat(sha, premier.cle)).toMatchObject({
      conclusion: 'action_required',
      invocation: null,
      raison: 'Échec pendant démarrage de l’unité',
    });
    const verbes = (await readFile(join(racine, 'systemctl-refus.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((ligne) =>
        (JSON.parse(ligne) as string[]).find((arg) => ['start', 'stop', 'show'].includes(arg)),
      );
    const demarrage = verbes.indexOf('start');
    expect(demarrage).toBeGreaterThanOrEqual(0);
    // L'arrêt qui suit le start refusé a bien été tenté, et a échoué.
    expect(verbes.slice(demarrage + 1)).toContain('stop');
  },
  delaiTest,
);
