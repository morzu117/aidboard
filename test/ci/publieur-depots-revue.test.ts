import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot-schema.js';

/*
 * Acceptation du 77.5.1 côté publieur : le verdict publié est `aid-ci-verdict/2`, avec `revue`,
 * `refus: null` et `fusion: null` (D77.5-c, D77.5-o), et aucun verdict n'est publié sans revue
 * calculée (D77.5-n).
 *
 * Choix du testeur : le publieur lit `_revue.json` à côté de `bilan.json` (format fixé dans
 * `superviseur-revue.test.ts`) ; une `_revue.json` absente, invalide ou d'une autre identité que
 * le bilan (dépôt, tête, main, empreinte) ne donne aucun verdict pour ce bilan, ni v1 ni v2.
 */

interface Config {
  api: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  depots: { id: string; nomDepot: string }[];
  maintenant?: () => number;
}

let api: { publierDepots(config: Config, signal?: AbortSignal): Promise<number> };

const ID = 'depot-a';
const NOM = 'exemple/depot-a';
const TETE = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const EMPREINTE = 'c'.repeat(40);
const JOB = 'gate-24';
const DEBUT = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(ms).toISOString();

/** Une copie de l'objet sans les clés données. */
function sans(objet: object, ...cles: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(objet).filter(([cle]) => !cles.includes(cle)));
}

let racine: string;
let serveur: Server;
let config: Config;
let pem: string;
/** Les `verdict.json` envoyés en blob, dans l'ordre. */
let blobs: string[];
/** Les messages des commits de verdict. */
let messages: string[];
let ecritures: number;

beforeAll(async () => {
  const modulePublieur = '../../ci/publieur-depots.ts';
  api = await import(modulePublieur);
  pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}, 20_000);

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
        if (url.endsWith('/commits')) messages.push(String(corps.message));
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

function dossier(): string {
  return join(config.resultats, 'depots', ID, TETE, EMPREINTE);
}

async function ecrireTete(
  options: { jobConclusion?: string; bilanConclusion?: string } = {},
): Promise<void> {
  const { jobConclusion = 'success', bilanConclusion = 'success' } = options;
  await mkdir(dossier(), { recursive: true, mode: 0o700 });
  await writeFile(
    join(dossier(), 'bilan.json'),
    JSON.stringify({
      schema: 'aid-ci-bilan-depot/1',
      depot: ID,
      tete: TETE,
      main: MAIN,
      empreinte: EMPREINTE,
      jobs: [JOB],
      conclusion: bilanConclusion,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(dossier(), `${JOB}.json`),
    JSON.stringify({
      schema: 'aid-ci-resultat-depot/1',
      depot: ID,
      tete: TETE,
      main: MAIN,
      empreinte: EMPREINTE,
      job: JOB,
      conclusion: jobConclusion,
      raison: 'Sortie 0',
      debut: iso(DEBUT),
      fin: iso(DEBUT + 1_000),
      invocation: jobConclusion === 'success' ? 'd'.repeat(32) : null,
      journal: 'journal ok',
    }),
    { mode: 0o600 },
  );
}

async function ecrireRevue(revue: unknown): Promise<void> {
  await writeFile(
    join(dossier(), '_revue.json'),
    typeof revue === 'string' ? revue : JSON.stringify(revue),
    { mode: 0o600 },
  );
}

function revueJson(revue: { chemins: string[]; trop_large: boolean; illisible: boolean }) {
  return {
    schema: 'aid-ci-revue-depot/1',
    depot: ID,
    tete: TETE,
    main: MAIN,
    empreinte: EMPREINTE,
    ...revue,
  };
}

const VIDE = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE = { chemins: ['conftest.py', 'package.json'], trop_large: false, illisible: false };

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-publieur-revue-'));
  blobs = [];
  messages = [];
  ecritures = 0;
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  config = {
    api: await ouvrirServeur(),
    appId: 17,
    installationId: 23,
    cle,
    resultats: join(racine, 'resultats'),
    depots: [{ id: ID, nomDepot: NOM }],
    maintenant: () => DEBUT,
  };
  await mkdir(config.resultats);
}, 20_000);

afterEach(async () => {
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

describe('publication du verdict aid-ci-verdict/2 (D77.5-c, D77.5-n)', { timeout: 20_000 }, () => {
  it('sans _revue.json : rien n’est publié, aucune écriture', async () => {
    await ecrireTete();
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);
  });

  it('revue vide : v2 success, refus et fusion nuls, accepté par le validateur partagé', async () => {
    await ecrireTete();
    await ecrireRevue(revueJson(VIDE));
    expect(await api.publierDepots(config)).toBe(1);
    const verdict = publie();
    expect(verdict).toMatchObject({
      schema: 'aid-ci-verdict/2',
      depot: ID,
      tete: TETE,
      main: MAIN,
      empreinte: EMPREINTE,
      conclusion: 'success',
      revue: VIDE,
      refus: null,
      fusion: null,
    });
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    expect(messages).toEqual([`aid-ci success ${TETE}`]);
  });

  it('jobs verts et revue non vide : publié en action_required, la revue portée telle quelle', async () => {
    await ecrireTete();
    await ecrireRevue(revueJson(TOUCHEE));
    expect(await api.publierDepots(config)).toBe(1);
    const verdict = publie();
    expect(verdict).toMatchObject({
      schema: 'aid-ci-verdict/2',
      conclusion: 'action_required',
      revue: TOUCHEE,
      refus: null,
      fusion: null,
    });
    expect((verdict.jobs as { conclusion: string }[]).map(({ conclusion }) => conclusion)).toEqual([
      'success',
    ]);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    expect(messages).toEqual([`aid-ci action_required ${TETE}`]);
  });

  it.each([
    ['trop large (B3)', { chemins: [], trop_large: true, illisible: false }],
    ['illisible (D77.5-m)', { chemins: [], trop_large: false, illisible: true }],
  ])('jobs verts et revue %s : action_required, jamais success', async (_l, revue) => {
    await ecrireTete();
    await ecrireRevue(revueJson(revue));
    expect(await api.publierDepots(config)).toBe(1);
    expect(publie()).toMatchObject({
      schema: 'aid-ci-verdict/2',
      conclusion: 'action_required',
      revue,
    });
  });

  it.each([
    ['d’un autre main', { ...revueJson(VIDE), main: 'f'.repeat(40) }],
    ['d’une autre empreinte', { ...revueJson(VIDE), empreinte: '1'.repeat(40) }],
    ['d’un autre dépôt', { ...revueJson(VIDE), depot: 'depot-b' }],
    ['à clé inconnue', { ...revueJson(VIDE), motif: 'x' }],
    ['sans illisible', sans(revueJson(VIDE), 'illisible')],
    ['d’un autre schéma', { ...revueJson(VIDE), schema: 'aid-ci-revue-depot/2' }],
    [
      'aux chemins non triés',
      revueJson({ chemins: ['b', 'a'], trop_large: false, illisible: false }),
    ],
    ['illisible en JSON', '{ pas du json'],
  ])('_revue.json %s : rien n’est publié', async (_l, revue) => {
    await ecrireTete();
    await ecrireRevue(revue);
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);
  });

  it('un bilan v1 déjà sur disque attend sa revue, puis se publie en v2 (D77.5-n)', async () => {
    await ecrireTete();
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);

    await ecrireRevue(revueJson(TOUCHEE));
    expect(await api.publierDepots(config)).toBe(1);
    expect(publie()).toMatchObject({
      schema: 'aid-ci-verdict/2',
      conclusion: 'action_required',
      revue: TOUCHEE,
    });
  });
});
