import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nomInstanceDepot, nomUniteDepot } from '../../ci/instance.js';
import { validerResultatDepot } from '../../ci/resultat-depot.js';
import { validerVerdictDepot } from '../../ci/verdict-depot-schema.js';

/*
 * Acceptation du 77.5.1, quatrième passe : D77.5-aa (§12 du brief, constat 2 de la passe 3 de
 * Codex). Un bilan `aid-ci-bilan-depot/1` valide est COMPLET quand ses jobs sont exactement ceux
 * de la déclaration, que chaque résultat est présent, valide, définitif et porte le dépôt, la
 * tête, l'empreinte, le job ET le `main` du bilan, et que sa conclusion concorde avec eux. Un
 * bilan complet est final à tout nouveau jugement : aucun job relancé quel que soit le `main`
 * courant, le bilan garde son `main`, et la revue manquante se calcule contre CE `main`. Un bilan
 * incomplet suit D77.5-w (jamais deux `main` mélangés) et la règle M3.
 *
 * Montage : une boucle `superviser` NEUVE (redémarrage) sur un vrai dépôt inscrit, nu, construit
 * par `git fast-import` :
 *
 *   :1  main        `.aid/ci.json` (jobs `lint` et `test`) et README.md
 *   :2  aid/essai   ajoute `conftest.py` (parent :1)
 *   :3  aid/essai   ajoute `fonction.txt` (parent :2)            → la tête T
 *   :4  main        ajoute `notes.txt` (parent :1)               → M1
 *   :5  main        fusionne :2 dans :4 (parents :4 et :2)       → M2, `.aid/ci.json` inchangé
 *
 * L'empreinte est donc la même sous M1 et sous M2. `merge-base(M1, T)` = :1, la revue contre M1
 * contient `conftest.py` ; `merge-base(M2, T)` = :2, la revue contre M2 est vide. Le chemin
 * `conftest.py`, touché par la branche avant que M2 ne l'absorbe, prouve contre quelle base de
 * fusion la revue a été calculée (choix du testeur : c'est le sens le plus probant, la revue
 * attendue sous M1 est non vide et change la conclusion publiée en `action_required`).
 *
 * Faux systemd (choix du testeur, repris de `superviseur-publieur-revue-constats.test.ts`) :
 * `systemctl start` réussit et `show` rend une invocation neuve terminée en succès ; chaque
 * appel est consigné dans `appels.log`, un job relancé s'y lit par `start -- <unité>`. `git` est
 * le vrai git, par lien dans le dossier d'outils.
 *
 * Choix du testeur :
 * - « Bilan inchangé » : `bilan.json` relu est égal, champ pour champ, au bilan M1 écrit avant
 *   le démarrage (une réécriture identique est admise).
 * - Le premier cas laisse le calcul de revue par défaut (`lireRevue` sur le dépôt inscrit) :
 *   c'est lui qui prouve la base de fusion. Le second injecte `calculerRevue` pour compter les
 *   calculs.
 * - « Aucun recalcul » (second cas) : aucun appel de `calculerRevue` pour la tête T, et
 *   `_revue.json` relue égale à celle écrite avant le démarrage. Pour savoir que T a bien été
 *   examinée, une branche témoin `aid/zz-temoin` (tête de M2, résultats déjà sur disque, aucun
 *   job à lancer) est découverte au même tour ; à ancienneté égale la file départage par fil,
 *   `depot-a:aid/essai` passe avant `depot-a:aid/zz-temoin`, donc l'écriture de la revue du
 *   témoin prouve que T a été jugée avant.
 * - Témoins de bilans incomplets (verts avant et après la correction) : job manquant, résultat
 *   d'un autre `main` (ni M1 ni M2), conclusion qui contredit un résultat, et jobs du bilan
 *   différents de la déclaration. Chacun est jugé sous le `main` courant M2 (D77.5-w) : les deux
 *   jobs sont relancés sous M2, bilan, résultats et revue portent M2, et la revue, calculée par
 *   défaut contre M2, est vide.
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
  sondageMs?: number;
  margeDelaiMs?: number;
}

interface ConfigPublieur {
  api: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  depots: { id: string; nomDepot: string }[];
  maintenant?: () => number;
}

let superviseur: { superviser: (config: Config, signal: AbortSignal) => Promise<void> };
let publieur: { publierDepots(config: ConfigPublieur, signal?: AbortSignal): Promise<number> };

const ID = 'depot-a';
const NOM = 'exemple/depot-a';
const AUTRE_MAIN = 'e'.repeat(40);
const JOBS = [
  { nom: 'lint', delaiMinutes: 1 },
  { nom: 'test', delaiMinutes: 1 },
];
const DEBUT = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const INVOCATION_NEUVE = '9'.repeat(32);

const VIDE: RevueDepot = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE: RevueDepot = { chemins: ['conftest.py'], trop_large: false, illisible: false };

let racine: string;
let outils: string;
let serveur: Server;
let pem: string;
let blobs: string[];
let config: Config;
let configPublieur: ConfigPublieur;

beforeAll(async () => {
  const moduleSuperviseur = '../../ci/superviseur.ts';
  const modulePublieur = '../../ci/publieur-depots.ts';
  superviseur = await import(moduleSuperviseur);
  publieur = await import(modulePublieur);
  pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}, 20_000);

function gitSource(depot: string, args: string[], entree?: string): string {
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

const DECLARATION = JSON.stringify({
  schema: 'aid-ci-declaration/1',
  jobs: [
    { nom: 'lint', image: 'node22', etapes: ['echo lint'], delaiMinutes: 1 },
    { nom: 'test', image: 'node22', etapes: ['echo test'], delaiMinutes: 1 },
  ],
});

const fichier = (chemin: string, contenu: string) =>
  `M 100644 inline ${chemin}\ndata ${Buffer.byteLength(contenu)}\n${contenu}\n`;

function commit(
  ref: string,
  marque: number,
  parent: number | null,
  corps: string,
  fusion?: number,
): string {
  return (
    `commit ${ref}\nmark :${marque}\ncommitter T <t@example.com> ${1_700_000_000 + marque} +0000\n` +
    `data 1\nc\n${parent === null ? '' : `from :${parent}\n`}` +
    `${fusion === undefined ? '' : `merge :${fusion}\n`}${corps}\n`
  );
}

interface Fixture {
  sousM1: TeteDepot;
  sousM2: TeteDepot;
  temoin?: TeteDepot;
}

/** Le dépôt inscrit décrit en tête de fichier ; `temoin` ajoute la branche `aid/zz-temoin`. */
async function inscrire(temoin = false): Promise<Fixture> {
  const url = join(racine, `${ID}.git`);
  await mkdir(url);
  gitSource(url, ['init', '--quiet', '--bare', '-b', 'main']);
  gitSource(
    url,
    ['fast-import', '--quiet'],
    commit(
      'refs/heads/main',
      1,
      null,
      fichier('.aid/ci.json', DECLARATION) + fichier('README.md', '# depot\n'),
    ) +
      commit('refs/heads/aid/essai', 2, 1, fichier('conftest.py', 'import pytest\n')) +
      commit('refs/heads/aid/essai', 3, 2, fichier('fonction.txt', 'fonction\n')) +
      commit('refs/heads/main', 4, 1, fichier('notes.txt', 'main avance\n')) +
      commit('refs/heads/main', 5, 4, fichier('conftest.py', 'import pytest\n'), 2) +
      (temoin ? commit('refs/heads/aid/zz-temoin', 6, 5, fichier('temoin.txt', 'temoin\n')) : ''),
  );
  const m1 = gitSource(url, ['rev-parse', 'refs/heads/main^1']);
  const m2 = gitSource(url, ['rev-parse', 'refs/heads/main']);
  const empreinte = (ref: string) =>
    /^100644 blob ([0-9a-f]{40})\t/.exec(
      gitSource(url, ['ls-tree', ref, '--', '.aid/ci.json']),
    )![1]!;
  // À empreinte constante : M2 ne change pas la déclaration.
  expect(empreinte(m1)).toBe(empreinte(m2));
  // M1 n'est plus le main du dépôt inscrit.
  expect(m1).not.toBe(m2);
  const tete = gitSource(url, ['rev-parse', 'refs/heads/aid/essai']);
  const base = { depot: ID, tete, empreinte: empreinte(m2), jobs: JOBS };
  config.depots = [{ id: ID, url, prefixe: 'aid/' }];
  return {
    sousM1: { ...base, main: m1 },
    sousM2: { ...base, main: m2 },
    temoin: temoin
      ? { ...base, tete: gitSource(url, ['rev-parse', 'refs/heads/aid/zz-temoin']), main: m2 }
      : undefined,
  };
}

function dossier(tete: TeteDepot): string {
  return join(config.resultats, 'depots', tete.depot, tete.tete, tete.empreinte);
}

function resultat(tete: TeteDepot, nom: string, i: number, modifs: Record<string, unknown> = {}) {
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
    ...modifs,
  };
}

async function ecrireJSON(chemin: string, contenu: unknown): Promise<void> {
  await writeFile(chemin, JSON.stringify(contenu), { mode: 0o600 });
}

async function ecrireResultats(
  tete: TeteDepot,
  modifs: Record<string, Record<string, unknown> | null> = {},
): Promise<void> {
  await mkdir(dossier(tete), { recursive: true, mode: 0o700 });
  for (const [i, { nom }] of tete.jobs.entries()) {
    const modif = modifs[nom];
    if (modif === null) continue;
    await ecrireJSON(join(dossier(tete), `${nom}.json`), resultat(tete, nom, i, modif));
  }
}

function bilanV1(tete: TeteDepot, modifs: Record<string, unknown> = {}) {
  return {
    schema: 'aid-ci-bilan-depot/1',
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
    jobs: tete.jobs.map(({ nom }) => nom),
    conclusion: 'success',
    ...modifs,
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

async function demarrees(): Promise<string[]> {
  return (await readFile(join(outils, 'appels.log'), 'utf8'))
    .split('\n')
    .filter((ligne) => /^systemctl .*\bstart\b/.test(ligne));
}

function unite(tete: TeteDepot, job: string): string {
  return nomUniteDepot(
    nomInstanceDepot({ depot: tete.depot, tete: tete.tete, main: tete.main, job }),
  );
}

function calculFictif(rendu: RevueDepot) {
  const appels: TeteDepot[] = [];
  const calcul = async (tete: TeteDepot) => {
    appels.push(tete);
    return structuredClone(rendu);
  };
  return { appels, calcul };
}

/** Lance une boucle neuve, attend `condition` (au plus 10 s), puis l'arrête sans erreur. */
async function redemarrer(condition: () => Promise<boolean>): Promise<void> {
  const controleur = new AbortController();
  const boucle = superviseur.superviser(config, controleur.signal);
  let finie = false;
  void boucle.then(
    () => (finie = true),
    () => (finie = true),
  );
  const fin = Date.now() + 10_000;
  try {
    while (!finie && Date.now() < fin) {
      if (await condition().catch(() => false)) break;
      await attendre(50);
    }
  } finally {
    controleur.abort();
  }
  await expect(boucle).resolves.toBeUndefined();
}

/** Un faux systemd : une unité démarrée finit aussitôt en succès, sous une invocation neuve. */
function scriptFauxSystemd(): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');
const outil = basename(process.argv[1]);
const dossier = dirname(process.argv[1]);
const argv = process.argv.slice(2);
fs.appendFileSync(join(dossier, 'appels.log'), outil + ' ' + argv.join(' ') + '\\n');
if (outil === 'journalctl') {
  process.stdout.write('journal du job relancé\\n');
} else {
  const verbe = argv.find((arg) => ['start', 'stop', 'show'].includes(arg));
  const unite = argv[argv.length - 1];
  const marque = join(dossier, 'lancee-' + unite);
  if (verbe === 'stop') {
    fs.rmSync(marque, { force: true });
  } else if (verbe === 'start') {
    fs.writeFileSync(marque, '');
  } else if (verbe === 'show') {
    const lancee = fs.existsSync(marque);
    const etat = lancee
      ? { InvocationID: '${INVOCATION_NEUVE}', ActiveState: 'active', SubState: 'exited',
          Result: 'success', ExecMainCode: '1', ExecMainStatus: '0' }
      : { InvocationID: '${'8'.repeat(32)}', ActiveState: 'inactive', SubState: 'dead',
          Result: 'success', ExecMainCode: '1', ExecMainStatus: '0' };
    process.stdout.write(Object.entries(etat).map(([n, v]) => n + '=' + v + '\\n').join(''));
  } else {
    process.exitCode = 2;
  }
}
`;
}

async function ouvrirServeur(): Promise<string> {
  let compteur = 0;
  serveur = createServer((req, res) => {
    void (async () => {
      let texte = '';
      for await (const morceau of req) texte += String(morceau);
      const corps = (texte ? JSON.parse(texte) : {}) as Record<string, unknown>;
      const url = req.url ?? '';
      let statut = 404;
      let reponse: unknown = {};
      if (req.method === 'POST' && url === '/app/installations/23/access_tokens') {
        statut = 201;
        reponse = {
          token: `ghs_${randomBytes(20).toString('hex')}`,
          expires_at: iso(DEBUT + 3_600_000),
        };
      } else if (url.startsWith(`/repos/${NOM}/git/`)) {
        statut = req.method === 'POST' ? 201 : 200;
        if (url.endsWith('/blobs')) blobs.push(String(corps.content));
        reponse = { sha: `objet-${++compteur}`, ref: corps.ref, object: { sha: corps.sha } };
      }
      res.statusCode = statut;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reponse));
    })().catch(() => {
      res.statusCode = 400;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const adresse = serveur.address();
  if (!adresse || typeof adresse === 'string') throw new Error('adresse absente');
  return `http://127.0.0.1:${adresse.port}`;
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-bilan-complet-'));
  outils = join(racine, 'outils');
  await mkdir(outils);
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
    writeFile(join(outils, 'appels.log'), ''),
    mkdir(join(racine, 'resultats')),
    mkdir(join(racine, 'travail')),
    mkdir(join(racine, 'travail-declarations')),
  ]);
  const aidboard = join(racine, 'aidboard.git');
  await mkdir(aidboard);
  gitSource(aidboard, ['init', '--quiet', '--bare']);
  config = {
    depot: aidboard,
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
  blobs = [];
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  configPublieur = {
    api: await ouvrirServeur(),
    appId: 17,
    installationId: 23,
    cle,
    resultats: join(racine, 'resultats'),
    depots: [{ id: ID, nomDepot: NOM }],
    maintenant: () => DEBUT,
  };
}, 20_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => {
    serveur.close(() => resolve());
    serveur.closeAllConnections();
  });
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

describe('bilan complet sous M1, redémarrage sous M2 (D77.5-aa)', { timeout: 30_000 }, () => {
  it('revue manquante : aucun job relancé, bilan M1 inchangé, revue calculée contre la base de fusion de M1, verdict M1 publié', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { sousM1 } = await inscrire();
    await ecrireResultats(sousM1);
    await ecrireJSON(join(dossier(sousM1), 'bilan.json'), bilanV1(sousM1));

    await redemarrer(async () => Boolean(await lireJSON(join(dossier(sousM1), '_revue.json'))));

    expect(await demarrees()).toEqual([]);
    expect(await lireJSON(join(dossier(sousM1), 'bilan.json'))).toEqual(bilanV1(sousM1));
    for (const [i, { nom }] of JOBS.entries()) {
      expect(await lireJSON(join(dossier(sousM1), `${nom}.json`))).toEqual(
        resultat(sousM1, nom, i),
      );
    }
    // Contre merge-base(M1, T) : `conftest.py`, absorbé par M2, figure dans la revue.
    expect(await lireJSON(join(dossier(sousM1), '_revue.json'))).toEqual(
      revueJson(sousM1, TOUCHEE),
    );

    expect(await publieur.publierDepots(configPublieur)).toBe(1);
    expect(blobs).toHaveLength(1);
    const verdict = JSON.parse(blobs[0]!) as Record<string, unknown>;
    expect(verdict).toMatchObject({
      schema: 'aid-ci-verdict/2',
      depot: ID,
      tete: sousM1.tete,
      main: sousM1.main,
      empreinte: sousM1.empreinte,
      conclusion: 'action_required',
      revue: TOUCHEE,
    });
    expect(verdict.jobs).toEqual([
      expect.objectContaining({
        nom: 'lint',
        unite: unite(sousM1, 'lint'),
        invocation: '1'.repeat(32),
      }),
      expect.objectContaining({
        nom: 'test',
        unite: unite(sousM1, 'test'),
        invocation: '2'.repeat(32),
      }),
    ]);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
  });

  it('revue présente : aucun job relancé, aucun recalcul de la revue, bilan et revue M1 inchangés', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { sousM1, temoin } = await inscrire(true);
    await ecrireResultats(sousM1);
    await ecrireJSON(join(dossier(sousM1), 'bilan.json'), bilanV1(sousM1));
    await ecrireJSON(join(dossier(sousM1), '_revue.json'), revueJson(sousM1, TOUCHEE));
    // Le témoin : résultats déjà définitifs sous M2, aucun job à lancer, ni bilan ni revue.
    await ecrireResultats(temoin!);
    const { appels, calcul } = calculFictif(VIDE);
    config.calculerRevue = calcul;

    await redemarrer(async () => Boolean(await lireJSON(join(dossier(temoin!), '_revue.json'))));

    expect(await demarrees()).toEqual([]);
    expect(appels.filter(({ tete }) => tete === sousM1.tete)).toEqual([]);
    expect(appels.map(({ tete }) => tete)).toEqual([temoin!.tete]);
    expect(await lireJSON(join(dossier(sousM1), 'bilan.json'))).toEqual(bilanV1(sousM1));
    expect(await lireJSON(join(dossier(sousM1), '_revue.json'))).toEqual(
      revueJson(sousM1, TOUCHEE),
    );
    expect(await lireJSON(join(dossier(temoin!), '_revue.json'))).toEqual(revueJson(temoin!, VIDE));
  });
});

/*
 * Témoins : un bilan incomplet n'est pas final. Il est jugé sous le main courant M2 et aucun
 * résultat de M1 n'y entre (D77.5-w, règle M3) : les deux jobs sont relancés sous M2.
 */
describe(
  'bilan incomplet sous M1, redémarrage sous M2 (témoins D77.5-aa)',
  { timeout: 30_000 },
  () => {
    const incomplets: {
      nom: string;
      resultats: Record<string, Record<string, unknown> | null>;
      bilan: Record<string, unknown>;
    }[] = [
      { nom: 'un job sans résultat', resultats: { test: null }, bilan: {} },
      { nom: 'un résultat d’un autre main', resultats: { test: { main: AUTRE_MAIN } }, bilan: {} },
      {
        nom: 'une conclusion qui contredit un résultat',
        resultats: { test: { conclusion: 'failure', raison: 'Sortie 1' } },
        bilan: {},
      },
      { nom: 'des jobs différents de la déclaration', resultats: {}, bilan: { jobs: ['lint'] } },
    ];

    it.each(incomplets)(
      '$nom : jobs relancés sous M2, bilan, résultats et revue M2',
      async (cas) => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { sousM1, sousM2 } = await inscrire();
        await ecrireResultats(sousM1, cas.resultats);
        await ecrireJSON(join(dossier(sousM1), 'bilan.json'), bilanV1(sousM1, cas.bilan));

        await redemarrer(async () => {
          const revue = (await lireJSON(join(dossier(sousM2), '_revue.json'))) as { main?: string };
          return revue.main === sousM2.main;
        });

        const lancees = await demarrees();
        for (const { nom } of JOBS) {
          expect(lancees.some((ligne) => ligne.includes(`-- ${unite(sousM2, nom)}`))).toBe(true);
          expect(lancees.some((ligne) => ligne.includes(unite(sousM1, nom)))).toBe(false);
          const stocke = validerResultatDepot(await lireJSON(join(dossier(sousM2), `${nom}.json`)));
          expect(stocke).toMatchObject({ main: sousM2.main, invocation: INVOCATION_NEUVE });
        }
        expect(await lireJSON(join(dossier(sousM2), 'bilan.json'))).toEqual(bilanV1(sousM2));
        // Contre merge-base(M2, T) : `conftest.py` est déjà dans M2, la revue est vide.
        expect(await lireJSON(join(dossier(sousM2), '_revue.json'))).toEqual(
          revueJson(sousM2, VIDE),
        );
      },
    );
  },
);
