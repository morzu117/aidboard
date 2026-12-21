import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot-schema.js';

/*
 * Acceptation du 77.5.1, seconde passe : les constats de Codex côté publieur (§10 du brief).
 * Même faux serveur GitHub que `publieur-depots-revue.test.ts`.
 *
 * D77.5-q : le publieur lit la revue dans `_revue.json` ; un job nommé `revue` garde son
 * résultat dans `revue.json`, et le verdict publié porte à la fois ce job et la revue.
 *
 * D77.5-t : le publieur choisit d'abord le bilan valide le plus récent de la tête (D77.4-z),
 * PUIS exige sa revue de même identité. Si elle manque ou ne correspond pas, rien n'est publié
 * pour cette tête à ce passage, jamais le verdict d'un bilan plus ancien.
 * Choix du testeur : dans ce cas, chaque revue est écrite sous `_revue.json` ET sous
 * `revue.json`, pour que le cas porte sur l'ordre « bilan le plus récent, puis sa revue », quel
 * que soit le nom lu ; aucun job n'y porte le nom `revue`.
 *
 * D77.5-v, témoin : le publieur continue de refuser un bilan dont une preuve individuelle manque,
 * même avec une `_revue.json` valide.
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
const ANCIENNE = 'c'.repeat(40);
const RECENTE = 'e'.repeat(40);
const DEBUT = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(ms).toISOString();

interface Revue {
  chemins: string[];
  trop_large: boolean;
  illisible: boolean;
}

const VIDE: Revue = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE: Revue = { chemins: ['conftest.py'], trop_large: false, illisible: false };

let racine: string;
let serveur: Server;
let config: Config;
let pem: string;
let blobs: string[];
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

function dossier(empreinte: string): string {
  return join(config.resultats, 'depots', ID, TETE, empreinte);
}

/** Un bilan vert et les résultats de ses jobs, le dernier finissant à `fin`. */
async function ecrireBilan(empreinte: string, jobs: string[], fin: number): Promise<void> {
  await mkdir(dossier(empreinte), { recursive: true, mode: 0o700 });
  await writeFile(
    join(dossier(empreinte), 'bilan.json'),
    JSON.stringify({
      schema: 'aid-ci-bilan-depot/1',
      depot: ID,
      tete: TETE,
      main: MAIN,
      empreinte,
      jobs,
      conclusion: 'success',
    }),
    { mode: 0o600 },
  );
  for (const job of jobs) {
    await writeFile(
      join(dossier(empreinte), `${job}.json`),
      JSON.stringify({
        schema: 'aid-ci-resultat-depot/1',
        depot: ID,
        tete: TETE,
        main: MAIN,
        empreinte,
        job,
        conclusion: 'success',
        raison: 'Sortie 0',
        debut: iso(fin - 1_000),
        fin: iso(fin),
        invocation: 'd'.repeat(32),
        journal: `journal de ${job}`,
      }),
      { mode: 0o600 },
    );
  }
}

function revueJson(empreinte: string, revue: Revue, autre: Record<string, unknown> = {}) {
  return {
    schema: 'aid-ci-revue-depot/1',
    depot: ID,
    tete: TETE,
    main: MAIN,
    empreinte,
    ...revue,
    ...autre,
  };
}

async function ecrireRevue(empreinte: string, contenu: unknown, noms: string[]): Promise<void> {
  for (const nom of noms) {
    await writeFile(join(dossier(empreinte), nom), JSON.stringify(contenu), { mode: 0o600 });
  }
}

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-publieur-constats-'));
  blobs = [];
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

describe('un job nommé revue (D77.5-q)', { timeout: 20_000 }, () => {
  it('le verdict publié porte le job revue et la revue lue dans _revue.json', async () => {
    await ecrireBilan(ANCIENNE, ['revue'], DEBUT + 1_000);
    await ecrireRevue(ANCIENNE, revueJson(ANCIENNE, TOUCHEE), ['_revue.json']);

    expect(await api.publierDepots(config)).toBe(1);
    const verdict = publie();
    expect(verdict).toMatchObject({
      schema: 'aid-ci-verdict/2',
      empreinte: ANCIENNE,
      conclusion: 'action_required',
      revue: TOUCHEE,
      refus: null,
      fusion: null,
    });
    expect(verdict.jobs).toEqual([
      expect.objectContaining({ nom: 'revue', conclusion: 'success', journal: 'journal de revue' }),
    ]);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
  });
});

describe('le bilan le plus récent, puis sa revue (D77.5-t)', { timeout: 20_000 }, () => {
  const NOMS = ['_revue.json', 'revue.json'];

  it('revue récente absente, puis d’une autre identité : rien n’est publié, ni l’ancien verdict', async () => {
    await ecrireBilan(ANCIENNE, ['gate'], DEBUT + 1_000);
    await ecrireRevue(ANCIENNE, revueJson(ANCIENNE, VIDE), NOMS);
    await ecrireBilan(RECENTE, ['gate'], DEBUT + 5_000);

    // La revue du bilan le plus récent manque (entre l'écriture de bilan.json et celle de la revue).
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);

    // Elle est d'une autre identité.
    await ecrireRevue(RECENTE, revueJson(RECENTE, VIDE, { main: 'f'.repeat(40) }), NOMS);
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);

    // Elle est enfin la sienne : seul le verdict du bilan le plus récent est publié.
    await ecrireRevue(RECENTE, revueJson(RECENTE, TOUCHEE), NOMS);
    expect(await api.publierDepots(config)).toBe(1);
    expect(publie()).toMatchObject({
      schema: 'aid-ci-verdict/2',
      empreinte: RECENTE,
      conclusion: 'action_required',
      revue: TOUCHEE,
    });
  });
});

describe('preuve individuelle manquante (D77.5-v, témoin)', { timeout: 20_000 }, () => {
  it('bilan v1 et _revue.json valides, un résultat de job manquant : rien n’est publié', async () => {
    await ecrireBilan(ANCIENNE, ['lint', 'test'], DEBUT + 1_000);
    await ecrireRevue(ANCIENNE, revueJson(ANCIENNE, VIDE), ['_revue.json']);
    await rm(join(dossier(ANCIENNE), 'test.json'));

    expect(await api.publierDepots(config)).toBe(0);
    expect(ecritures).toBe(0);
  });
});
