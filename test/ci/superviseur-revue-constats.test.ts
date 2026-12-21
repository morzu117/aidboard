import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Acceptation du 77.5.1, seconde passe : les constats de Codex côté superviseur (§10 du brief).
 * Même montage que `superviseur-revue.test.ts` : tout lancement d'unité (`systemctl`,
 * `journalctl`) laisse une trace et échoue, et le calcul de la revue est injecté par
 * `ConfigSuperviseur.calculerRevue`.
 *
 * D77.5-q : la revue s'écrit dans `_revue.json`. Un job nommé `revue` garde son résultat dans
 * `revue.json`, jamais écrasé, et n'est jamais relancé.
 *
 * D77.5-u : un échec d'écriture de `_revue.json` ne lève pas hors de `jugerTeteDepot`, n'arrête
 * ni le tour ni les autres dépôts, laisse un avertissement à texte fixe, et la revue est retentée
 * au jugement suivant sans relancer de job.
 * Choix du testeur : l'écriture est rendue impossible par un répertoire nommé `_revue.json`, et
 * aussi par un répertoire nommé `revue.json`, pour que le cas ne dépende pas du nom retenu par le
 * code testé. « Texte fixe » : l'avertissement ne porte aucun chemin du disque. « Jugement
 * suivant » : un nouvel appel de `jugerTeteDepot` sur la même tête. « Le tour continue » : la
 * boucle `superviser` juge un second dépôt inscrit après le premier, puis s'arrête sans erreur.
 *
 * D77.5-v (révisé par l'orchestrateur, §10 du brief) : l'absence de revue ne relance jamais de
 * job (D77.5-n, couvert par `superviseur-revue.test.ts`) ; un résultat individuel manquant ou
 * illisible garde la règle M3 du 77.4.3b (le job est relancé), couverte par le cas 17 de
 * `superviseur-depots.test.ts`. Aucun cas dédié ici.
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
  seuilDisque?: number;
  placeLibre?: (dossier: string) => number | Promise<number>;
  intervalleMs?: number;
  delaiReessaiDisqueMs?: number;
  sondageMs?: number;
  margeDelaiMs?: number;
}

let api: {
  jugerTeteDepot: (tete: TeteDepot, config: Config, signal?: AbortSignal) => Promise<unknown[]>;
  superviser: (config: Config, signal: AbortSignal) => Promise<void>;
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

const VIDE: RevueDepot = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE: RevueDepot = { chemins: ['conftest.py'], trop_large: false, illisible: false };

let racine: string;
let outils: string;
let config: Config;

function teteDepot(modifs: Partial<TeteDepot> = {}): TeteDepot {
  return { depot: ID, tete: TETE, main: MAIN, empreinte: EMPREINTE, jobs: JOBS, ...modifs };
}

function dossier(tete: TeteDepot): string {
  return join(config.resultats, 'depots', tete.depot, tete.tete, tete.empreinte);
}

function resultat(tete: TeteDepot, nom: string, i: number) {
  return {
    schema: 'aid-ci-resultat-depot/1',
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
    job: nom,
    conclusion: 'success',
    raison: 'Sortie 0',
    debut: `2026-12-20T10:0${i}:00.000Z`,
    fin: `2026-12-20T10:0${i}:30.000Z`,
    invocation: String(i + 1).repeat(32),
    journal: `journal de ${nom}`,
  };
}

async function ecrireResultats(tete: TeteDepot, sauf: string[] = []): Promise<void> {
  await mkdir(dossier(tete), { recursive: true, mode: 0o700 });
  for (const [i, { nom }] of tete.jobs.entries()) {
    if (sauf.includes(nom)) continue;
    await writeFile(join(dossier(tete), `${nom}.json`), JSON.stringify(resultat(tete, nom, i)), {
      mode: 0o600,
    });
  }
}

function bilanV1(tete: TeteDepot) {
  return {
    schema: 'aid-ci-bilan-depot/1',
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
    jobs: tete.jobs.map(({ nom }) => nom),
    conclusion: 'success',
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

function calculFictif(rendu: RevueDepot) {
  const appels: TeteDepot[] = [];
  const calcul = async (tete: TeteDepot) => {
    appels.push(tete);
    return structuredClone(rendu);
  };
  return { appels, calcul };
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-superviseur-constats-'));
  outils = join(racine, 'outils');
  await mkdir(outils);
  const gitReel = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
    timeout: 2000,
  }).trim();
  await symlink(gitReel, join(outils, 'git'));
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
  vi.restoreAllMocks();
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

describe('un job nommé revue (D77.5-q)', { timeout: 20_000 }, () => {
  it('son résultat revue.json n’est pas écrasé, aucun job relancé, la revue va dans _revue.json', async () => {
    const tete = teteDepot({
      jobs: [
        { nom: 'lint', delaiMinutes: 1 },
        { nom: 'revue', delaiMinutes: 1 },
      ],
    });
    await ecrireResultats(tete);
    const resultatRevue = await readFile(join(dossier(tete), 'revue.json'), 'utf8');
    const { appels, calcul } = calculFictif(TOUCHEE);
    config.calculerRevue = calcul;

    await api.jugerTeteDepot(tete, config);
    await api.jugerTeteDepot(tete, config);

    expect(await appelsSystemd()).toBe('');
    expect(await readFile(join(dossier(tete), 'revue.json'), 'utf8')).toBe(resultatRevue);
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete));
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, TOUCHEE));
    // La revue écrite au premier jugement est réutilisée au second.
    expect(appels).toHaveLength(1);
  });
});

describe('_revue.json impossible à écrire (D77.5-u)', { timeout: 20_000 }, () => {
  async function bloquerEcriture(tete: TeteDepot): Promise<void> {
    await mkdir(join(dossier(tete), '_revue.json'), { recursive: true });
    await mkdir(join(dossier(tete), 'revue.json'), { recursive: true });
  }

  it('jugerTeteDepot ne lève pas, avertit à texte fixe, puis retente au jugement suivant sans relancer de job', async () => {
    const tete = teteDepot();
    await ecrireResultats(tete);
    await bloquerEcriture(tete);
    const avertissements = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { appels, calcul } = calculFictif(TOUCHEE);
    config.calculerRevue = calcul;

    await expect(api.jugerTeteDepot(tete, config)).resolves.toBeDefined();

    expect(await appelsSystemd()).toBe('');
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete));
    // Le fichier manque : rien ne peut être publié pour cette identité.
    expect((await stat(join(dossier(tete), '_revue.json'))).isDirectory()).toBe(true);
    expect(avertissements).toHaveBeenCalled();
    for (const appel of avertissements.mock.calls) {
      expect(appel.map(String).join(' ')).not.toContain(racine);
    }

    await rm(join(dossier(tete), '_revue.json'), { recursive: true });
    await rm(join(dossier(tete), 'revue.json'), { recursive: true });
    await api.jugerTeteDepot(tete, config);

    expect(await appelsSystemd()).toBe('');
    expect(appels).toHaveLength(2);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, TOUCHEE));
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete));
  });

  it('dans la boucle superviser, le dépôt suivant est jugé et la boucle s’arrête sans erreur', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const gitSource = (depot: string, args: string[], entree?: string) =>
      execFileSync('git', args, {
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
    const declaration = JSON.stringify({
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'lint', image: 'node22', etapes: ['echo un'], delaiMinutes: 1 }],
    });
    const fichier = (chemin: string, contenu: string) =>
      `M 100644 inline ${chemin}\ndata ${Buffer.byteLength(contenu)}\n${contenu}\n`;
    const commit = (ref: string, marque: number, parent: number | null, corps: string) =>
      `commit ${ref}\nmark :${marque}\ncommitter T <t@example.com> ${1_700_000_000 + marque} +0000\n` +
      `data 1\nc\n${parent === null ? '' : `from :${parent}\n`}${corps}\n`;

    /** Un dépôt inscrit : main déclare un job `lint`, la branche `aid/essai` le précède. */
    async function inscrire(id: string): Promise<TeteDepot> {
      const url = join(racine, `${id}.git`);
      await mkdir(url);
      gitSource(url, ['init', '--quiet', '--bare', '-b', 'main']);
      gitSource(
        url,
        ['fast-import', '--quiet'],
        commit('refs/heads/main', 1, null, fichier('.aid/ci.json', declaration)) +
          commit('refs/heads/aid/essai', 2, 1, fichier(`${id}.txt`, `${id}\n`)),
      );
      const ligne = gitSource(url, ['ls-tree', 'refs/heads/main', '--', '.aid/ci.json']);
      const tete = teteDepot({
        depot: id,
        tete: gitSource(url, ['rev-parse', 'refs/heads/aid/essai']),
        main: gitSource(url, ['rev-parse', 'refs/heads/main']),
        empreinte: /^100644 blob ([0-9a-f]{40})\t/.exec(ligne)![1]!,
        jobs: [{ nom: 'lint', delaiMinutes: 1 }],
      });
      config.depots = [...(config.depots ?? []), { id, url, prefixe: 'aid/' }];
      // Résultats déjà définitifs : aucun job n'a à être lancé.
      await ecrireResultats(tete);
      return tete;
    }

    const aidboard = join(racine, 'aidboard.git');
    await mkdir(aidboard);
    gitSource(aidboard, ['init', '--quiet', '--bare']);
    Object.assign(config, {
      depot: aidboard,
      seuilDisque: 15e9,
      placeLibre: () => 15e9,
      intervalleMs: 120,
      sondageMs: 20,
      margeDelaiMs: 1000,
      calculerRevue: calculFictif(VIDE).calcul,
    });
    const premier = await inscrire('depot-premier');
    const second = await inscrire('depot-second');
    await bloquerEcriture(premier);

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    let finie = false;
    void boucle.then(
      () => (finie = true),
      () => (finie = true),
    );
    const fin = Date.now() + 10_000;
    try {
      while (!finie && Date.now() < fin) {
        const ecrite = await lireJSON(join(dossier(second), '_revue.json')).catch(() => null);
        if (ecrite) break;
        await attendre(50);
      }
    } finally {
      controleur.abort();
    }
    await expect(boucle).resolves.toBeUndefined();

    expect(await appelsSystemd()).toBe('');
    expect(await lireJSON(join(dossier(premier), 'bilan.json'))).toEqual(bilanV1(premier));
    expect((await stat(join(dossier(premier), '_revue.json'))).isDirectory()).toBe(true);
    expect(await lireJSON(join(dossier(second), 'bilan.json'))).toEqual(bilanV1(second));
    expect(await lireJSON(join(dossier(second), '_revue.json'))).toEqual(revueJson(second, VIDE));
  });
});

/*
 * D77.5-x (§11 du brief, constat 2 de la passe 2) : pas de famine. Une tête reportée après un
 * échec d'écriture de la revue repasse derrière les candidats déjà en attente quand son délai
 * expire (son ancienneté d'ordonnancement est remise à l'instant du report).
 * Choix du testeur : deux dépôts inscrits ; l'écriture de la revue du premier échoue à chaque
 * jugement (répertoires `_revue.json` et `revue.json`) ; `delaiReessaiDisqueMs` (20 ms) est
 * inférieur à `intervalleMs` (120 ms), donc la tête reportée est de nouveau éligible à chaque
 * découverte. La branche `aid/essai` du second dépôt n'apparaît qu'après le premier jugement du
 * premier (elle est plus récente que lui). Attendu : en quelques cycles (au plus 8 s, soit
 * plusieurs dizaines d'intervalles), la tête du second dépôt est jugée (bilan et `_revue.json`
 * écrits), sans aucun job lancé.
 */
describe('report après échec d’écriture, sans famine (D77.5-x)', { timeout: 20_000 }, () => {
  it('panne persistante sur une tête, délai de reprise inférieur à l’intervalle : la tête plus récente est jugée', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const gitSource = (depot: string, args: string[], entree?: string) =>
      execFileSync('git', args, {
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
    const declaration = JSON.stringify({
      schema: 'aid-ci-declaration/1',
      jobs: [{ nom: 'lint', image: 'node22', etapes: ['echo un'], delaiMinutes: 1 }],
    });
    const fichier = (chemin: string, contenu: string) =>
      `M 100644 inline ${chemin}\ndata ${Buffer.byteLength(contenu)}\n${contenu}\n`;
    const commit = (ref: string, marque: number, parent: number | null, corps: string) =>
      `commit ${ref}\nmark :${marque}\ncommitter T <t@example.com> ${1_700_000_000 + marque} +0000\n` +
      `data 1\nc\n${parent === null ? '' : `from :${parent}\n`}${corps}\n`;

    /**
     * Un dépôt inscrit : main déclare un job `lint` ; la branche de travail est créée sous
     * `aid/essai` (visible) ou sous `attente/essai` (hors préfixe, invisible jusqu'à `montrer`).
     */
    async function inscrire(id: string, visible: boolean) {
      const url = join(racine, `${id}.git`);
      await mkdir(url);
      gitSource(url, ['init', '--quiet', '--bare', '-b', 'main']);
      const branche = visible ? 'refs/heads/aid/essai' : 'refs/heads/attente/essai';
      gitSource(
        url,
        ['fast-import', '--quiet'],
        commit('refs/heads/main', 1, null, fichier('.aid/ci.json', declaration)) +
          commit(branche, 2, 1, fichier(`${id}.txt`, `${id}\n`)),
      );
      const ligne = gitSource(url, ['ls-tree', 'refs/heads/main', '--', '.aid/ci.json']);
      const tete = teteDepot({
        depot: id,
        tete: gitSource(url, ['rev-parse', branche]),
        main: gitSource(url, ['rev-parse', 'refs/heads/main']),
        empreinte: /^100644 blob ([0-9a-f]{40})\t/.exec(ligne)![1]!,
        jobs: [{ nom: 'lint', delaiMinutes: 1 }],
      });
      config.depots = [...(config.depots ?? []), { id, url, prefixe: 'aid/' }];
      // Résultats déjà définitifs : aucun job n'a à être lancé.
      await ecrireResultats(tete);
      const montrer = () => gitSource(url, ['update-ref', 'refs/heads/aid/essai', tete.tete]);
      return { tete, montrer };
    }

    const aidboard = join(racine, 'aidboard.git');
    await mkdir(aidboard);
    gitSource(aidboard, ['init', '--quiet', '--bare']);
    const { appels, calcul } = calculFictif(VIDE);
    Object.assign(config, {
      depot: aidboard,
      seuilDisque: 15e9,
      placeLibre: () => 15e9,
      intervalleMs: 120,
      delaiReessaiDisqueMs: 20,
      sondageMs: 20,
      margeDelaiMs: 1000,
      calculerRevue: calcul,
    });
    const { tete: premier } = await inscrire('depot-premier', true);
    const { tete: second, montrer } = await inscrire('depot-second', false);
    await mkdir(join(dossier(premier), '_revue.json'), { recursive: true });
    await mkdir(join(dossier(premier), 'revue.json'), { recursive: true });

    const controleur = new AbortController();
    const boucle = api.superviser(config, controleur.signal);
    let finie = false;
    void boucle.then(
      () => (finie = true),
      () => (finie = true),
    );
    const fin = Date.now() + 8_000;
    try {
      // Le premier a été jugé une fois (bilan écrit, revue en échec) : la seconde tête paraît.
      while (!finie && Date.now() < fin) {
        if (appels.some(({ depot }) => depot === premier.depot)) break;
        await attendre(20);
      }
      montrer();
      while (!finie && Date.now() < fin) {
        const ecrite = await lireJSON(join(dossier(second), '_revue.json')).catch(() => null);
        if (ecrite) break;
        await attendre(50);
      }
    } finally {
      controleur.abort();
    }
    await expect(boucle).resolves.toBeUndefined();

    expect(await appelsSystemd()).toBe('');
    expect(appels.some(({ depot }) => depot === premier.depot)).toBe(true);
    expect((await stat(join(dossier(premier), '_revue.json'))).isDirectory()).toBe(true);
    expect(await lireJSON(join(dossier(second), 'bilan.json'))).toEqual(bilanV1(second));
    expect(await lireJSON(join(dossier(second), '_revue.json'))).toEqual(revueJson(second, VIDE));
  });
});
