import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validerBilanDepot } from '../../ci/superviseur.js';

/*
 * Acceptation du 77.5.1 côté superviseur : la revue est calculée au bilan d'une tête, dans
 * `jugerTeteDepot`, sans changer ni l'exécution des jobs ni leur conclusion (D77.5-b), et un
 * bilan `aid-ci-bilan-depot/1` déjà sur disque ne relance aucun job (D77.5-n).
 *
 * Choix du testeur (injection) : `ConfigSuperviseur.calculerRevue?: (tete: TeteDepot,
 * signal?: AbortSignal) => Promise<RevueDepot>`. Sans injection, le superviseur appelle
 * `lireRevue` (`ci/revue-depot.ts`) sur l'URL du dépôt inscrit `tete.depot` de `config.depots`,
 * avec `config.chemin` et `config.travailDeclarations ?? tmpdir()`.
 *
 * Choix du testeur (format, D77.5-n) : la revue s'écrit à part, dans `_revue.json`, à côté de
 * `bilan.json` (`<resultats>/depots/<id>/<tête>/<empreinte>/`), en mode 600 :
 *   { schema: 'aid-ci-revue-depot/1', depot, tete, main, empreinte,
 *     chemins: string[], trop_large: boolean, illisible: boolean }
 * Le bilan garde le schéma `aid-ci-bilan-depot/1`, sans champ de revue, et la conclusion des
 * seuls jobs. Une `_revue.json` valide, de même identité et lisible, est réutilisée sans nouveau
 * calcul ; sinon la revue est (re)calculée. Un calcul qui échoue, ou qui rend une revue
 * invalide, s'écrit comme une revue illisible : jamais d'absence silencieuse, jamais `success`,
 * et `jugerTeteDepot` ne lève pas pour autant.
 */

interface RevueDepot {
  chemins: string[];
  trop_large: boolean;
  illisible: boolean;
}

interface TeteDepot {
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  jobs: readonly { nom: string; delaiMinutes: number }[];
}

interface Config {
  depot: string;
  chemin: string;
  resultats: string;
  travail: string;
  travailDeclarations?: string;
  depots?: { id: string; url: string; prefixe?: string }[];
  calculerRevue?: (tete: TeteDepot, signal?: AbortSignal) => Promise<RevueDepot>;
}

let api: {
  jugerTeteDepot: (tete: TeteDepot, config: Config, signal?: AbortSignal) => Promise<unknown[]>;
};

beforeAll(async () => {
  const moduleSuperviseur = '../../ci/superviseur.ts';
  api = await import(moduleSuperviseur);
}, 20_000);

const ID = 'depot-revue';
const TETE = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const EMPREINTE = 'c'.repeat(40);
const JOBS = [
  { nom: 'lint', delaiMinutes: 1 },
  { nom: 'test', delaiMinutes: 1 },
];

let racine: string;
let outils: string;
let config: Config;

function teteDepot(modifs: Partial<TeteDepot> = {}): TeteDepot {
  return { depot: ID, tete: TETE, main: MAIN, empreinte: EMPREINTE, jobs: JOBS, ...modifs };
}

function dossier(tete: TeteDepot): string {
  return join(config.resultats, 'depots', tete.depot, tete.tete, tete.empreinte);
}

async function ecrireResultats(tete: TeteDepot, conclusion = 'success'): Promise<void> {
  await mkdir(dossier(tete), { recursive: true, mode: 0o700 });
  for (const [i, { nom }] of tete.jobs.entries()) {
    await writeFile(
      join(dossier(tete), `${nom}.json`),
      JSON.stringify({
        schema: 'aid-ci-resultat-depot/1',
        depot: tete.depot,
        tete: tete.tete,
        main: tete.main,
        empreinte: tete.empreinte,
        job: nom,
        conclusion,
        raison: conclusion === 'success' ? 'Sortie 0' : 'Sortie 1',
        debut: `2026-12-20T10:0${i}:00.000Z`,
        fin: `2026-12-20T10:0${i}:30.000Z`,
        invocation: String(i + 1).repeat(32),
        journal: `journal de ${nom}`,
      }),
      { mode: 0o600 },
    );
  }
}

function bilanV1(tete: TeteDepot, conclusion = 'success') {
  return {
    schema: 'aid-ci-bilan-depot/1',
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
    jobs: tete.jobs.map(({ nom }) => nom),
    conclusion,
  };
}

function revueJson(tete: TeteDepot, revue: RevueDepot) {
  return {
    schema: 'aid-ci-revue-depot/1',
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
    ...revue,
  };
}

async function lireJSON(chemin: string): Promise<unknown> {
  return JSON.parse(await readFile(chemin, 'utf8'));
}

async function appelsSystemd(): Promise<string> {
  return readFile(join(outils, 'appels.log'), 'utf8');
}

const REVUE_TOUCHEE: RevueDepot = { chemins: ['conftest.py'], trop_large: false, illisible: false };
const ILLISIBLE: RevueDepot = { chemins: [], trop_large: false, illisible: true };

/** Un faux calcul de revue qui compte ses appels. */
function calculFictif(rendu: RevueDepot | (() => Promise<RevueDepot>)) {
  const appels: TeteDepot[] = [];
  const calcul = async (tete: TeteDepot) => {
    appels.push(tete);
    return typeof rendu === 'function' ? rendu() : structuredClone(rendu);
  };
  return { appels, calcul };
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-superviseur-revue-'));
  outils = join(racine, 'outils');
  await mkdir(outils);
  const gitReel = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
    timeout: 2000,
  }).trim();
  await symlink(gitReel, join(outils, 'git'));
  // Piège : tout lancement d'unité laisse une trace et échoue.
  const piege = `#!/bin/sh\necho "$0 $*" >> '${join(outils, 'appels.log')}'\nexit 1\n`;
  await writeFile(join(outils, 'systemctl'), piege, { mode: 0o700 });
  await writeFile(join(outils, 'journalctl'), piege, { mode: 0o700 });
  await writeFile(join(outils, 'appels.log'), '');
  await Promise.all([
    mkdir(join(racine, 'resultats')),
    mkdir(join(racine, 'travail')),
    mkdir(join(racine, 'travail-declarations')),
  ]);
  config = {
    depot: join(racine, 'aidboard-absent'),
    chemin: outils,
    resultats: join(racine, 'resultats'),
    travail: join(racine, 'travail'),
    travailDeclarations: join(racine, 'travail-declarations'),
  };
}, 20_000);

afterEach(async () => {
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

describe('revue calculée au bilan d’une tête (D77.5-b, D77.5-n)', { timeout: 20_000 }, () => {
  it('jobs déjà définitifs et revue non vide : aucun job relancé, _revue.json écrit, bilan inchangé', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    const { appels, calcul } = calculFictif(REVUE_TOUCHEE);
    config.calculerRevue = calcul;

    await api.jugerTeteDepot(tete, config);

    expect(await appelsSystemd()).toBe('');
    expect(appels).toHaveLength(1);
    expect(appels[0]).toMatchObject({
      depot: ID,
      tete: TETE,
      main: MAIN,
      empreinte: EMPREINTE,
    });
    // La règle ne change ni l'exécution des jobs ni leur conclusion : le bilan reste v1, vert.
    const bilan = await lireJSON(join(dossier(tete), 'bilan.json'));
    expect(bilan).toEqual(bilanV1(tete, 'success'));
    expect(validerBilanDepot(bilan)).toEqual(bilan);
    const chemin = join(dossier(tete), '_revue.json');
    expect(await lireJSON(chemin)).toEqual(revueJson(tete, REVUE_TOUCHEE));
    expect((await stat(chemin)).mode & 0o777).toBe(0o600);
  });

  it('revue vide : _revue.json écrit aussi, avec des chemins vides', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    config.calculerRevue = calculFictif({
      chemins: [],
      trop_large: false,
      illisible: false,
    }).calcul;
    await api.jugerTeteDepot(tete, config);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(
      revueJson(tete, { chemins: [], trop_large: false, illisible: false }),
    );
  });

  it('un bilan v1 déjà sur disque, sans revue : aucun job relancé, la revue est calculée (D77.5-n)', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    const bilanStocke = bilanV1(tete, 'success');
    await writeFile(join(dossier(tete), 'bilan.json'), JSON.stringify(bilanStocke), {
      mode: 0o600,
    });
    const { appels, calcul } = calculFictif(REVUE_TOUCHEE);
    config.calculerRevue = calcul;

    await api.jugerTeteDepot(tete, config);

    expect(await appelsSystemd()).toBe('');
    expect(appels).toHaveLength(1);
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanStocke);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(
      revueJson(tete, REVUE_TOUCHEE),
    );
  });

  it('une _revue.json valide de même identité est réutilisée, sans nouveau calcul', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    const stockee = revueJson(tete, REVUE_TOUCHEE);
    await writeFile(join(dossier(tete), '_revue.json'), JSON.stringify(stockee), { mode: 0o600 });
    const { appels, calcul } = calculFictif({ chemins: [], trop_large: false, illisible: false });
    config.calculerRevue = calcul;

    await api.jugerTeteDepot(tete, config);

    expect(appels).toHaveLength(0);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(stockee);
  });

  it.each([
    ['d’un autre main', (t: TeteDepot) => revueJson({ ...t, main: 'f'.repeat(40) }, REVUE_TOUCHEE)],
    [
      'd’une autre tête',
      (t: TeteDepot) => revueJson({ ...t, tete: 'e'.repeat(40) }, REVUE_TOUCHEE),
    ],
    ['à clé inconnue', (t: TeteDepot) => ({ ...revueJson(t, REVUE_TOUCHEE), motif: 'x' })],
    ['d’un autre schéma', (t: TeteDepot) => ({ ...revueJson(t, REVUE_TOUCHEE), schema: 'x/1' })],
    ['illisible en JSON', () => '{ pas du json'],
  ])('une _revue.json %s est recalculée', async (_label, fabriquer) => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    const contenu = fabriquer(tete);
    await writeFile(
      join(dossier(tete), '_revue.json'),
      typeof contenu === 'string' ? contenu : JSON.stringify(contenu),
      { mode: 0o600 },
    );
    const vide = { chemins: [], trop_large: false, illisible: false };
    const { appels, calcul } = calculFictif(vide);
    config.calculerRevue = calcul;

    await api.jugerTeteDepot(tete, config);

    expect(appels).toHaveLength(1);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, vide));
  });

  it('un calcul de revue qui échoue s’écrit comme une revue illisible, sans faire lever le jugement', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    config.calculerRevue = calculFictif(() => Promise.reject(new Error('panne'))).calcul;

    await expect(api.jugerTeteDepot(tete, config)).resolves.toBeDefined();

    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete, 'success'));
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, ILLISIBLE));
  });

  it.each([
    ['chemins non triés', { chemins: ['b', 'a'], trop_large: false, illisible: false }],
    [
      '51 chemins',
      {
        chemins: Array.from({ length: 51 }, (_, i) => `x${1000 + i}`),
        trop_large: false,
        illisible: false,
      },
    ],
    ['clé en trop', { chemins: [], trop_large: false, illisible: false, motif: 'x' }],
  ])('un calcul qui rend une revue invalide (%s) s’écrit comme illisible', async (_l, rendue) => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    config.calculerRevue = calculFictif(rendue as RevueDepot).calcul;
    await api.jugerTeteDepot(tete, config);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, ILLISIBLE));
  });
});

describe('calcul par défaut, sur le dépôt inscrit (D77.5-m)', { timeout: 30_000 }, () => {
  function git(depot: string, args: string[], entree?: string): string {
    return execFileSync('git', args, {
      cwd: depot,
      env: {
        PATH: process.env.PATH,
        HOME: racine,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      input: entree,
      encoding: 'utf8',
      timeout: 10_000,
    }).trim();
  }

  /** Un dépôt nu : main, puis une branche qui ajoute `tests/conftest.py` et du code. */
  async function creerSource(): Promise<{ url: string; main: string; tete: string }> {
    const url = join(racine, 'source.git');
    await mkdir(url);
    git(url, ['init', '--quiet', '--bare', '-b', 'main']);
    const fichier = (chemin: string, contenu: string) =>
      `M 100644 inline ${chemin}\ndata ${Buffer.byteLength(contenu)}\n${contenu}\n`;
    const commit = (ref: string, marque: number, parent: number | null, corps: string) =>
      `commit ${ref}\nmark :${marque}\ncommitter T <t@example.com> ${1_700_000_000 + marque} +0000\n` +
      `data 1\nc\n${parent === null ? '' : `from :${parent}\n`}${corps}\n`;
    git(
      url,
      ['fast-import', '--quiet'],
      commit('refs/heads/main', 1, null, fichier('README.md', '# x\n')) +
        commit('refs/heads/main', 2, 1, fichier('notes.txt', 'main avance\n')) +
        commit(
          'refs/heads/aid/essai',
          3,
          1,
          fichier('tests/conftest.py', 'import pytest\n') + fichier('src/a.ts', 'x\n'),
        ),
    );
    return {
      url,
      main: git(url, ['rev-parse', 'refs/heads/main']),
      tete: git(url, ['rev-parse', 'refs/heads/aid/essai']),
    };
  }

  it('sans injection, la revue est lue sur le dépôt inscrit de config.depots', async () => {
    const source = await creerSource();
    const tete = teteDepot({ tete: source.tete, main: source.main });
    await ecrireResultats(tete);
    config.depots = [{ id: ID, url: source.url, prefixe: 'aid/' }];

    await api.jugerTeteDepot(tete, config);

    expect(await appelsSystemd()).toBe('');
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete, 'success'));
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(
      revueJson(tete, { chemins: ['tests/conftest.py'], trop_large: false, illisible: false }),
    );
  });

  it('sans injection, un dépôt absent de config.depots donne une revue illisible', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    config.depots = [];

    await api.jugerTeteDepot(tete, config);

    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, ILLISIBLE));
  });
});
