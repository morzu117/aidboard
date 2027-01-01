import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { setTimeout as attendre } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { publierTout, type ConfigPublieur } from '../../ci/publieur.js';
import { MASK } from '../../src/daemon/secrets.js';

interface DepotInscrit {
  id: string;
  nomDepot: string;
  prive?: boolean;
}

interface Config {
  api: string;
  appId: number;
  cle: string;
  installationId: number;
  resultats: string;
  depots: DepotInscrit[];
  intervalleMs?: number;
  maintenant?: () => number;
}

interface PublieurDepots {
  publierDepots(config: Config, signal?: AbortSignal): Promise<number>;
  publieurDepots(config: Config, signal: AbortSignal): Promise<void>;
}

interface Requete {
  methode: string | undefined;
  chemin: string | undefined;
  corps: unknown;
  statut: number;
  numeroJeton: number;
  instant: number;
}

const idA = 'depot-a';
const idB = 'depot-b';
const nomDepotA = 'exemple/depot-a';
const nomDepotB = 'exemple/depot-b';
const teteA = 'a'.repeat(40);
const mainA = 'b'.repeat(40);
const empreinteA = 'c'.repeat(40);
const jobNom = 'gate-24';
const debut = Date.UTC(2026, 11, 7, 12);
const heure = 3_600_000;
const marge = 300_000;
const delaiTest = 10_000;
const delaiObservation = 3_000;
const routeJeton = '/app/installations/23/access_tokens';
const publieurModule = '../../ci/publieur-depots.js';

const iso = (ms: number) => new Date(ms).toISOString();

let api: PublieurDepots;
let racine: string;
let serveur: Server | undefined;
let config: Config;
let maintenant: number;
let pem: string;
let requetes: Requete[];
let jetons: string[];
let statutJetonParDepot: Map<string, number>;
let refsExistants: Set<string>;
let compteurBlob: number;
/** Panne simulée des blobs d'un dépôt : un délai, puis un code d'erreur (M3). */
let pannesBlob: Map<string, { delai: number; statut: number }>;
/** Les demandes de blob, notées dès l'arrivée : la panne répond trop tard pour `requetes`. */
let blobsDemandes: string[];
/** Un blob volontairement lent, mais réussi : il suspend un passage pendant le réseau (M3, B1). */
let retardBlob: Map<string, number>;
/** Le contenu suivi du blob à l'arbre puis au commit : il dit ce que la ref porte à la fin. */
let contenuParObjet: Map<string, string>;
/** L'état final visible du dépôt : pour chaque ref écrite, le `verdict.json` qu'elle porte. */
let refsPubliees: Map<string, string>;
/** Un refus 422 de `POST /git/refs` autre que « Reference already exists » (m1). */
let refusCreationRef: string | null;
let compteurTree: number;
let compteurCommit: number;

function cheminEmpreinte(id: string, tete: string, empreinte: string): string {
  return join(config.resultats, 'depots', id, tete, empreinte);
}

async function ecrireBilan(id: string, tete: string, empreinte: string, bilan: object) {
  const dossier = cheminEmpreinte(id, tete, empreinte);
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  await writeFile(join(dossier, 'bilan.json'), JSON.stringify(bilan), { mode: 0o600 });
  // 77.5.1 : une revue valide et vide, de même identité que le bilan, sans quoi rien ne se publie.
  await writeFile(
    join(dossier, '_revue.json'),
    JSON.stringify({
      schema: 'aid-ci-revue-depot/1',
      depot: id,
      tete,
      main: (bilan as { main?: unknown }).main,
      empreinte,
      chemins: [],
      trop_large: false,
      illisible: false,
    }),
    { mode: 0o600 },
  );
}

async function ecrireResultatJob(
  id: string,
  tete: string,
  empreinte: string,
  job: string,
  resultat: object,
) {
  const dossier = cheminEmpreinte(id, tete, empreinte);
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  await writeFile(join(dossier, `${job}.json`), JSON.stringify(resultat), { mode: 0o600 });
}

async function publierTeteValide(
  options: {
    id?: string;
    tete?: string;
    main?: string;
    empreinte?: string;
    finJob?: string;
    jobConclusion?: 'success' | 'failure' | 'cancelled' | 'action_required';
    bilanConclusion?: 'success' | 'failure' | 'action_required';
    raison?: string;
    journal?: string;
    invocation?: string | null;
  } = {},
) {
  const {
    id = idA,
    tete = teteA,
    main = mainA,
    empreinte = empreinteA,
    finJob = iso(debut + 1_000),
    jobConclusion = 'success',
    bilanConclusion = 'success',
    raison = 'Sortie 0',
    journal = 'journal ok',
    invocation = 'd'.repeat(32),
  } = options;
  await ecrireBilan(id, tete, empreinte, {
    schema: 'aid-ci-bilan-depot/1',
    depot: id,
    tete,
    main,
    empreinte,
    jobs: [jobNom],
    conclusion: bilanConclusion,
  });
  await ecrireResultatJob(id, tete, empreinte, jobNom, {
    schema: 'aid-ci-resultat-depot/1',
    depot: id,
    tete,
    main,
    empreinte,
    job: jobNom,
    conclusion: jobConclusion,
    raison,
    debut: iso(debut),
    fin: finJob,
    invocation,
    journal,
  });
}

function routeGit(nomDepot: string, suffixe: string): string {
  return `/repos/${nomDepot}/${suffixe}`;
}

async function ouvrirServeur(port = 0): Promise<string> {
  const instance = createServer((req, res) => {
    const traiter = async () => {
      let texte = '';
      for await (const morceau of req) texte += String(morceau);
      const autorisation = req.headers.authorization ?? '';
      const jeton = autorisation.startsWith('Bearer ') ? autorisation.slice(7) : '';
      const corps: unknown = texte ? JSON.parse(texte) : undefined;
      const url = req.url ?? '';

      let statut = 404;
      let reponse: unknown = {};

      let correspondance: RegExpMatchArray | null;
      if (req.method === 'POST' && url === routeJeton) {
        const depots = (corps as { repositories?: string[] }).repositories ?? [];
        const cible = depots[0];
        const override = cible ? statutJetonParDepot.get(cible) : undefined;
        if (override && override !== 201) {
          statut = override;
          reponse = { message: `Détail interne sensible et confidentiel pour ${cible}` };
        } else {
          const nouveau = ['ghs', randomBytes(20).toString('hex')].join('_');
          jetons.push(nouveau);
          statut = 201;
          reponse = { token: nouveau, expires_at: iso(maintenant + heure) };
        }
      } else if (
        req.method === 'POST' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs$/))
      ) {
        blobsDemandes.push(correspondance[1]!);
        const retard = retardBlob.get(correspondance[1]!);
        if (retard) await attendre(retard);
        const panne = pannesBlob.get(correspondance[1]!);
        if (panne) {
          await attendre(panne.delai);
          statut = panne.statut;
          reponse = { message: 'Détail interne sensible et confidentiel de la panne' };
        } else if (jeton !== jetons.at(-1)) {
          statut = 401;
          reponse = { message: jeton };
        } else {
          const sha = `blob-${++compteurBlob}`;
          contenuParObjet.set(sha, (corps as { content?: string }).content ?? '');
          statut = 201;
          reponse = { sha };
        }
      } else if (
        req.method === 'POST' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees$/))
      ) {
        const sha = `tree-${++compteurTree}`;
        const arbre = (corps as { tree?: { sha?: string }[] }).tree ?? [];
        contenuParObjet.set(sha, contenuParObjet.get(arbre[0]?.sha ?? '') ?? '');
        statut = 201;
        reponse = { sha };
      } else if (
        req.method === 'POST' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits$/))
      ) {
        const sha = `commit-${++compteurCommit}`;
        contenuParObjet.set(
          sha,
          contenuParObjet.get((corps as { tree?: string }).tree ?? '') ?? '',
        );
        statut = 201;
        reponse = { sha };
      } else if (
        req.method === 'POST' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs$/))
      ) {
        const depotCible = correspondance[1]!;
        const refDemande = (corps as { ref?: string }).ref ?? '';
        const cle = `${depotCible}#${refDemande}`;
        if (refusCreationRef) {
          statut = 422;
          reponse = { message: refusCreationRef };
        } else if (refsExistants.has(cle)) {
          statut = 422;
          reponse = { message: 'Reference already exists' };
        } else {
          refsExistants.add(cle);
          refsPubliees.set(cle, contenuParObjet.get((corps as { sha?: string }).sha ?? '') ?? '');
          statut = 201;
          reponse = { ref: refDemande, object: { sha: (corps as { sha?: string }).sha } };
        }
      } else if (
        req.method === 'PATCH' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/(aid-ci\/[0-9a-f]{40})$/))
      ) {
        const vise = (corps as { sha?: string }).sha ?? '';
        refsPubliees.set(
          `${correspondance[1]!}#refs/${correspondance[2]}`,
          contenuParObjet.get(vise) ?? '',
        );
        statut = 200;
        reponse = {
          ref: `refs/${correspondance[2]}`,
          object: { sha: (corps as { sha?: string }).sha },
        };
      }

      requetes.push({
        methode: req.method,
        chemin: url,
        corps,
        statut,
        numeroJeton: jetons.indexOf(jeton) + 1,
        instant: performance.now(),
      });
      res.statusCode = statut;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reponse));
    };
    void traiter().catch(() => {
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

beforeAll(async () => {
  api = await import(publieurModule);
  const paire = generateKeyPairSync('rsa', { modulusLength: 2048 });
  pem = paire.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}, delaiTest);

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-publieur-depots-'));
  requetes = [];
  jetons = [];
  statutJetonParDepot = new Map();
  refsExistants = new Set();
  compteurBlob = 0;
  pannesBlob = new Map();
  blobsDemandes = [];
  retardBlob = new Map();
  contenuParObjet = new Map();
  refsPubliees = new Map();
  refusCreationRef = null;
  compteurTree = 0;
  compteurCommit = 0;
  maintenant = debut;
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  config = {
    api: await ouvrirServeur(),
    appId: 17,
    installationId: 23,
    cle,
    resultats: join(racine, 'resultats'),
    depots: [
      { id: idA, nomDepot: nomDepotA },
      { id: idB, nomDepot: nomDepotB },
    ],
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

describe('publieur des verdicts de dépôts inscrits', { timeout: delaiTest }, () => {
  it.each([true, false])(
    'isole le verdict privé et les erreurs de route (panne=%s)',
    async (panne) => {
      const nom = 'exemple/confidentiel';
      config.depots[0] = { id: idA, nomDepot: nom, prive: true };
      const journal = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await publierTeteValide({ journal: nom });
      await publierTeteValide({ id: idB });
      if (panne) pannesBlob.set(nom, { delai: 0, statut: 500 });
      expect(await api.publierDepots(config)).toBe(panne ? 1 : 2);
      const publicB = requetes.filter(({ chemin }) =>
        chemin?.startsWith('/repos/' + nomDepotB + '/'),
      );
      expect(publicB).toHaveLength(4);
      expect(JSON.stringify(publicB)).not.toContain(nom);
      expect(JSON.stringify(journal.mock.calls)).not.toContain(nom);
      if (panne) expect(journal).toHaveBeenCalled();
    },
  );

  it('crée la ref par blob, tree, commit sans parent, puis POST /git/refs', async () => {
    await publierTeteValide();

    expect(await api.publierDepots(config)).toBe(1);

    const git = requetes.filter(({ chemin }) => chemin?.startsWith(`/repos/${nomDepotA}/git/`));
    expect(git.map(({ methode, chemin }) => [methode, chemin])).toEqual([
      ['POST', routeGit(nomDepotA, 'git/blobs')],
      ['POST', routeGit(nomDepotA, 'git/trees')],
      ['POST', routeGit(nomDepotA, 'git/commits')],
      ['POST', routeGit(nomDepotA, 'git/refs')],
    ]);
    const [blob, tree, commit, ref] = git;
    assert(blob && tree && commit && ref, 'séquence Git Data incomplète');

    expect(blob.corps).toMatchObject({ encoding: 'utf-8' });
    const contenu = (blob.corps as { content: string }).content;
    const verdictPublie = JSON.parse(contenu);
    expect(verdictPublie).toMatchObject({
      schema: 'aid-ci-verdict/2',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      conclusion: 'success',
      revue: { chemins: [], trop_large: false, illisible: false },
      refus: null,
      fusion: null,
    });

    expect(tree.corps).toEqual({
      tree: [{ path: 'verdict.json', mode: '100644', type: 'blob', sha: 'blob-1' }],
    });
    expect(commit.corps).toEqual({
      message: `aid-ci success ${teteA}`,
      tree: 'tree-1',
      parents: [],
    });
    expect(ref.corps).toEqual({ ref: `refs/aid-ci/${teteA}`, sha: 'commit-1' });
  });

  it('écrase la ref existante par un PATCH forcé sur un nouveau jugement de la même tête', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);

    const nouvelleMain = 'f'.repeat(40);
    const nouvelleEmpreinte = '1'.repeat(40);
    await publierTeteValide({
      main: nouvelleMain,
      empreinte: nouvelleEmpreinte,
      finJob: iso(debut + 5_000),
    });
    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(1);

    const git = requetes.filter(({ chemin }) => chemin?.startsWith(`/repos/${nomDepotA}/git/`));
    expect(git.map(({ methode, chemin, statut }) => [methode, chemin, statut])).toEqual([
      ['POST', routeGit(nomDepotA, 'git/blobs'), 201],
      ['POST', routeGit(nomDepotA, 'git/trees'), 201],
      ['POST', routeGit(nomDepotA, 'git/commits'), 201],
      ['POST', routeGit(nomDepotA, 'git/refs'), 422],
      ['PATCH', routeGit(nomDepotA, `git/refs/aid-ci/${teteA}`), 200],
    ]);
    const patch = git.find(({ methode }) => methode === 'PATCH');
    expect(patch?.corps).toMatchObject({ force: true });
  });

  it('ne republie pas un verdict identique au passage suivant', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);

    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes).toHaveLength(0);
  });

  it('republie quand le verdict change (nouvelle fin de job)', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);

    await publierTeteValide({ finJob: iso(debut + 9_000) });
    expect(await api.publierDepots(config)).toBe(1);
  });

  it('ne publie que le bilan le plus récent d’une tête (D77.4-z)', async () => {
    const mainVieille = '3'.repeat(40);
    const empreinteVieille = '2'.repeat(40);
    await publierTeteValide({
      main: mainVieille,
      empreinte: empreinteVieille,
      finJob: iso(debut + 1_000),
    });
    await publierTeteValide({ finJob: iso(debut + 5_000) });

    expect(await api.publierDepots(config)).toBe(1);

    const refsCrees = requetes.filter(
      ({ methode, chemin }) => methode === 'POST' && chemin === routeGit(nomDepotA, 'git/refs'),
    );
    expect(refsCrees).toHaveLength(1);

    const blob = requetes.find(({ chemin }) => chemin === routeGit(nomDepotA, 'git/blobs'));
    assert(blob, 'blob du verdict absent');
    const verdictPublie = JSON.parse((blob.corps as { content: string }).content);
    expect(verdictPublie.main).toBe(mainA);
    expect(verdictPublie.empreinte).toBe(empreinteA);
  });

  it('ne publie jamais un bilan invalide (aucune requête d’écriture)', async () => {
    await ecrireBilan(idA, teteA, empreinteA, {
      schema: 'aid-ci-bilan-depot/falsifie',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      jobs: [jobNom],
      conclusion: 'success',
    });
    await ecrireResultatJob(idA, teteA, empreinteA, jobNom, {
      schema: 'aid-ci-resultat-depot/1',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      job: jobNom,
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: iso(debut),
      fin: iso(debut + 1_000),
      invocation: 'd'.repeat(32),
      journal: 'journal ok',
    });

    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes).toHaveLength(0);
  });

  it('ne publie jamais un bilan dont le verdict ne se construit pas (résultat hors identité)', async () => {
    await ecrireBilan(idA, teteA, empreinteA, {
      schema: 'aid-ci-bilan-depot/1',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      jobs: [jobNom],
      conclusion: 'success',
    });
    await ecrireResultatJob(idA, teteA, empreinteA, jobNom, {
      schema: 'aid-ci-resultat-depot/1',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      job: 'autre-job',
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: iso(debut),
      fin: iso(debut + 1_000),
      invocation: 'd'.repeat(32),
      journal: 'journal ok',
    });

    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes).toHaveLength(0);
  });

  it('demande un jeton restreint au dépôt et à l’écriture du contenu', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);

    const demandes = requetes.filter(({ chemin }) => chemin === routeJeton);
    expect(demandes).toHaveLength(1);
    expect(demandes[0]?.corps).toEqual({
      repositories: ['depot-a'],
      permissions: { contents: 'write' },
    });
  });

  it('met le jeton en cache par dépôt jusqu’à l’expiration moins la marge', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    expect(requetes.filter(({ chemin }) => chemin === routeJeton)).toHaveLength(1);

    maintenant = debut + heure - marge - 1_000;
    const teteB = 'e'.repeat(40);
    await publierTeteValide({ tete: teteB, finJob: iso(debut + 2_000) });
    expect(await api.publierDepots(config)).toBe(1);
    expect(requetes.filter(({ chemin }) => chemin === routeJeton)).toHaveLength(1);

    maintenant = debut + heure - marge;
    const teteC = 'f'.repeat(40);
    await publierTeteValide({ tete: teteC, finJob: iso(debut + 3_000) });
    expect(await api.publierDepots(config)).toBe(1);
    expect(requetes.filter(({ chemin }) => chemin === routeJeton)).toHaveLength(2);
  });

  it('un dépôt absent de l’installation avertit à texte fixe sans fuite, et ne bloque pas les autres', async () => {
    statutJetonParDepot.set('depot-b', 404);
    await publierTeteValide({ id: idA });
    await publierTeteValide({ id: idB });

    const avertissements: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avertissements.push(args.map((v) => (typeof v === 'string' ? v : inspect(v))).join(' '));
    });
    const sorties: string[] = [];
    for (const flux of [process.stdout, process.stderr]) {
      vi.spyOn(flux, 'write').mockImplementation(
        (octets: string | Uint8Array, encodageOuRappel?: unknown, rappel?: () => void) => {
          sorties.push(typeof octets === 'string' ? octets : Buffer.from(octets).toString());
          if (typeof encodageOuRappel === 'function') encodageOuRappel();
          else rappel?.();
          return true;
        },
      );
    }

    let compte: number;
    try {
      compte = await api.publierDepots(config);
    } finally {
      vi.restoreAllMocks();
    }

    expect(compte).toBe(1);
    const refsA = requetes.filter(
      ({ methode, chemin }) => methode === 'POST' && chemin === routeGit(nomDepotA, 'git/refs'),
    );
    expect(refsA).toHaveLength(1);
    const gitB = requetes.filter(({ chemin }) => chemin?.startsWith(`/repos/${nomDepotB}/git/`));
    expect(gitB).toHaveLength(0);

    const texteAvertissement = avertissements.join('\n');
    expect(texteAvertissement).toContain('depot-b');
    expect(texteAvertissement).toContain('404');
    expect(texteAvertissement).not.toContain('sensible');
    expect(texteAvertissement).not.toContain('confidentiel');

    const sortie = [...sorties, ...avertissements].join('');
    expect(jetons.every((jeton) => !sortie.includes(jeton))).toBe(true);
  });

  it('masque un secret connu dans le journal et la raison avant de publier verdict.json', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    await publierTeteValide({ raison: `voir ${secret}`, journal: `log ${secret} fin` });

    expect(await api.publierDepots(config)).toBe(1);

    const blob = requetes.find(({ chemin }) => chemin === routeGit(nomDepotA, 'git/blobs'));
    assert(blob, 'blob du verdict absent');
    const contenu = (blob.corps as { content: string }).content;
    expect(contenu).not.toContain(secret);
    expect(contenu).toContain(MASK);
  });

  it('ne republie pas un verdict plus ancien quand le bilan récent devient illisible (B1)', async () => {
    await publierTeteValide({
      main: '3'.repeat(40),
      empreinte: '2'.repeat(40),
      finJob: iso(debut + 1_000),
    });
    await publierTeteValide({ finJob: iso(debut + 5_000) });

    expect(await api.publierDepots(config)).toBe(1);
    const premier = requetes.find(({ chemin }) => chemin === routeGit(nomDepotA, 'git/blobs'));
    assert(premier, 'blob du verdict absent');
    expect(JSON.parse((premier.corps as { content: string }).content)).toMatchObject({
      empreinte: empreinteA,
      juge_le: iso(debut + 5_000),
    });

    const trace = JSON.parse(
      await readFile(join(config.resultats, 'depots', idA, teteA, '.verdict-publie'), 'utf8'),
    );
    expect(trace).toMatchObject({ juge_le: iso(debut + 5_000) });
    expect(trace.empreinte).toMatch(/^[0-9a-f]{64}$/);

    // un résultat du bilan le plus récent devient illisible : le plus ancien redevient candidat
    await writeFile(join(cheminEmpreinte(idA, teteA, empreinteA), `${jobNom}.json`), '{ tronqué', {
      mode: 0o600,
    });

    requetes.length = 0;
    blobsDemandes.length = 0;
    // une configuration neuve : rien en mémoire, comme après un redémarrage du service
    const redemarrage: Config = { ...config };
    expect(await api.publierDepots(redemarrage)).toBe(0);
    expect(blobsDemandes).toHaveLength(0);
    expect(requetes.filter(({ chemin }) => chemin?.startsWith(`/repos/${nomDepotA}/git/`))).toEqual(
      [],
    );
  });

  it('masque un jeton collé à un séparateur dans le journal publié (B2)', async () => {
    const jeton = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
    await publierTeteValide({ journal: `avant prefix_ghs_${jeton} puis ghs_${jeton}_x fin` });

    expect(await api.publierDepots(config)).toBe(1);

    const blob = requetes.find(({ chemin }) => chemin === routeGit(nomDepotA, 'git/blobs'));
    assert(blob, 'blob du verdict absent');
    const contenu = (blob.corps as { content: string }).content;
    expect(contenu).not.toContain(jeton);
    expect(contenu).toContain(`prefix_ghs_${MASK}`);
    expect(contenu).toContain(`ghs_${MASK}_x`);
  });

  it('une panne persistante de trace n’arrête ni le dépôt suivant ni le passage suivant (M1)', async () => {
    await publierTeteValide({ id: idA });
    await publierTeteValide({ id: idB, finJob: iso(debut + 2_000) });
    // la trace de la tête du premier dépôt est inécrivable : `rename` échouera à chaque passage
    await mkdir(join(config.resultats, 'depots', idA, teteA, '.verdict-publie'), { mode: 0o700 });

    const avertissements: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avertissements.push(args.map((v) => (typeof v === 'string' ? v : inspect(v))).join(' '));
    });

    // l'intention ne s'écrit pas : la tête du premier dépôt n'est pas publiée (D77.4-ab), et le
    // second dépôt passe quand même
    expect(await api.publierDepots(config)).toBe(1);
    const refsA = ({ methode, chemin }: Requete) =>
      methode === 'POST' && chemin === routeGit(nomDepotA, 'git/refs');
    expect(requetes.filter(refsA)).toHaveLength(0);
    expect(
      requetes.filter(
        ({ methode, chemin }) => methode === 'POST' && chemin === routeGit(nomDepotB, 'git/refs'),
      ),
    ).toHaveLength(1);
    expect(avertissements.join('\n')).toContain(idA);

    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes.filter(refsA)).toHaveLength(0);
    expect(requetes).toHaveLength(0);
  });

  it('ne publie pas deux fichiers de résultats valides intervertis (M2)', async () => {
    const autreJob = 'gate-22';
    await ecrireBilan(idA, teteA, empreinteA, {
      schema: 'aid-ci-bilan-depot/1',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      jobs: [jobNom, autreJob],
      conclusion: 'success',
    });
    const resultat = (job: string, fin: string) => ({
      schema: 'aid-ci-resultat-depot/1',
      depot: idA,
      tete: teteA,
      main: mainA,
      empreinte: empreinteA,
      job,
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: iso(debut),
      fin,
      invocation: 'd'.repeat(32),
      journal: 'journal ok',
    });
    // chaque fichier porte un résultat valide, mais celui de l'autre job
    await ecrireResultatJob(idA, teteA, empreinteA, jobNom, resultat(autreJob, iso(debut + 2_000)));
    await ecrireResultatJob(idA, teteA, empreinteA, autreJob, resultat(jobNom, iso(debut + 1_000)));

    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes).toHaveLength(0);
  });

  it('ne tient pas le verrou des résultats pendant le réseau, et s’arrête au premier échec d’API (M3)', async () => {
    await publierTeteValide({ finJob: iso(debut + 1_000) });
    await publierTeteValide({ tete: '9'.repeat(40), finJob: iso(debut + 2_000) });
    config.depots = [{ id: idA, nomDepot: nomDepotA }];
    pannesBlob.set(nomDepotA, { delai: 1_500, statut: 500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const publication = api.publierDepots(config);
    await vi.waitFor(() => expect(blobsDemandes).toHaveLength(1), { timeout: delaiObservation });

    const configAidboard: ConfigPublieur = {
      api: config.api,
      depot: 'exemple/aidboard',
      appId: config.appId,
      installationId: config.installationId,
      cle: config.cle,
      resultats: config.resultats,
      maintenant: () => maintenant,
    };
    const avant = performance.now();
    expect(await publierTout(configAidboard)).toBe(0);
    const ecoule = performance.now() - avant;

    expect(await publication).toBe(0);
    expect(ecoule).toBeLessThan(600);
    // la tête suivante du dépôt en panne attend le passage suivant
    expect(blobsDemandes).toEqual([nomDepotA]);
  });

  it('ne force la ref que sur « Reference already exists » (m1)', async () => {
    refusCreationRef = 'Validation Failed: ref invalide';
    await publierTeteValide();

    const avertissements: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avertissements.push(args.map((v) => (typeof v === 'string' ? v : inspect(v))).join(' '));
    });
    expect(await api.publierDepots(config)).toBe(0);

    expect(requetes.filter(({ methode }) => methode === 'PATCH')).toHaveLength(0);
    const texte = avertissements.join('\n');
    expect(texte).toContain('422');
    expect(texte).not.toContain('Validation Failed');
    expect(texte).not.toContain('ref invalide');
  });

  it('ne régresse pas quand la trace finale échoue, même après un redémarrage (B1, D77.4-ab)', async () => {
    config.depots = [{ id: idA, nomDepot: nomDepotA }];
    const dossierTete = join(config.resultats, 'depots', idA, teteA);
    const cheminTrace = join(dossierTete, '.verdict-publie');
    await publierTeteValide({
      main: '1'.repeat(40),
      empreinte: '1'.repeat(40),
      finJob: iso(debut + 1_000),
    });
    expect(await api.publierDepots(config)).toBe(1);

    // le bilan le plus récent est publié, mais l'écriture finale de sa trace échoue : le dossier
    // de la tête devient inécrivable pendant que le passage parle au réseau
    await publierTeteValide({
      main: '5'.repeat(40),
      empreinte: '5'.repeat(40),
      finJob: iso(debut + 5_000),
    });
    const avertissements: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avertissements.push(args.map((v) => (typeof v === 'string' ? v : inspect(v))).join(' '));
    });
    retardBlob.set(nomDepotA, 700);
    const passage = api.publierDepots(config);
    await vi.waitFor(() => expect(blobsDemandes).toHaveLength(2), { timeout: delaiObservation });
    retardBlob.delete(nomDepotA);
    await chmod(dossierTete, 0o500);
    expect(await passage).toBe(1);
    await chmod(dossierTete, 0o700);
    expect(avertissements.join('\n')).toContain(idA);

    // l'intention écrite avant le réseau a survécu : elle porte la date du verdict publié
    expect(JSON.parse(await readFile(cheminTrace, 'utf8'))).toMatchObject({
      juge_le: iso(debut + 5_000),
      publie: false,
    });

    // redémarrage, et le résultat du bilan le plus récent devient illisible : un bilan antérieur
    // ne reprend pas la main
    await publierTeteValide({
      main: '3'.repeat(40),
      empreinte: '3'.repeat(40),
      finJob: iso(debut + 3_000),
    });
    await writeFile(
      join(cheminEmpreinte(idA, teteA, '5'.repeat(40)), `${jobNom}.json`),
      '{ tronqué',
      { mode: 0o600 },
    );
    requetes.length = 0;
    blobsDemandes.length = 0;
    expect(await api.publierDepots({ ...config })).toBe(0);
    expect(blobsDemandes).toHaveLength(0);
    expect(requetes.filter(({ chemin }) => chemin?.startsWith(`/repos/${nomDepotA}/git/`))).toEqual(
      [],
    );
  });

  it('republie une intention restée non publiée, puis la marque publiée (B1, D77.4-ab)', async () => {
    config.depots = [{ id: idA, nomDepot: nomDepotA }];
    await publierTeteValide({ finJob: iso(debut + 1_000) });
    expect(await api.publierDepots(config)).toBe(1);

    const cheminTrace = join(config.resultats, 'depots', idA, teteA, '.verdict-publie');
    const trace = JSON.parse(await readFile(cheminTrace, 'utf8'));
    expect(trace.publie).toBe(true);
    // une publication interrompue : l'intention est sur le disque, la ref n'a peut-être rien reçu
    await writeFile(cheminTrace, JSON.stringify({ ...trace, publie: false }), { mode: 0o600 });

    requetes.length = 0;
    // un module neuf : rien en mémoire, comme après un redémarrage du service
    vi.resetModules();
    const neuf: PublieurDepots = await import(publieurModule);
    expect(await neuf.publierDepots(config)).toBe(1);
    expect(JSON.parse(await readFile(cheminTrace, 'utf8'))).toEqual({ ...trace, publie: true });
  });

  it('sérialise deux passages concurrents : la ref garde le verdict le plus récent (M3)', async () => {
    config.depots = [{ id: idA, nomDepot: nomDepotA }];
    await publierTeteValide({
      main: '1'.repeat(40),
      empreinte: '1'.repeat(40),
      finJob: iso(debut + 1_000),
    });

    // le premier passage est suspendu pendant le réseau
    retardBlob.set(nomDepotA, 700);
    const premier = api.publierDepots(config);
    await vi.waitFor(() => expect(blobsDemandes).toHaveLength(1), { timeout: delaiObservation });
    retardBlob.delete(nomDepotA);

    // pendant ce temps, un bilan plus récent arrive et un second passage démarre
    await publierTeteValide({
      main: '5'.repeat(40),
      empreinte: '5'.repeat(40),
      finJob: iso(debut + 5_000),
    });
    const second = api.publierDepots(config);

    expect(await premier).toBe(1);
    expect(await second).toBe(1);
    const porte = refsPubliees.get(`${nomDepotA}#refs/aid-ci/${teteA}`);
    assert(porte, 'ref de verdict absente');
    expect(JSON.parse(porte)).toMatchObject({ juge_le: iso(debut + 5_000) });
  });

  it('la boucle publie à l’intervalle configuré et s’arrête sur abandon', async () => {
    await publierTeteValide();
    const arret = new AbortController();
    const signal = AbortSignal.any([arret.signal, AbortSignal.timeout(delaiObservation + 1_000)]);
    const boucle = api.publieurDepots(config, signal);
    const fin = boucle.then(
      () => 'résolue',
      () => 'rejetée',
    );

    try {
      await vi.waitFor(
        () =>
          expect(
            requetes.some(
              ({ methode, chemin }) =>
                methode === 'POST' && chemin === routeGit(nomDepotA, 'git/refs'),
            ),
          ).toBe(true),
        { timeout: delaiObservation },
      );
    } finally {
      arret.abort();
      expect(await fin).toBe('résolue');
    }
  });
});
