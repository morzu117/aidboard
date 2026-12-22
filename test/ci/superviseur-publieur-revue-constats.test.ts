import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nomInstanceDepot, nomUniteDepot } from '../../ci/instance.js';
import { validerResultatDepot } from '../../ci/resultat-depot.js';
import { validerVerdictDepot } from '../../ci/verdict-depot-schema.js';

/*
 * Acceptation du 77.5.1, troisième passe : les constats 1 et 3 de la passe 2 de Codex (§11 du
 * brief), du jugement d'une tête par le superviseur jusqu'à la publication par le publieur.
 * Les deux modules sont appelés directement : `jugerTeteDepot`, puis `publierDepots` vers le
 * même faux serveur GitHub que `publieur-depots-revue-constats.test.ts`. Le calcul de la revue
 * est injecté par `ConfigSuperviseur.calculerRevue`.
 *
 * Faux systemd (choix du testeur) : `systemctl start` d'une unité réussit et son `show` rend
 * une invocation neuve terminée en succès (`active`/`exited`, sortie 0) ; `stop` la remet à
 * l'état initial. Chaque appel est consigné dans `appels.log` : un job relancé s'y lit par
 * `start -- <unité>`, l'unité étant `nomUniteDepot(nomInstanceDepot({ depot, tete, main, job }))`.
 *
 * D77.5-w, RÉVISÉ par D77.5-aa (§12 du brief) : un bilan complet est final à tout nouveau
 * jugement, report D77.5-u compris. Scénario : les jobs ont réussi sous main M1 (résultats déjà
 * sur disque), le bilan s'écrit mais l'écriture de la revue échoue (répertoires `_revue.json` et
 * `revue.json`, comme au D77.5-u), main avance vers M2 sans changer `.aid/ci.json` (même
 * empreinte, même dossier), puis la tête est rejugée sous M2 après levée de la panne. Attendu :
 * aucun job relancé ; le bilan, la revue (calculée pour M1) et chaque résultat portent M1 ; le
 * publieur publie le verdict de M1.
 *
 * D77.5-y : après un échec d'écriture de `_revue.json`, aucune revue de cette identité n'est
 * publiable. Scénario : une `_revue.json` valide `illisible: true` de même identité est sur
 * disque (elle est donc recalculée), le recalcul réussit, mais l'écriture de la nouvelle revue
 * échoue. Attendu : le publieur ne publie rien ; puis, la panne levée, le jugement suivant écrit
 * la revue et le publieur publie (témoin que rien d'autre ne bloquait).
 * Choix du testeur (injection) : `node:fs/promises` est enveloppé par `vi.mock` ; tant que la
 * panne est active, toute création ou tout remplacement d'un fichier dont le nom final est
 * `_revue.json` échoue (`open` en écriture, `writeFile`, `appendFile`, `rename`, `copyFile`,
 * `link`, `cp` vers ce nom) ; sa suppression (`rm`, `unlink`) reste possible, et les autres
 * fichiers (`bilan.json`, résultats, fichiers temporaires) ne sont pas touchés. Le contrat fixé
 * par là : le superviseur écrit et supprime `_revue.json` par `node:fs/promises`. Hors panne,
 * l'enveloppe délègue tout au vrai module.
 */

const panne = vi.hoisted(() => ({ revue: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const reel = await importOriginal<typeof import('node:fs/promises')>();
  const vise = (cible: unknown): boolean =>
    panne.revue &&
    typeof cible === 'string' &&
    cible.slice(cible.lastIndexOf('/') + 1) === '_revue.json';
  const refus = (): Error =>
    Object.assign(new Error('Écriture refusée par le test'), { code: 'EIO' });
  const enEcriture = (drapeaux: unknown): boolean =>
    typeof drapeaux === 'number'
      ? (drapeaux & 3) !== 0
      : drapeaux !== undefined && drapeaux !== 'r';
  return {
    ...reel,
    open: ((chemin: string, drapeaux?: unknown, ...reste: unknown[]) =>
      vise(chemin) && enEcriture(drapeaux)
        ? Promise.reject(refus())
        : (reel.open as (...a: unknown[]) => unknown)(
            chemin,
            drapeaux,
            ...reste,
          )) as typeof reel.open,
    writeFile: ((chemin: unknown, ...reste: unknown[]) =>
      vise(chemin)
        ? Promise.reject(refus())
        : (reel.writeFile as (...a: unknown[]) => unknown)(
            chemin,
            ...reste,
          )) as typeof reel.writeFile,
    appendFile: ((chemin: unknown, ...reste: unknown[]) =>
      vise(chemin)
        ? Promise.reject(refus())
        : (reel.appendFile as (...a: unknown[]) => unknown)(
            chemin,
            ...reste,
          )) as typeof reel.appendFile,
    rename: ((source: string, cible: string) =>
      vise(cible) ? Promise.reject(refus()) : reel.rename(source, cible)) as typeof reel.rename,
    copyFile: ((source: string, cible: string, ...reste: unknown[]) =>
      vise(cible)
        ? Promise.reject(refus())
        : (reel.copyFile as (...a: unknown[]) => unknown)(
            source,
            cible,
            ...reste,
          )) as typeof reel.copyFile,
    link: ((source: string, cible: string) =>
      vise(cible) ? Promise.reject(refus()) : reel.link(source, cible)) as typeof reel.link,
    cp: ((source: string, cible: string, ...reste: unknown[]) =>
      vise(cible)
        ? Promise.reject(refus())
        : (reel.cp as (...a: unknown[]) => unknown)(source, cible, ...reste)) as typeof reel.cp,
  };
});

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

interface ConfigSuperviseur {
  depot: string;
  chemin: string;
  resultats: string;
  travail: string;
  travailDeclarations?: string;
  calculerRevue?: (tete: TeteDepot, signal?: AbortSignal) => Promise<RevueDepot>;
  seuilDisque?: number;
  placeLibre?: (dossier: string) => number | Promise<number>;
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

let superviseur: {
  jugerTeteDepot: (
    tete: TeteDepot,
    config: ConfigSuperviseur,
    signal?: AbortSignal,
  ) => Promise<unknown[]>;
};
let publieur: { publierDepots(config: ConfigPublieur, signal?: AbortSignal): Promise<number> };

const ID = 'depot-identite';
const NOM = 'exemple/depot-identite';
const TETE = 'a'.repeat(40);
const M1 = 'b'.repeat(40);
const M2 = 'd'.repeat(40);
const EMPREINTE = 'c'.repeat(40);
const JOBS = [
  { nom: 'lint', delaiMinutes: 1 },
  { nom: 'test', delaiMinutes: 1 },
];
const DEBUT = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const INVOCATION_NEUVE = '2'.repeat(32);

const VIDE: RevueDepot = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE: RevueDepot = { chemins: ['conftest.py'], trop_large: false, illisible: false };
const ILLISIBLE: RevueDepot = { chemins: [], trop_large: false, illisible: true };

let racine: string;
let outils: string;
let serveur: Server;
let pem: string;
let blobs: string[];
let ecritures: number;
let configSuperviseur: ConfigSuperviseur;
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

function teteDepot(modifs: Partial<TeteDepot> = {}): TeteDepot {
  return { depot: ID, tete: TETE, main: M1, empreinte: EMPREINTE, jobs: JOBS, ...modifs };
}

function dossier(tete: TeteDepot): string {
  return join(configSuperviseur.resultats, 'depots', tete.depot, tete.tete, tete.empreinte);
}

async function ecrireResultats(tete: TeteDepot): Promise<void> {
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
        conclusion: 'success',
        raison: 'Sortie 0',
        debut: `2026-12-20T10:0${i}:00.000Z`,
        fin: `2026-12-20T10:0${i}:30.000Z`,
        invocation: String(i + 1).repeat(32),
        journal: `journal de ${nom}`,
      }),
      { mode: 0o600 },
    );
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

async function appelsSystemd(): Promise<string[]> {
  return (await readFile(join(outils, 'appels.log'), 'utf8')).split('\n').filter(Boolean);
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
      : { InvocationID: '${'1'.repeat(32)}', ActiveState: 'inactive', SubState: 'dead',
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
        ecritures++;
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
  panne.revue = false;
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-superviseur-publieur-'));
  outils = join(racine, 'outils');
  await mkdir(outils);
  const script = scriptFauxSystemd();
  await Promise.all([
    writeFile(join(outils, 'systemctl'), script, { mode: 0o700 }),
    writeFile(join(outils, 'journalctl'), script, { mode: 0o700 }),
    writeFile(join(outils, 'appels.log'), ''),
    mkdir(join(racine, 'resultats')),
    mkdir(join(racine, 'travail')),
  ]);
  blobs = [];
  ecritures = 0;
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  configSuperviseur = {
    depot: join(racine, 'aidboard-absent'),
    chemin: outils,
    resultats: join(racine, 'resultats'),
    travail: join(racine, 'travail'),
    seuilDisque: 15e9,
    placeLibre: () => 15e9,
    sondageMs: 20,
    margeDelaiMs: 1000,
  };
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
  panne.revue = false;
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => {
    serveur.close(() => resolve());
    serveur.closeAllConnections();
  });
  if (racine) await rm(racine, { recursive: true, force: true });
}, 20_000);

function publie(): Record<string, unknown> {
  expect(blobs).toHaveLength(1);
  return JSON.parse(blobs[0]!) as Record<string, unknown>;
}

describe('main avance pendant le report de la revue (D77.5-w)', { timeout: 20_000 }, () => {
  it('bilan complet sous M1 : aucun job relancé ; bilan, revue et résultats portent M1 ; le verdict M1 est publié', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sousM1 = teteDepot({ main: M1 });
    const sousM2 = teteDepot({ main: M2 });
    await ecrireResultats(sousM1);
    // Panne d'écriture de la revue sous M1 (D77.5-u) : le bilan s'écrit, la revue manque.
    await mkdir(join(dossier(sousM1), '_revue.json'));
    await mkdir(join(dossier(sousM1), 'revue.json'));
    const { appels, calcul } = calculFictif(VIDE);
    configSuperviseur.calculerRevue = calcul;

    await superviseur.jugerTeteDepot(sousM1, configSuperviseur);
    expect(await appelsSystemd()).toEqual([]);
    expect(await lireJSON(join(dossier(sousM1), 'bilan.json'))).toEqual(bilanV1(sousM1));

    // La panne est levée ; main est passé de M1 à M2 sans changer la déclaration.
    await rm(join(dossier(sousM1), '_revue.json'), { recursive: true });
    await rm(join(dossier(sousM1), 'revue.json'), { recursive: true });
    await superviseur.jugerTeteDepot(sousM2, configSuperviseur);

    const demarrees = (await appelsSystemd()).filter((ligne) =>
      /^systemctl .*\bstart\b/.test(ligne),
    );
    expect(demarrees).toEqual([]);
    for (const [i, { nom }] of JOBS.entries()) {
      const resultat = validerResultatDepot(await lireJSON(join(dossier(sousM1), `${nom}.json`)));
      expect(resultat).toMatchObject({
        depot: ID,
        tete: TETE,
        main: M1,
        empreinte: EMPREINTE,
        job: nom,
        conclusion: 'success',
        invocation: String(i + 1).repeat(32),
      });
    }
    expect(await lireJSON(join(dossier(sousM1), 'bilan.json'))).toEqual(bilanV1(sousM1));
    expect(await lireJSON(join(dossier(sousM1), '_revue.json'))).toEqual(revueJson(sousM1, VIDE));
    expect(appels.at(-1)).toMatchObject({ main: M1 });
    expect(appels.every(({ main }) => main === M1)).toBe(true);

    expect(await publieur.publierDepots(configPublieur)).toBe(1);
    const verdict = publie();
    expect(verdict).toMatchObject({
      schema: 'aid-ci-verdict/2',
      depot: ID,
      tete: TETE,
      main: M1,
      empreinte: EMPREINTE,
      conclusion: 'success',
      revue: VIDE,
    });
    expect(verdict.jobs).toEqual([
      expect.objectContaining({ nom: 'lint', unite: unite(sousM1, 'lint') }),
      expect.objectContaining({ nom: 'test', unite: unite(sousM1, 'test') }),
    ]);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
  });
});

describe('revue précédente et écriture en échec (D77.5-y)', { timeout: 20_000 }, () => {
  it('une _revue.json illisible de même identité, recalcul réussi, écriture en échec : rien n’est publiable', async () => {
    const avertissements = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tete = teteDepot();
    await ecrireResultats(tete);
    await writeFile(
      join(dossier(tete), '_revue.json'),
      JSON.stringify(revueJson(tete, ILLISIBLE)),
      { mode: 0o600 },
    );
    const { appels, calcul } = calculFictif(TOUCHEE);
    configSuperviseur.calculerRevue = calcul;

    panne.revue = true;
    await expect(superviseur.jugerTeteDepot(tete, configSuperviseur)).resolves.toBeDefined();
    panne.revue = false;

    // Le recalcul a eu lieu et son écriture a échoué (D77.5-u) ; aucun job relancé.
    expect(appels).toHaveLength(1);
    expect(avertissements).toHaveBeenCalled();
    expect(await appelsSystemd()).toEqual([]);
    expect(await lireJSON(join(dossier(tete), 'bilan.json'))).toEqual(bilanV1(tete));
    // L'ancienne revue n'est plus publiable : le publieur ne publie rien.
    expect(await publieur.publierDepots(configPublieur)).toBe(0);
    expect(ecritures).toBe(0);

    // Témoin : la panne levée, le jugement suivant écrit la revue, et elle est publiée.
    await superviseur.jugerTeteDepot(tete, configSuperviseur);
    expect(await appelsSystemd()).toEqual([]);
    expect(await lireJSON(join(dossier(tete), '_revue.json'))).toEqual(revueJson(tete, TOUCHEE));
    expect(await publieur.publierDepots(configPublieur)).toBe(1);
    expect(publie()).toMatchObject({
      schema: 'aid-ci-verdict/2',
      main: M1,
      conclusion: 'action_required',
      revue: TOUCHEE,
    });
  });
});
