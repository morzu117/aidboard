import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Resultat } from '../../ci/resultat.js';

interface Config {
  api: string;
  depot: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  intervalleMs: number;
  maintenant: () => number;
}

interface Publieur {
  jetonInstallation(config: Config): Promise<unknown>;
  publierTout(config: Config): Promise<number>;
  publieur(config: Config, signal: AbortSignal): Promise<void>;
}

interface Requete {
  methode: string | undefined;
  chemin: string | undefined;
  corps: unknown;
  accept: string | undefined;
  version: string | undefined;
  numeroJeton: number;
  instant: number;
}

const sha = 'a'.repeat(40);
const autreSha = 'b'.repeat(40);
const debut = Date.UTC(2026, 11, 7, 12);
const heure = 3_600_000;
const marge = 300_000;
const delaiTest = 10_000;
const delaiObservation = 3_000;
const routeJeton = '/app/installations/23/access_tokens';
const routeCheck = '/repos/exemple/depot/check-runs';
const publieurModule = '../../ci/publieur.js';

const resultat: Resultat = {
  schema: 'aid-ci-resultat/1',
  sha,
  cle: 'gate-22',
  nomCheck: 'gate (node 22)',
  conclusion: 'success',
  raison: 'Commande terminée',
  debut: new Date(debut).toISOString(),
  fin: new Date(debut + 1_000).toISOString(),
  invocation: '1'.repeat(32),
  journal: 'Fin du journal du job',
};

let api: Publieur;
let racine: string;
let serveur: Server | undefined;
let config: Config;
let maintenant: number;
let pem: string;
let clePublique: KeyObject;
let requetes: Requete[];
let jwtRecus: string[];
let jetons: string[];
let statutsCheck: number[];
let statutJeton: number;
let erreurServeur: boolean;

const demandesJeton = () => requetes.filter(({ chemin }) => chemin === routeJeton);
const checks = () => requetes.filter(({ chemin }) => chemin === routeCheck);

function verifierJwt(jwt: string) {
  const segments = jwt.split('.');
  const [entete, charge, signature] = segments;
  assert(segments.length === 3 && entete && charge && signature, 'Format du JWT invalide');
  const algorithme = JSON.parse(Buffer.from(entete, 'base64url').toString('utf8')).alg;
  const { iss, iat, exp } = JSON.parse(Buffer.from(charge, 'base64url').toString('utf8'));
  const secondes = Math.floor(maintenant / 1_000);
  return {
    algorithme: algorithme === 'RS256',
    signature: verify(
      'RSA-SHA256',
      Buffer.from([entete, charge].join('.')),
      clePublique,
      Buffer.from(signature, 'base64url'),
    ),
    emetteur: String(iss) === String(config.appId),
    emission: Number.isInteger(iat) && secondes - iat >= 0 && secondes - iat < 60,
    expiration: Number.isInteger(exp) && exp > secondes && exp - iat <= 600 && exp > iat,
  };
}

async function ouvrirServeur(port = 0): Promise<string> {
  const instance = createServer((req, res) => {
    const traiter = async () => {
      let texte = '';
      for await (const morceau of req) texte += String(morceau);
      const autorisation = req.headers.authorization ?? '';
      const jeton = autorisation.startsWith('Bearer ') ? autorisation.slice(7) : '';
      requetes.push({
        methode: req.method,
        chemin: req.url,
        corps: texte ? JSON.parse(texte) : undefined,
        accept: req.headers.accept,
        version: req.headers['x-github-api-version']?.toString(),
        numeroJeton: jetons.indexOf(jeton) + 1,
        instant: performance.now(),
      });

      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === routeJeton) {
        jwtRecus.push(jeton);
        const valide = Object.values(verifierJwt(jeton)).every(Boolean);
        res.statusCode = valide ? statutJeton : 401;
        if (res.statusCode !== 201) {
          res.end(JSON.stringify({ message: jeton }));
          return;
        }
        const nouveau = ['ghs', randomBytes(20).toString('hex')].join('_');
        jetons.push(nouveau);
        res.end(
          JSON.stringify({
            token: nouveau,
            expires_at: new Date(maintenant + heure).toISOString(),
          }),
        );
      } else if (req.method === 'POST' && req.url === routeCheck) {
        const dernierJeton = jetons.at(-1);
        res.statusCode =
          dernierJeton && jeton === dernierJeton ? (statutsCheck.shift() ?? 201) : 401;
        res.end(
          JSON.stringify(res.statusCode === 201 ? { id: checks().length } : { message: jeton }),
        );
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    };
    void traiter().catch(() => {
      erreurServeur = true;
      res.statusCode = 400;
      res.end('{}');
    });
  });
  instance.requestTimeout = delaiObservation;
  instance.headersTimeout = delaiObservation;
  serveur = instance;
  await new Promise<void>((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(port, '127.0.0.1', resolve);
  });
  const adresse = instance.address();
  if (!adresse || typeof adresse === 'string') throw new Error('Adresse de test absente');
  return `http://127.0.0.1:${adresse.port}`;
}

async function fermerServeur() {
  const instance = serveur;
  serveur = undefined;
  if (!instance?.listening) return;
  await new Promise<void>((resolve, reject) => {
    instance.close((erreur) => (erreur ? reject(erreur) : resolve()));
    instance.closeAllConnections();
  });
}

async function ecrireResultat(
  contenu: string | object = resultat,
  tete = sha,
  fichier = 'gate-22.json',
) {
  const dossier = join(config.resultats, tete);
  await mkdir(dossier, { recursive: true });
  const chemin = join(dossier, fichier);
  const temporaire = join(dossier, '.ecriture');
  await writeFile(temporaire, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
  await rename(temporaire, chemin);
  return chemin;
}

async function fichiersSous(dossier: string): Promise<string[]> {
  const entrees = await readdir(dossier, { withFileTypes: true });
  const chemins = await Promise.all(
    entrees.map((entree) => {
      const chemin = join(dossier, entree.name);
      return entree.isDirectory() ? fichiersSous(chemin) : [chemin];
    }),
  );
  return chemins.flat();
}

beforeAll(async () => {
  api = await import(publieurModule);
  const paire = generateKeyPairSync('rsa', { modulusLength: 2048 });
  clePublique = paire.publicKey;
  pem = paire.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}, delaiTest);

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-publieur-'));
  requetes = [];
  jwtRecus = [];
  jetons = [];
  statutsCheck = [];
  statutJeton = 201;
  erreurServeur = false;
  maintenant = debut;
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  config = {
    api: await ouvrirServeur(),
    depot: 'exemple/depot',
    appId: 17,
    installationId: 23,
    cle,
    resultats: join(racine, 'resultats'),
    intervalleMs: 50,
    maintenant: () => maintenant,
  };
  await mkdir(config.resultats);
}, delaiTest);

afterEach(async () => {
  try {
    await fermerServeur();
    if (racine) await rm(racine, { recursive: true, force: true });
  } finally {
    vi.restoreAllMocks();
  }
}, delaiTest);

describe('publieur de la CI locale', { timeout: delaiTest }, () => {
  it('signe le JWT avec le PEM et demande un jeton restreint au dépôt et aux checks', async () => {
    await api.jetonInstallation(config);

    expect(erreurServeur).toBe(false);
    expect(jwtRecus).toHaveLength(1);
    const [jwt] = jwtRecus;
    assert(jwt, 'JWT absent');
    expect(verifierJwt(jwt)).toEqual({
      algorithme: true,
      signature: true,
      emetteur: true,
      emission: true,
      expiration: true,
    });
    expect(requetes).toEqual([
      expect.objectContaining({
        methode: 'POST',
        chemin: routeJeton,
        corps: { repositories: ['depot'], permissions: { checks: 'write' } },
      }),
    ]);
    expect(jetons).toHaveLength(1);
  });

  it('publie un check terminé sur le SHA exact, avec le jeton d’installation et le journal', async () => {
    await ecrireResultat();

    expect(await api.publierTout(config)).toBe(1);
    expect(requetes.map(({ methode, chemin }) => [methode, chemin])).toEqual([
      ['POST', routeJeton],
      ['POST', routeCheck],
    ]);
    const [check] = checks();
    assert(check, 'Check absent');
    expect(check.numeroJeton).toBe(1);
    expect(check.accept).toBe('application/vnd.github+json');
    expect(check.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(check.corps).toMatchObject({
      name: resultat.nomCheck,
      head_sha: sha,
      status: 'completed',
      conclusion: 'success',
      started_at: resultat.debut,
      completed_at: resultat.fin,
      output: {
        title: expect.stringMatching(/\S/),
        summary: resultat.raison,
        text: resultat.journal,
      },
    });
  });

  it.each(['failure', 'cancelled', 'action_required'] as const)(
    'conserve la conclusion %s du résultat',
    async (conclusion) => {
      await ecrireResultat({ ...resultat, conclusion });

      expect(await api.publierTout(config)).toBe(1);
      expect(checks()).toEqual([
        expect.objectContaining({ corps: expect.objectContaining({ conclusion }) }),
      ]);
    },
  );

  it('réutilise le jeton jusqu’à cinq minutes avant son expiration', async () => {
    await ecrireResultat();
    expect(await api.publierTout(config)).toBe(1);

    maintenant = debut + heure - marge - 1_000;
    await ecrireResultat({ ...resultat, sha: autreSha }, autreSha);
    expect(await api.publierTout(config)).toBe(1);
    expect(demandesJeton()).toHaveLength(1);
    expect(checks().map(({ numeroJeton }) => numeroJeton)).toEqual([1, 1]);

    maintenant = debut + heure - marge;
    await ecrireResultat({ ...resultat, invocation: '2'.repeat(32) });
    expect(await api.publierTout(config)).toBe(1);
    expect(demandesJeton()).toHaveLength(2);
    expect(checks().map(({ numeroJeton }) => numeroJeton)).toEqual([1, 1, 2]);
  });

  it('redemande un jeton après un 401 puis réussit au deuxième essai', async () => {
    statutsCheck = [401, 201];
    await ecrireResultat();

    expect(await api.publierTout(config)).toBe(1);
    expect(requetes.map(({ chemin }) => chemin)).toEqual([
      routeJeton,
      routeCheck,
      routeJeton,
      routeCheck,
    ]);
    expect(checks().map(({ numeroJeton }) => numeroJeton)).toEqual([1, 2]);
    const [premier, second] = checks();
    assert(premier && second, 'Il manque un essai de publication');
    expect(second.corps).toEqual(premier.corps);
  });

  it('s’arrête après le deuxième 401 et reprend le résultat au passage suivant', async () => {
    statutsCheck = [401, 401];
    await ecrireResultat();

    expect(await api.publierTout(config)).toBe(0);
    expect(demandesJeton()).toHaveLength(2);
    expect(checks().map(({ numeroJeton }) => numeroJeton)).toEqual([1, 2]);
    expect(await api.publierTout(config)).toBe(1);
    expect(checks()).toHaveLength(3);
  });

  it.each([
    ['JSON invalide', '{'],
    ['succès sans invocation', { ...resultat, invocation: null }],
    ['succès au schéma falsifié', { ...resultat, schema: 'falsifie' }],
    ['succès avec un champ en trop', { ...resultat, supplement: true }],
    ['SHA discordant', { ...resultat, sha: autreSha }],
    ['clé discordante', { ...resultat, cle: 'gate-24', nomCheck: 'gate (node 24)' }],
    ['conclusion neutral', { ...resultat, conclusion: 'neutral' }],
    ['conclusion skipped', { ...resultat, conclusion: 'skipped' }],
  ] as const)(
    'publie un failure pour un résultat invalide (%s) au chemin valide',
    async (_cas, contenu) => {
      await ecrireResultat(contenu);

      expect(await api.publierTout(config)).toBe(1);
      expect(checks().map(({ corps }) => corps)).toEqual([
        expect.objectContaining({
          name: resultat.nomCheck,
          head_sha: sha,
          conclusion: 'failure',
          output: expect.objectContaining({ summary: 'résultat illisible' }),
        }),
      ]);
    },
  );

  it('publie un failure pour un fichier sans accès en lecture', async () => {
    const chemin = await ecrireResultat();
    await chmod(chemin, 0o000);
    await expect(readFile(chemin)).rejects.toMatchObject({ code: 'EACCES' });

    expect(await api.publierTout(config)).toBe(1);
    expect(checks().map(({ corps }) => corps)).toEqual([
      expect.objectContaining({
        name: resultat.nomCheck,
        head_sha: sha,
        conclusion: 'failure',
        output: expect.objectContaining({ summary: 'résultat illisible' }),
      }),
    ]);
  });

  it('ignore les chemins dont le SHA, la clé ou l’extension sont invalides', async () => {
    await ecrireResultat(resultat, sha.slice(1));
    await ecrireResultat(resultat, sha, 'inconnu.json');
    await ecrireResultat(resultat, sha, 'gate-22.tmp');

    expect(await api.publierTout(config)).toBe(0);
    expect(checks()).toHaveLength(0);
  });

  it('déduplique en essai et republie sous le nom officiel à la bascule', async () => {
    await ecrireResultat();
    const essai = { ...config, essai: true };
    const officiel = { ...config, essai: false };

    expect(await api.publierTout(essai)).toBe(1);
    expect.soft(await api.publierTout(essai)).toBe(0);
    expect.soft(await api.publierTout(officiel)).toBe(1);
    expect.soft(await api.publierTout(officiel)).toBe(0);
    expect(checks().map(({ corps }) => corps)).toEqual([
      expect.objectContaining({ name: `${resultat.nomCheck} (local)` }),
      expect.objectContaining({ name: resultat.nomCheck }),
    ]);
  });

  it('garde une trace privée sous resultats et déduplique même après rechargement', async () => {
    const chemin = await ecrireResultat();
    expect(await api.publierTout(config)).toBe(1);
    expect(await api.publierTout(config)).toBe(0);

    const traces = (await fichiersSous(config.resultats)).filter((fichier) => fichier !== chemin);
    expect(traces.length).toBeGreaterThan(0);
    for (const trace of traces) {
      const infos = await stat(trace);
      expect(infos.isFile()).toBe(true);
      expect(infos.mode & 0o777).toBe(0o600);
    }

    vi.resetModules();
    const recharge: Publieur = await import(publieurModule);
    expect(await recharge.publierTout(config)).toBe(0);
    await rm(chemin);
    expect(await recharge.publierTout(config)).toBe(0);
    expect(checks()).toHaveLength(1);
  });

  it('publie de nouveau le résultat remplacé avec une autre invocation ou une autre fin', async () => {
    await ecrireResultat();
    expect(await api.publierTout(config)).toBe(1);
    const rejugement = { ...resultat, invocation: '2'.repeat(32) };
    await ecrireResultat(rejugement);
    expect(await api.publierTout(config)).toBe(1);

    const fin = new Date(debut + 2_000).toISOString();
    await ecrireResultat({ ...rejugement, fin });
    expect(await api.publierTout(config)).toBe(1);
    expect(await api.publierTout(config)).toBe(0);
    expect(checks().map(({ corps }) => corps)).toEqual(
      [resultat.fin, resultat.fin, fin].map((completed_at) =>
        expect.objectContaining({ head_sha: sha, completed_at }),
      ),
    );
  });

  it('reprend un résultat au passage suivant après un 500', async () => {
    statutsCheck = [500, 201];
    await ecrireResultat();

    expect(await api.publierTout(config)).toBe(0);
    expect(checks()).toHaveLength(1);
    expect(await api.publierTout(config)).toBe(1);
    expect(await api.publierTout(config)).toBe(0);
    expect(checks()).toHaveLength(2);
  });

  it('reprend un résultat après une connexion refusée', async () => {
    const port = Number(new URL(config.api).port);
    await ecrireResultat();
    await fermerServeur();

    expect(await api.publierTout(config)).toBe(0);
    await ouvrirServeur(port);
    expect(await api.publierTout(config)).toBe(1);
    expect(checks()).toHaveLength(1);
  });

  it('attend l’intervalle configuré, poursuit après une panne et se termine sur abort', async () => {
    statutsCheck = [500, 201];
    await ecrireResultat();
    const arret = new AbortController();
    const signal = AbortSignal.any([arret.signal, AbortSignal.timeout(delaiObservation + 1_000)]);
    const boucle = api.publieur(config, signal);
    // Le gestionnaire est attaché avant l’observation pour éviter un rejet non géré.
    const fin = boucle.then(
      () => 'résolue',
      () => 'rejetée',
    );

    try {
      await vi.waitFor(() => expect(checks()).toHaveLength(2), { timeout: delaiObservation });
      const [premier, second] = checks();
      assert(premier && second, 'Il manque un passage du publieur');
      expect(second.instant - premier.instant).toBeGreaterThanOrEqual(config.intervalleMs - 5);
    } finally {
      arret.abort();
      expect(await fin).toBe('résolue');
    }
  });

  it('accepte localhost en HTTP', async () => {
    config.api = config.api.replace('127.0.0.1', 'localhost');
    await ecrireResultat();

    expect(await api.publierTout(config)).toBe(1);
    expect(checks()).toHaveLength(1);
  });

  it('refuse HTTP hors des deux noms autorisés avant tout appel', async () => {
    // Sous Linux, 0.0.0.0 comme destination atteint la boucle locale.
    config.api = config.api.replace('127.0.0.1', '0.0.0.0');
    const sonde = await fetch(config.api, { signal: AbortSignal.timeout(delaiObservation) });
    expect(sonde.status).toBe(404);
    await sonde.text();
    requetes.length = 0;
    await ecrireResultat();

    // Le contrat autorise le refus explicite du passage ou l’absence de publication.
    const compte = await api.publierTout(config).catch(() => 0);
    expect(compte).toBe(0);
    expect(requetes).toHaveLength(0);
  });

  it('ne divulgue aucun secret dans les sorties ni dans les erreurs HTTP', async () => {
    await ecrireResultat();
    statutsCheck = [401, 500, 201];
    const sorties: string[] = [];
    const capturer = (...valeurs: unknown[]) => {
      sorties.push(
        valeurs
          .map((valeur) =>
            typeof valeur === 'string'
              ? valeur
              : inspect(valeur, { showHidden: true, depth: null }),
          )
          .join(' '),
      );
    };

    const comptes: number[] = [];
    try {
      for (const [nom, methode] of Object.entries(console)) {
        if (typeof methode === 'function') {
          vi.spyOn(console, nom as keyof Console).mockImplementation(capturer);
        }
      }
      for (const flux of [process.stdout, process.stderr]) {
        vi.spyOn(flux, 'write').mockImplementation(
          (octets: string | Uint8Array, encodageOuRappel?: unknown, rappel?: () => void) => {
            capturer(typeof octets === 'string' ? octets : Buffer.from(octets).toString());
            if (typeof encodageOuRappel === 'function') encodageOuRappel();
            else rappel?.();
            return true;
          },
        );
      }
      for (const statut of [401, 500]) {
        statutJeton = statut;
        await api.jetonInstallation(config).catch(capturer);
      }
      statutJeton = 201;
      for (let passage = 0; passage < 2; passage++) {
        try {
          comptes.push(await api.publierTout(config));
        } catch (erreur) {
          capturer(erreur);
          comptes.push(0);
        }
      }
    } finally {
      vi.restoreAllMocks();
    }

    expect(comptes).toEqual([0, 1]);
    expect(jwtRecus.length).toBeGreaterThanOrEqual(4);
    expect(jetons.length).toBeGreaterThanOrEqual(2);
    expect(checks()).toHaveLength(3);
    const sortie = sorties.join('');
    const corpsPem = pem.split('\n').slice(1, -2).join('');
    const longueurFragment = 16;
    const fragments = Array.from({ length: corpsPem.length - longueurFragment + 1 }, (_, i) =>
      corpsPem.slice(i, i + longueurFragment),
    );
    expect(sortie.includes(pem), 'PEM dans une sortie').toBe(false);
    expect(
      fragments.some((fragment) => sortie.includes(fragment)),
      'fragment du PEM dans une sortie',
    ).toBe(false);
    expect(
      jwtRecus.some((jwt) => jwt && sortie.includes(jwt)),
      'JWT dans une sortie',
    ).toBe(false);
    expect(
      jetons.some((jeton) => sortie.includes(jeton)),
      'jeton d’installation dans une sortie',
    ).toBe(false);
  });
});
