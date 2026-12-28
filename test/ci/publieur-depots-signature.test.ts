import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, readFileSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Acceptation du 77.5.2 : signature SSH du commit de verdict par une clé du VPS (D77.5-d,
 * D77.5-ae à ai, mesure 2 du §6, B1 et N1 à N5 du §14 du brief 77.5).
 *
 * Faux serveur GitHub : il calcule les vrais SHA git des objets qu'il reçoit. Le commit est
 * reconstruit à partir du JSON reçu, COMME GitHub selon la mesure 2 : en-tête
 * `"gpgsig " + signature.replace(/\n/g, "\n ")`, sans retrait final, puis la ligne vide et le
 * message stocké tel quel. Le SHA rendu est celui de cet objet.
 *
 * Choix du testeur, fixés ici :
 * - Auteur et committer constants : `aid-ci <aid-ci@aid-ci.invalid>`, datés de `juge_le` tronqué
 *   à la seconde (ISO 8601 `Z` sans fraction dans l'API, `<epoch> +0000` dans l'objet).
 * - Message fixe : `aid-ci <conclusion> <tête>`, sans saut de ligne final (le même texte
 *   qu'aujourd'hui), stocké tel quel.
 * - Trace `.verdict-publie` : `{ empreinte, juge_le, publie, cle_signature }`, où
 *   `cle_signature` vaut `"SHA256:<base64 sans remplissage>"` (l'empreinte OpenSSH de la clé
 *   publique rendue par `ssh-keygen -y`) ou `null` si le verdict n'est pas signé. La mémoire
 *   du processus garde le même champ.
 * - Injections de `ConfigPublieurDepots` : `signature?: string` (chemin de la clé, absent = non
 *   signé), `chemin?: string` (le PATH exact donné à `ssh-keygen`, `CHEMIN_OUTILS` par défaut)
 *   et `delaiSignatureMs?: number` (délai borné de chaque appel à `ssh-keygen`). L'exécutable
 *   est cherché par son nom, `ssh-keygen`, dans ce PATH : les tests y posent un enveloppeur qui
 *   journalise ses arguments et son environnement, puis délègue au vrai `ssh-keygen`.
 * - Textes fixes, écrits par `console.warn` ou `console.error`, chacun contenu dans une ligne du
 *   journal (un préfixe est admis), jamais avec un SHA ni un texte rendus par GitHub :
 *   - clé refusée (une fois par passage, rien n'est publié pour aucun dépôt) :
 *     `Clé de signature des verdicts refusée : aucun verdict publié` ;
 *   - échec de `ssh-keygen -Y sign` : `Signature du verdict impossible pour le dépôt inscrit
 *     <id>` ;
 *   - SHA rendu différent du SHA local (blob, arbre ou commit) : `Objet de verdict divergent
 *     pour le dépôt inscrit <id>`.
 * - La clé est refusée si elle est lisible par le groupe ou les autres, si c'est un lien
 *   symbolique, si `ssh-keygen -y -P '' -f <clé>` échoue ou ne rend pas une ligne
 *   `ssh-ed25519 …`. Refusée, elle n'entraîne AUCUNE requête vers GitHub (pas même le jeton)
 *   ni aucune trace.
 * - Un blob ou un arbre divergent arrête la publication avant l'objet suivant.
 * - Le délai de `ssh-keygen` vaut pour la validation comme pour la signature ; les tests le
 *   fixent à 5 s (1,5 s dans le cas du `ssh-keygen` qui ne rend pas la main).
 * - Le propriétaire de la clé (`aid-ci-statut`) n'est pas testé : un test non root ne peut pas
 *   créer un fichier d'un autre propriétaire. Le mode 0400 de production est accepté.
 */

interface DepotInscrit {
  id: string;
  nomDepot: string;
}

interface Config {
  api: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  depots: DepotInscrit[];
  maintenant?: () => number;
  signature?: string;
  chemin?: string;
  delaiSignatureMs?: number;
}

interface PublieurDepots {
  publierDepots(config: Config, signal?: AbortSignal): Promise<number>;
}

interface Requete {
  methode: string;
  chemin: string;
  brut: string;
  corps: Record<string, unknown>;
  statut: number;
  reponse: Record<string, unknown>;
}

interface Identite {
  name?: unknown;
  email?: unknown;
  date?: unknown;
}

const idA = 'depot-a';
const idB = 'depot-b';
const nomDepotA = 'exemple/depot-a';
const nomDepotB = 'exemple/depot-b';
const teteA = 'a'.repeat(40);
const teteB = '9'.repeat(40);
const mainA = 'b'.repeat(40);
const empreinteA = 'c'.repeat(40);
const jobNom = 'gate-24';
const debut = Date.UTC(2026, 11, 7, 12);
const heure = 3_600_000;
const delaiTest = 30_000;
const routeJeton = '/app/installations/23/access_tokens';
const publieurModule = '../../ci/publieur-depots.js';

const NOM_AUTEUR = 'aid-ci';
const EMAIL_AUTEUR = 'aid-ci@aid-ci.invalid';
const REFUS_CLE = 'Clé de signature des verdicts refusée : aucun verdict publié';
const ECHEC_SIGNATURE = 'Signature du verdict impossible pour le dépôt inscrit';
const DIVERGENCE = 'Objet de verdict divergent pour le dépôt inscrit';
const ARMURE_RE =
  /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+\n-----END SSH SIGNATURE-----\n$/;

const iso = (ms: number) => new Date(ms).toISOString();
/** `juge_le` tronqué à la seconde, au format de l'API (N1). */
const isoSeconde = (ms: number) =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

let api: PublieurDepots;
let sshKeygenReel: string;
let pem: string;
let racine: string;
let serveur: Server | undefined;
let config: Config;
let maintenant: number;
let requetes: Requete[];
let objets: Map<string, { type: string; octets: Buffer }>;
let refs: Map<string, string>;
let divergence: null | 'blob' | 'arbre' | 'commit';
let refus401Commits: number;
let avertissements: string[];
let outils: string;
let journalArguments: string;
let journalEnvironnement: string;
let fichierMode: string;
let cleSignature: string;

function sha1Objet(type: string, octets: Buffer): string {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`${type} ${octets.length}\0`), octets]))
    .digest('hex');
}

function shaBlob(contenu: string): string {
  return sha1Objet('blob', Buffer.from(contenu, 'utf8'));
}

function octetsArbre(mode: string, nom: string, sha: string): Buffer {
  return Buffer.concat([Buffer.from(`${mode} ${nom}\0`), Buffer.from(sha, 'hex')]);
}

function shaArbre(blob: string): string {
  return sha1Objet('tree', octetsArbre('100644', 'verdict.json', blob));
}

function ligneIdentite(identite: Identite): string {
  const secondes = Date.parse(String(identite.date)) / 1000;
  if (!Number.isSafeInteger(secondes)) throw new Error('date invalide');
  return `${String(identite.name)} <${String(identite.email)}> ${secondes} +0000`;
}

/** Reconstruit l'objet commit comme GitHub (mesure 2 du §6). */
function reconstruireCommit(corps: Record<string, unknown>, diverger: boolean): Buffer {
  const parents = Array.isArray(corps.parents) ? (corps.parents as string[]) : [];
  const auteur = (corps.author ?? {
    name: 'aid-ci-app[bot]',
    email: 'app@example.invalid',
    date: isoSeconde(Date.now()),
  }) as Identite;
  const committer = (corps.committer ?? auteur) as Identite;
  let texte = `tree ${String(corps.tree)}\n`;
  for (const parent of parents) texte += `parent ${parent}\n`;
  texte += `author ${ligneIdentite(auteur)}\ncommitter ${ligneIdentite(committer)}\n`;
  if (typeof corps.signature === 'string') {
    const signature = diverger ? corps.signature.replace(/\n$/, '') : corps.signature;
    texte += `gpgsig ${signature.replace(/\n/g, '\n ')}\n`;
  }
  texte += `\n${String(corps.message)}`;
  return Buffer.from(texte, 'utf8');
}

function enregistrer(type: string, octets: Buffer): string {
  const sha = sha1Objet(type, octets);
  objets.set(sha, { type, octets });
  return sha;
}

async function ouvrirServeur(): Promise<string> {
  const instance = createServer((req, res) => {
    const traiter = async () => {
      let brut = '';
      for await (const morceau of req) brut += String(morceau);
      const corps = (brut ? JSON.parse(brut) : {}) as Record<string, unknown>;
      const url = req.url ?? '';
      let statut = 404;
      let reponse: Record<string, unknown> = {};
      let correspondance: RegExpMatchArray | null;

      if (req.method === 'POST' && url === routeJeton) {
        statut = 201;
        reponse = {
          token: `ghs_${randomBytes(20).toString('hex')}`,
          expires_at: iso(maintenant + heure),
        };
      } else if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/git\/blobs$/.test(url)) {
        if (typeof corps.content !== 'string' || corps.encoding !== 'utf-8') {
          statut = 422;
        } else {
          const octets = Buffer.from(corps.content, 'utf8');
          statut = 201;
          reponse = {
            sha: enregistrer(
              'blob',
              divergence === 'blob' ? Buffer.concat([octets, Buffer.from('\n')]) : octets,
            ),
          };
        }
      } else if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/git\/trees$/.test(url)) {
        const entrees = corps.tree as { path?: unknown; mode?: unknown; sha?: unknown }[];
        const entree = Array.isArray(entrees) && entrees.length === 1 ? entrees[0] : undefined;
        if (
          !entree ||
          typeof entree.sha !== 'string' ||
          !objets.has(entree.sha) ||
          typeof entree.path !== 'string' ||
          typeof entree.mode !== 'string'
        ) {
          statut = 422;
        } else {
          statut = 201;
          const mode = divergence === 'arbre' ? '100755' : entree.mode;
          reponse = { sha: enregistrer('tree', octetsArbre(mode, entree.path, entree.sha)) };
        }
      } else if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/git\/commits$/.test(url)) {
        if (refus401Commits > 0) {
          refus401Commits--;
          statut = 401;
          reponse = { message: 'Bad credentials' };
        } else if (typeof corps.tree !== 'string' || !objets.has(corps.tree)) {
          statut = 422;
        } else {
          try {
            statut = 201;
            reponse = {
              sha: enregistrer('commit', reconstruireCommit(corps, divergence === 'commit')),
            };
          } catch {
            statut = 422;
            reponse = {};
          }
        }
      } else if (
        req.method === 'POST' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs$/))
      ) {
        const cle = `${correspondance[1]!}#${String(corps.ref)}`;
        const sha = String(corps.sha);
        if (objets.get(sha)?.type !== 'commit') {
          statut = 422;
          reponse = { message: 'Object does not exist' };
        } else if (refs.has(cle)) {
          statut = 422;
          reponse = { message: 'Reference already exists' };
        } else {
          refs.set(cle, sha);
          statut = 201;
          reponse = { ref: corps.ref, object: { sha } };
        }
      } else if (
        req.method === 'PATCH' &&
        (correspondance = url.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/(aid-ci\/[0-9a-f]{40})$/))
      ) {
        const sha = String(corps.sha);
        if (objets.get(sha)?.type !== 'commit') {
          statut = 422;
        } else {
          refs.set(`${correspondance[1]!}#refs/${correspondance[2]!}`, sha);
          statut = 200;
          reponse = { ref: `refs/${correspondance[2]!}`, object: { sha } };
        }
      }

      requetes.push({ methode: req.method ?? '', chemin: url, brut, corps, statut, reponse });
      res.statusCode = statut;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reponse));
    };
    void traiter().catch(() => {
      res.statusCode = 400;
      res.end('{}');
    });
  });
  serveur = instance;
  await new Promise<void>((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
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

function dossierTete(id: string, tete: string): string {
  return join(config.resultats, 'depots', id, tete);
}

function cheminTrace(id: string, tete: string): string {
  return join(dossierTete(id, tete), '.verdict-publie');
}

/** Un bilan vert, son résultat de job et sa revue vide (77.5.1), sans quoi rien ne se publie. */
async function publierTeteValide(
  options: { id?: string; tete?: string; empreinte?: string; finJob?: number } = {},
) {
  const { id = idA, tete = teteA, empreinte = empreinteA, finJob = debut + 1_000 } = options;
  const dossier = join(dossierTete(id, tete), empreinte);
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  await writeFile(
    join(dossier, 'bilan.json'),
    JSON.stringify({
      schema: 'aid-ci-bilan-depot/1',
      depot: id,
      tete,
      main: mainA,
      empreinte,
      jobs: [jobNom],
      conclusion: 'success',
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(dossier, '_revue.json'),
    JSON.stringify({
      schema: 'aid-ci-revue-depot/1',
      depot: id,
      tete,
      main: mainA,
      empreinte,
      chemins: [],
      trop_large: false,
      illisible: false,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(dossier, `${jobNom}.json`),
    JSON.stringify({
      schema: 'aid-ci-resultat-depot/1',
      depot: id,
      tete,
      main: mainA,
      empreinte,
      job: jobNom,
      conclusion: 'success',
      raison: 'Sortie 0',
      debut: iso(debut),
      fin: iso(finJob),
      invocation: 'd'.repeat(32),
      journal: 'journal ok',
    }),
    { mode: 0o600 },
  );
}

/** Une clé générée par le vrai ssh-keygen ; ssh-keygen écrit aussi `<chemin>.pub`. */
function genererCle(chemin: string, type = 'ed25519', phrase = ''): void {
  execFileSync(
    sshKeygenReel,
    [
      '-q',
      '-t',
      type,
      ...(type === 'rsa' ? ['-b', '2048'] : []),
      '-N',
      phrase,
      '-C',
      'aid-ci-verdict',
      '-f',
      chemin,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
}

function clePublique(chemin: string): string {
  return readFileSync(`${chemin}.pub`, 'utf8').trim();
}

/** L'empreinte OpenSSH de la clé publique : `SHA256:` puis base64 sans remplissage. */
function empreinteCle(chemin: string): string {
  const blob = clePublique(chemin).split(' ')[1]!;
  const condensat = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
  return `SHA256:${condensat.replace(/=+$/, '')}`;
}

/** Remplace la clé configurée par une autre, au même chemin (rotation). */
async function remplacerCle(source: string): Promise<void> {
  await rm(cleSignature, { force: true });
  await copyFile(source, cleSignature);
  await chmod(cleSignature, 0o600);
  await copyFile(`${source}.pub`, `${cleSignature}.pub`);
}

function modeSignature(mode: string): Promise<void> {
  return writeFile(fichierMode, mode);
}

/** L'enveloppeur `ssh-keygen` du PATH de test : journal des arguments et de l'environnement. */
async function installerOutils(): Promise<void> {
  outils = join(racine, 'outils');
  journalArguments = join(racine, 'ssh-keygen.arguments');
  journalEnvironnement = join(racine, 'ssh-keygen.environnement');
  fichierMode = join(racine, 'ssh-keygen.mode');
  await mkdir(outils);
  const script = `#!/bin/bash
(IFS=$'\\x1f'; printf '%s\\n' "$*") >>'${journalArguments}'
{ export -p; printf -- '--fin--\\n'; } >>'${journalEnvironnement}'
mode=reel
if [[ -f '${fichierMode}' ]]; then mode=$(<'${fichierMode}'); fi
if [[ " $* " == *' -Y '* ]]; then
    case $mode in
        echec) exit 1 ;;
        code1) '${sshKeygenReel}' "$@"; exit 1 ;;
        sans-armure) printf 'pas une signature\\n'; exit 0 ;;
        sans-saut-final) sortie=$('${sshKeygenReel}' "$@") || exit $?; printf '%s' "$sortie"; exit 0 ;;
        bavard) printf 'Signing data on standard input\\nAvertissement sans effet\\n' >&2 ;;
        lent) exec /bin/sleep 30 ;;
    esac
fi
exec '${sshKeygenReel}' "$@"
`;
  await writeFile(join(outils, 'ssh-keygen'), script, { mode: 0o755 });
}

function appels(): string[][] {
  let texte = '';
  try {
    texte = readFileSync(journalArguments, 'utf8');
  } catch {
    return [];
  }
  return texte
    .split('\n')
    .filter(Boolean)
    .map((ligne) => ligne.split('\x1f'));
}

const appelsSignature = () => appels().filter((args) => args.includes('-Y'));
const appelsValidation = () => appels().filter((args) => args.includes('-y'));

function environnements(): Map<string, string | null>[] {
  let texte = '';
  try {
    texte = readFileSync(journalEnvironnement, 'utf8');
  } catch {
    return [];
  }
  return texte
    .split('--fin--\n')
    .filter((bloc) => bloc.trim())
    .map((bloc) => {
      const variables = new Map<string, string | null>();
      for (const ligne of bloc.split('\n')) {
        const lu = ligne.match(/^declare -x ([A-Za-z_][A-Za-z0-9_]*)(?:="(.*)")?$/);
        if (lu) variables.set(lu[1]!, lu[2] ?? null);
      }
      return variables;
    });
}

const parChemin = (suffixe: string) => (requete: Requete) =>
  requete.chemin.startsWith('/repos/') && requete.chemin.endsWith(suffixe);
const commits = () => requetes.filter((r) => r.methode === 'POST' && parChemin('/git/commits')(r));
const ecrituresRef = () =>
  requetes.filter(
    (r) =>
      (r.methode === 'POST' && parChemin('/git/refs')(r)) ||
      (r.methode === 'PATCH' && r.chemin.includes('/git/refs/')),
  );
const refPubliee = (nomDepot: string, tete: string) => refs.get(`${nomDepot}#refs/aid-ci/${tete}`);

async function lireTrace(id: string, tete: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(cheminTrace(id, tete), 'utf8')) as Record<string, unknown>;
}

/** Une copie sans les champs nommés. */
function sans<T extends object>(objet: T, ...champs: string[]): T {
  const copie = { ...objet } as Record<string, unknown>;
  for (const champ of champs) delete copie[champ];
  return copie as T;
}

async function existe(chemin: string): Promise<boolean> {
  return stat(chemin).then(
    () => true,
    () => false,
  );
}

/**
 * Preuve par git (D77.5-ai) : les objets reçus par le faux GitHub sont écrits dans un dépôt
 * temporaire, puis le commit est vérifié par `git verify-commit`, sans configuration système
 * ni globale, avec un HOME vide.
 */
async function prouverParGit(commit: string, cleAdmise: string) {
  const depot = await mkdtemp(join(racine, 'preuve-'));
  const domicile = await mkdtemp(join(racine, 'domicile-'));
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: domicile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (args: string[], input?: Buffer) =>
    spawnSync('git', ['-C', depot, ...args], { env, input, encoding: 'buffer' });
  expect(git(['init', '-q']).status).toBe(0);
  for (const [sha, { type, octets }] of objets) {
    const ecrit = git(['hash-object', '-w', '-t', type, '--literally', '--stdin'], octets);
    expect(ecrit.status).toBe(0);
    expect(ecrit.stdout.toString().trim()).toBe(sha);
  }
  const signataires = join(racine, `signataires-${randomBytes(4).toString('hex')}`);
  await writeFile(signataires, `${EMAIL_AUTEUR} ${clePublique(cleAdmise)}\n`);
  const verification = git([
    '-c',
    'gpg.format=ssh',
    '-c',
    `gpg.ssh.allowedSignersFile=${signataires}`,
    'verify-commit',
    commit,
  ]);
  const arbre = git(['ls-tree', commit]).stdout.toString();
  return { code: verification.status, arbre, git };
}

beforeAll(async () => {
  api = (await import(publieurModule)) as PublieurDepots;
  sshKeygenReel = execFileSync('/bin/sh', ['-c', 'command -v ssh-keygen'], {
    encoding: 'utf8',
  }).trim();
  pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}, delaiTest);

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-signature-'));
  requetes = [];
  objets = new Map();
  refs = new Map();
  divergence = null;
  refus401Commits = 0;
  maintenant = debut;
  avertissements = [];
  const noter = (...args: unknown[]) => {
    avertissements.push(args.map((v) => (typeof v === 'string' ? v : inspect(v))).join(' '));
  };
  vi.spyOn(console, 'warn').mockImplementation(noter);
  vi.spyOn(console, 'error').mockImplementation(noter);
  await installerOutils();
  const cle = join(racine, 'app.pem');
  await writeFile(cle, pem, { mode: 0o600 });
  cleSignature = join(racine, 'verdict_ed25519');
  genererCle(cleSignature);
  config = {
    api: await ouvrirServeur(),
    appId: 17,
    installationId: 23,
    cle,
    resultats: join(racine, 'resultats'),
    depots: [{ id: idA, nomDepot: nomDepotA }],
    maintenant: () => maintenant,
    signature: cleSignature,
    chemin: outils,
    delaiSignatureMs: 5_000,
  };
  await mkdir(config.resultats);
}, delaiTest);

afterEach(async () => {
  try {
    await fermerServeur();
    if (racine) await rm(racine, { recursive: true, force: true });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, delaiTest);

describe('validation de la clé de signature (D77.5-ae, N2, N4)', { timeout: delaiTest }, () => {
  it.each([0o600, 0o400])(
    'accepte une vraie clé ed25519 sans phrase de passe (mode %o)',
    async (mode) => {
      await chmod(cleSignature, mode);
      await publierTeteValide();

      expect(await api.publierDepots(config)).toBe(1);
      expect(commits()).toHaveLength(1);
      expect(typeof commits()[0]!.corps.signature).toBe('string');
      expect(refPubliee(nomDepotA, teteA)).toBe(commits()[0]!.reponse.sha);
    },
  );

  const refus: [string, () => Promise<void>][] = [
    ['lisible par le groupe', () => chmod(cleSignature, 0o640)],
    ['lisible par les autres', () => chmod(cleSignature, 0o604)],
    [
      'lien symbolique vers une clé valide',
      async () => {
        const cible = join(racine, 'cible_ed25519');
        genererCle(cible);
        await rm(cleSignature);
        await symlink(cible, cleSignature);
      },
    ],
    [
      'clé RSA',
      async () => {
        await rm(cleSignature);
        await rm(`${cleSignature}.pub`);
        genererCle(cleSignature, 'rsa');
      },
    ],
    [
      'clé ECDSA',
      async () => {
        await rm(cleSignature);
        await rm(`${cleSignature}.pub`);
        genererCle(cleSignature, 'ecdsa');
      },
    ],
    [
      'clé avec phrase de passe',
      async () => {
        await rm(cleSignature);
        await rm(`${cleSignature}.pub`);
        genererCle(cleSignature, 'ed25519', 'phrase-de-test');
      },
    ],
    [
      'fichier qui n’est pas une clé',
      async () => {
        await rm(cleSignature);
        await writeFile(cleSignature, 'ceci n’est pas une clé\n', { mode: 0o600 });
      },
    ],
    ['fichier absent', () => unlink(cleSignature)],
  ];

  it.each(refus)(
    'refuse une clé (%s) : texte fixe, aucune requête, aucune intention, aucun dépôt publié',
    async (_cas, preparer) => {
      config.depots = [
        { id: idA, nomDepot: nomDepotA },
        { id: idB, nomDepot: nomDepotB },
      ];
      await preparer();
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idB, tete: teteB });

      expect(await api.publierDepots(config)).toBe(0);

      expect(requetes).toEqual([]);
      expect(await existe(cheminTrace(idA, teteA))).toBe(false);
      expect(await existe(cheminTrace(idB, teteB))).toBe(false);
      expect(appelsSignature()).toEqual([]);
      expect(avertissements.filter((ligne) => ligne.includes(REFUS_CLE))).toHaveLength(1);
      expect(avertissements.join('\n')).not.toMatch(/PRIVATE KEY|phrase-de-test/);
    },
  );

  it('valide la clé une seule fois par passage, quel que soit le nombre de dépôts', async () => {
    config.depots = [
      { id: idA, nomDepot: nomDepotA },
      { id: idB, nomDepot: nomDepotB },
    ];
    await publierTeteValide({ id: idA, tete: teteA });
    await publierTeteValide({ id: idB, tete: teteB });

    expect(await api.publierDepots(config)).toBe(2);
    expect(appelsValidation()).toHaveLength(1);
    expect(appelsSignature()).toHaveLength(2);
    // N4 : la validation est exactement `ssh-keygen -y -P '' -f <clé>`.
    expect([...appelsValidation()[0]!].sort()).toEqual(['-y', '-P', '', '-f', cleSignature].sort());

    // passage suivant : la clé est relue, une fois, sans rien republier
    await publierTeteValide({ id: idA, tete: teteA, finJob: debut + 5_000 });
    expect(await api.publierDepots(config)).toBe(1);
    expect(appelsValidation()).toHaveLength(2);
  });
});

describe('transition (D77.5-af)', { timeout: delaiTest }, () => {
  it('sans signature : ssh-keygen n’est jamais lancé, le commit est celui d’aujourd’hui', async () => {
    delete config.signature;
    await publierTeteValide();

    expect(await api.publierDepots(config)).toBe(1);
    expect(appels()).toEqual([]);
    expect(commits().map(({ corps }) => corps)).toEqual([
      {
        message: `aid-ci success ${teteA}`,
        tree: expect.any(String),
        parents: [],
      },
    ]);
    // B1 : la trace d'un verdict non signé porte `cle_signature: null`.
    expect(await lireTrace(idA, teteA)).toMatchObject({ publie: true, cle_signature: null });
  });

  it('un échec de ssh-keygen -Y sign ne publie rien pour ce dépôt, le passage suivant publie', async () => {
    await publierTeteValide();
    await modeSignature('echec');

    expect(await api.publierDepots(config)).toBe(0);
    expect(commits()).toEqual([]);
    expect(ecrituresRef()).toEqual([]);
    expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);

    await modeSignature('reel');
    expect(await api.publierDepots(config)).toBe(1);
    expect(commits()).toHaveLength(1);
    expect(typeof commits()[0]!.corps.signature).toBe('string');
    expect(refPubliee(nomDepotA, teteA)).toBe(commits()[0]!.reponse.sha);
  });
});

describe('commit entièrement déterminé (D77.5-ag, N1)', { timeout: delaiTest }, () => {
  it('envoie arbre, aucun parent, auteur et committer constants datés de juge_le tronqué, message fixe et signature', async () => {
    const fin = debut + 1_789;
    await publierTeteValide({ finJob: fin });
    // l'instant de publication n'entre pas dans le commit
    maintenant = debut + 5 * heure;

    expect(await api.publierDepots(config)).toBe(1);

    const blob = requetes.find((r) => r.methode === 'POST' && parChemin('/git/blobs')(r));
    assert(blob, 'blob absent');
    const contenu = String(blob.corps.content);
    expect(JSON.parse(contenu)).toMatchObject({ schema: 'aid-ci-verdict/2', juge_le: iso(fin) });
    expect(blob.reponse.sha).toBe(shaBlob(contenu));

    const arbre = requetes.find((r) => r.methode === 'POST' && parChemin('/git/trees')(r));
    assert(arbre, 'arbre absent');
    expect(arbre.corps).toEqual({
      tree: [{ path: 'verdict.json', mode: '100644', type: 'blob', sha: shaBlob(contenu) }],
    });
    expect(arbre.reponse.sha).toBe(shaArbre(shaBlob(contenu)));

    const date = isoSeconde(fin);
    expect(date).toBe('2026-12-07T12:00:01Z');
    expect(commits().map(({ corps }) => corps)).toEqual([
      {
        message: `aid-ci success ${teteA}`,
        tree: shaArbre(shaBlob(contenu)),
        parents: [],
        author: { name: NOM_AUTEUR, email: EMAIL_AUTEUR, date },
        committer: { name: NOM_AUTEUR, email: EMAIL_AUTEUR, date },
        signature: expect.stringMatching(ARMURE_RE),
      },
    ]);
    const objet = objets.get(String(commits()[0]!.reponse.sha));
    assert(objet, 'commit absent');
    const secondes = Math.floor(fin / 1000);
    expect(objet.octets.toString('utf8')).toMatch(
      new RegExp(
        `^tree ${shaArbre(shaBlob(contenu))}\\nauthor aid-ci <aid-ci@aid-ci\\.invalid> ${secondes} \\+0000\\n` +
          `committer aid-ci <aid-ci@aid-ci\\.invalid> ${secondes} \\+0000\\ngpgsig `,
      ),
    );
    expect(objet.octets.toString('utf8').endsWith(`\n\naid-ci success ${teteA}`)).toBe(true);
  });

  it.each([
    ['blob', '/git/trees'],
    ['arbre', '/git/commits'],
  ] as const)(
    'un SHA de %s différent du calcul local arrête la publication, sans aucune ref',
    async (objet, suivant) => {
      await publierTeteValide();
      divergence = objet;

      expect(await api.publierDepots(config)).toBe(0);

      expect(requetes.filter(parChemin(suivant))).toEqual([]);
      expect(commits()).toEqual([]);
      expect(ecrituresRef()).toEqual([]);
      expect(refs.size).toBe(0);
      const journal = avertissements.join('\n');
      expect(journal).toContain(`${DIVERGENCE} ${idA}`);
      for (const requete of requetes) {
        if (typeof requete.reponse.sha === 'string') {
          expect(journal).not.toContain(requete.reponse.sha);
        }
      }
    },
  );
});

describe('signature et SHA du commit (D77.5-ah, mesure 2)', { timeout: delaiTest }, () => {
  it('SHA égal : la ref est créée, puis mise à jour par un commit signé pour un nouveau jugement', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    const premier = commits()[0];
    assert(premier, 'premier commit absent');
    expect(refPubliee(nomDepotA, teteA)).toBe(premier.reponse.sha);
    expect(
      ecrituresRef().map(({ methode, statut, corps }) => [methode, statut, corps.sha]),
    ).toEqual([['POST', 201, premier.reponse.sha]]);

    await publierTeteValide({ empreinte: '1'.repeat(40), finJob: debut + 5_000 });
    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(1);
    const second = commits()[0];
    assert(second, 'second commit absent');
    expect(second.corps.signature).toMatch(ARMURE_RE);
    expect(ecrituresRef().map(({ methode, statut }) => [methode, statut])).toEqual([
      ['POST', 422],
      ['PATCH', 200],
    ]);
    expect(refPubliee(nomDepotA, teteA)).toBe(second.reponse.sha);
  });

  it('le faux GitHub fait diverger le SHA du commit : aucune ref créée ni mise à jour, texte fixe', async () => {
    await publierTeteValide();
    divergence = 'commit';

    expect(await api.publierDepots(config)).toBe(0);
    expect(commits()).toHaveLength(1);
    expect(ecrituresRef()).toEqual([]);
    expect(refs.size).toBe(0);
    const journal = avertissements.join('\n');
    expect(journal).toContain(`${DIVERGENCE} ${idA}`);
    expect(journal).not.toContain(String(commits()[0]!.reponse.sha));
    // l'intention reste à `publie: false`, avec la clé qui aurait signé
    expect(await lireTrace(idA, teteA)).toMatchObject({
      publie: false,
      cle_signature: empreinteCle(cleSignature),
    });

    // une ref déjà publiée n'est pas mise à jour non plus
    divergence = null;
    expect(await api.publierDepots(config)).toBe(1);
    const publie = refPubliee(nomDepotA, teteA);
    assert(publie, 'ref absente');
    await publierTeteValide({ empreinte: '1'.repeat(40), finJob: debut + 5_000 });
    divergence = 'commit';
    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(0);
    expect(ecrituresRef()).toEqual([]);
    expect(refPubliee(nomDepotA, teteA)).toBe(publie);
  });

  it('la signature envoyée a l’armure SSH et se termine par un saut de ligne', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    const signature = String(commits()[0]!.corps.signature);
    expect(signature.startsWith('-----BEGIN SSH SIGNATURE-----\n')).toBe(true);
    expect(signature.endsWith('\n-----END SSH SIGNATURE-----\n')).toBe(true);
    expect(signature).toMatch(ARMURE_RE);
  });

  it('une ref déjà publiée n’est jamais remplacée par un verdict non signé quand signature est présent', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    const publie = refPubliee(nomDepotA, teteA);

    // la clé devient invalide, et un nouveau jugement arrive : aucun repli non signé
    await chmod(cleSignature, 0o644);
    await publierTeteValide({ empreinte: '1'.repeat(40), finJob: debut + 5_000 });
    requetes.length = 0;
    expect(await api.publierDepots(config)).toBe(0);
    expect(requetes).toEqual([]);
    expect(refPubliee(nomDepotA, teteA)).toBe(publie);

    // clé rétablie : le nouveau jugement est publié, signé
    await chmod(cleSignature, 0o600);
    expect(await api.publierDepots(config)).toBe(1);
    expect(commits().every(({ corps }) => typeof corps.signature === 'string')).toBe(true);
  });
});

describe('preuve par git (D77.5-ai)', { timeout: delaiTest }, () => {
  it('git verify-commit vérifie le commit publié avec la clé du VPS, et le refuse avec une autre', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    const commit = refPubliee(nomDepotA, teteA);
    assert(commit, 'ref absente');

    const bonne = await prouverParGit(commit, cleSignature);
    expect(bonne.code).toBe(0);

    const blob = requetes.find((r) => r.methode === 'POST' && parChemin('/git/blobs')(r));
    assert(blob, 'blob absent');
    const contenu = String(blob.corps.content);
    expect(bonne.arbre).toBe(`100644 blob ${shaBlob(contenu)}\tverdict.json\n`);
    const lu = bonne.git(['cat-file', 'blob', shaBlob(contenu)]).stdout.toString('utf8');
    expect(lu).toBe(contenu);
    expect(JSON.parse(lu)).toMatchObject({
      schema: 'aid-ci-verdict/2',
      depot: idA,
      tete: teteA,
      conclusion: 'success',
    });

    const autre = join(racine, 'autre_ed25519');
    genererCle(autre);
    expect((await prouverParGit(commit, autre)).code).not.toBe(0);
  });
});

describe('déterminisme (N1)', { timeout: delaiTest }, () => {
  it('deux publications du même verdict avec la même clé donnent le même commit', async () => {
    await publierTeteValide({ finJob: debut + 1_234 });
    expect(await api.publierDepots(config)).toBe(1);
    const premier = commits()[0];
    assert(premier, 'premier commit absent');
    expect(premier.corps.signature).toMatch(ARMURE_RE);

    // trace effacée, processus neuf, une heure plus tard : le même verdict est republié
    await rm(cheminTrace(idA, teteA));
    maintenant = debut + 2 * heure;
    requetes.length = 0;
    vi.resetModules();
    const neuf = (await import(publieurModule)) as PublieurDepots;
    expect(await neuf.publierDepots(config)).toBe(1);
    const second = commits()[0];
    assert(second, 'second commit absent');
    expect(second.brut).toBe(premier.brut);
    expect(second.reponse.sha).toBe(premier.reponse.sha);
    expect(refPubliee(nomDepotA, teteA)).toBe(premier.reponse.sha);
  });

  it('une reprise après 401 renvoie exactement le même objet, signé une seule fois', async () => {
    await publierTeteValide();
    refus401Commits = 1;

    expect(await api.publierDepots(config)).toBe(1);

    const envoyes = commits();
    expect(envoyes.map(({ statut }) => statut)).toEqual([401, 201]);
    expect(envoyes[1]!.brut).toBe(envoyes[0]!.brut);
    expect(appelsSignature()).toHaveLength(1);
    expect(refPubliee(nomDepotA, teteA)).toBe(envoyes[1]!.reponse.sha);
  });
});

describe('sous-processus ssh-keygen (N3)', { timeout: delaiTest }, () => {
  it('sans SSH_AUTH_SOCK ni SSH_ASKPASS, avec le PATH maîtrisé, en signant l’entrée standard', async () => {
    vi.stubEnv('SSH_AUTH_SOCK', join(racine, 'agent-factice'));
    vi.stubEnv('SSH_ASKPASS', '/bin/false');
    vi.stubEnv('AID_CI_TEMOIN_ENVIRONNEMENT', 'valeur-temoin');
    await publierTeteValide();

    expect(await api.publierDepots(config)).toBe(1);

    const vus = environnements();
    expect(vus).toHaveLength(appels().length);
    expect(vus.length).toBeGreaterThanOrEqual(2);
    for (const variables of vus) {
      expect(variables.has('SSH_AUTH_SOCK')).toBe(false);
      expect(variables.has('SSH_ASKPASS')).toBe(false);
      expect(variables.has('AID_CI_TEMOIN_ENVIRONNEMENT')).toBe(false);
      expect(variables.get('PATH')).toBe(outils);
    }
    // entrée et sortie standard, sans fichier : `-Y sign -n git -f <clé>`, rien d'autre
    expect(appelsSignature()).toHaveLength(1);
    expect([...appelsSignature()[0]!].sort()).toEqual(
      ['-Y', 'sign', '-n', 'git', '-f', cleSignature].sort(),
    );
  });

  it('un texte sur stderr avec un code 0 et une sortie bien formée est un succès', async () => {
    await publierTeteValide();
    await modeSignature('bavard');

    expect(await api.publierDepots(config)).toBe(1);
    expect(commits()[0]!.corps.signature).toMatch(ARMURE_RE);
    const commit = refPubliee(nomDepotA, teteA);
    assert(commit, 'ref absente');
    expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
  });

  it.each([
    ['code non nul avec une signature valide', 'code1'],
    ['code 0 sans armure', 'sans-armure'],
    ['armure sans saut de ligne final', 'sans-saut-final'],
    ['code non nul sans sortie', 'echec'],
  ])('%s : échec, rien n’est publié pour ce dépôt', async (_cas, mode) => {
    await publierTeteValide();
    await modeSignature(mode);

    expect(await api.publierDepots(config)).toBe(0);
    expect(commits()).toEqual([]);
    expect(ecrituresRef()).toEqual([]);
    expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
  });

  it('un ssh-keygen qui ne rend pas la main est arrêté au délai borné', async () => {
    await publierTeteValide();
    await modeSignature('lent');
    config.delaiSignatureMs = 1_500;

    const depart = performance.now();
    expect(await api.publierDepots(config)).toBe(0);
    expect(performance.now() - depart).toBeLessThan(10_000);
    expect(commits()).toEqual([]);
    expect(ecrituresRef()).toEqual([]);
    expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
  });

  it('sans PATH injecté, ssh-keygen est pris dans CHEMIN_OUTILS et signe', async () => {
    delete config.chemin;
    await publierTeteValide();

    expect(await api.publierDepots(config)).toBe(1);
    const commit = refPubliee(nomDepotA, teteA);
    assert(commit, 'ref absente');
    expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
  });
});

describe(
  'B1 : republication à l’activation ou à la rotation de la clé',
  { timeout: delaiTest },
  () => {
    it('la trace d’un verdict signé porte l’empreinte de la clé publique', async () => {
      await publierTeteValide();
      expect(await api.publierDepots(config)).toBe(1);

      const trace = await lireTrace(idA, teteA);
      expect(trace).toEqual({
        empreinte: expect.stringMatching(/^[0-9a-f]{64}$/),
        juge_le: iso(debut + 1_000),
        publie: true,
        cle_signature: empreinteCle(cleSignature),
      });
      expect(trace.cle_signature).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    });

    it('publié non signé, puis clé ajoutée dans le même processus : republié signé une seule fois', async () => {
      delete config.signature;
      await publierTeteValide();
      expect(await api.publierDepots(config)).toBe(1);
      expect(await lireTrace(idA, teteA)).toMatchObject({ publie: true, cle_signature: null });

      // même configuration, donc même mémoire du processus
      config.signature = cleSignature;
      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(1);
      expect(commits()).toHaveLength(1);
      expect(commits()[0]!.corps.signature).toMatch(ARMURE_RE);
      expect(refPubliee(nomDepotA, teteA)).toBe(commits()[0]!.reponse.sha);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(cleSignature),
      });

      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(0);
      expect(requetes).toEqual([]);
    });

    it('publié non signé, puis clé ajoutée après un redémarrage : republié signé une seule fois', async () => {
      const sansSignature = sans(config, 'signature');
      await publierTeteValide();
      expect(await api.publierDepots(sansSignature)).toBe(1);

      vi.resetModules();
      const redemarre = (await import(publieurModule)) as PublieurDepots;
      const apres = { ...config };
      requetes.length = 0;
      expect(await redemarre.publierDepots(apres)).toBe(1);
      expect(commits()[0]!.corps.signature).toMatch(ARMURE_RE);

      requetes.length = 0;
      expect(await redemarre.publierDepots(apres)).toBe(0);
      expect(requetes).toEqual([]);
      requetes.length = 0;
      vi.resetModules();
      const neuf = (await import(publieurModule)) as PublieurDepots;
      expect(await neuf.publierDepots({ ...config })).toBe(0);
      expect(requetes).toEqual([]);
    });

    it('changement de clé au même chemin : republié une fois, signé par la nouvelle clé', async () => {
      await publierTeteValide();
      expect(await api.publierDepots(config)).toBe(1);

      const nouvelle = join(racine, 'nouvelle_ed25519');
      genererCle(nouvelle);
      await remplacerCle(nouvelle);
      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(1);
      const commit = refPubliee(nomDepotA, teteA);
      assert(commit, 'ref absente');
      expect(commit).toBe(commits()[0]!.reponse.sha);
      expect((await prouverParGit(commit, nouvelle)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(nouvelle),
      });

      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(0);
      expect(requetes).toEqual([]);
      expect(await api.publierDepots({ ...config })).toBe(0);
      expect(requetes).toEqual([]);
    });

    it.each([
      [
        'sans cle_signature',
        (trace: Record<string, unknown>) => {
          return sans(trace, 'cle_signature');
        },
      ],
      [
        'sans cle_signature ni publie',
        (trace: Record<string, unknown>) => {
          return sans(trace, 'cle_signature', 'publie');
        },
      ],
    ])(
      'une trace d’un format antérieur (%s) vaut non signée : republiée une fois avec signature',
      async (_cas, ancienne) => {
        const sansSignature = sans(config, 'signature');
        await publierTeteValide();
        expect(await api.publierDepots(sansSignature)).toBe(1);
        const trace = ancienne(await lireTrace(idA, teteA));
        await writeFile(cheminTrace(idA, teteA), JSON.stringify(trace), { mode: 0o600 });

        // sans signature, la trace ancienne n'entraîne aucune republication
        requetes.length = 0;
        vi.resetModules();
        const sansCle = (await import(publieurModule)) as PublieurDepots;
        expect(await sansCle.publierDepots({ ...sansSignature })).toBe(0);
        expect(requetes).toEqual([]);

        // avec signature, elle est republiée une seule fois
        vi.resetModules();
        const avecCle = (await import(publieurModule)) as PublieurDepots;
        expect(await avecCle.publierDepots({ ...config })).toBe(1);
        expect(commits()[0]!.corps.signature).toMatch(ARMURE_RE);
        requetes.length = 0;
        vi.resetModules();
        const neuf = (await import(publieurModule)) as PublieurDepots;
        expect(await neuf.publierDepots({ ...config })).toBe(0);
        expect(requetes).toEqual([]);
      },
    );

    it('sans signature, une trace non signée n’entraîne aucune republication', async () => {
      const sansSignature = sans(config, 'signature');
      await publierTeteValide();
      expect(await api.publierDepots(sansSignature)).toBe(1);

      requetes.length = 0;
      expect(await api.publierDepots(sansSignature)).toBe(0);
      expect(await api.publierDepots({ ...sansSignature })).toBe(0);
      expect(requetes).toEqual([]);
      expect(appels()).toEqual([]);
    });
  },
);

/*
 * Retours de Codex, passe 1 (tri D77.5-al à ap, §15 du brief 77.5). Choix du testeur :
 * - « requête de publication » : toute requête sous `/repos/<dépôt>/git/` (blob, arbre, commit,
 *   ref). Une signature qui ne vient pas de la clé validée, ou une date hors plage, n'en émet
 *   aucune pour ce dépôt ; le jeton de l'App n'est pas contraint ;
 * - l'échec de D77.5-al et de D77.5-ap a le texte fixe de l'échec de signature
 *   (`Signature du verdict impossible pour le dépôt inscrit <id>`), et la trace de ce dépôt ne
 *   passe jamais à `publie: true` ;
 * - une réponse perdue est simulée en enveloppant `fetch` : la requête atteint le faux GitHub,
 *   qui l'applique, puis le publieur reçoit une erreur réseau ;
 * - un passage est suspendu sur une requête réseau, par la même enveloppe de `fetch`, pour
 *   modifier `config` entre deux dépôts, donc après la validation de la clé ;
 * - D77.5-ap : bornes testées sans ambiguïté de troncature, 1970-01-01T00:00:00.000Z et
 *   9999-12-31T23:59:59.000Z acceptés, 1969-12-31T23:59:59.999Z et +010000-01-01T00:00:00.000Z
 *   refusés. Chaque test met un dépôt dans la plage et un dépôt hors plage dans le même
 *   passage : l'échec ne touche que ce dépôt.
 */

const requetesDepot = (nomDepot: string) =>
  requetes.filter((r) => r.chemin.startsWith(`/repos/${nomDepot}/git/`));

/** Une copie de la clé configurée et de sa clé publique, pour la rétablir plus tard. */
async function copierCle(nom: string): Promise<string> {
  const copie = join(racine, nom);
  await copyFile(cleSignature, copie);
  await chmod(copie, 0o600);
  await copyFile(`${cleSignature}.pub`, `${copie}.pub`);
  return copie;
}

/** Remplace l'enveloppeur `ssh-keygen` du PATH de test par un script sans journal. */
async function enveloppeur(corps: string): Promise<void> {
  await writeFile(join(outils, 'ssh-keygen'), `#!/bin/bash\n${corps}\n`, { mode: 0o755 });
}

/**
 * Enveloppe `fetch` : chaque requête atteint le faux GitHub ; `apres` voit la méthode, le chemin
 * et le statut, et peut rendre `'perdre'` pour que le publieur reçoive une erreur réseau.
 */
function envelopperFetch(
  apres: (methode: string, chemin: string, statut: number) => void | 'perdre',
): void {
  const reel = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (entree: string | URL | Request, init?: RequestInit) => {
      const reponse = await reel(entree, init);
      const adresse = entree instanceof Request ? entree.url : String(entree);
      const methode = init?.method ?? (entree instanceof Request ? entree.method : 'GET');
      if (apres(methode, new URL(adresse).pathname, reponse.status) === 'perdre') {
        await reponse.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed');
      }
      return reponse;
    },
  );
}

/** Une tête valide dont le job finit à `fin`, et commence au même instant. */
async function publierTeteDatee(options: { id: string; tete: string; fin: number }) {
  await publierTeteValide({ id: options.id, tete: options.tete, finJob: options.fin });
  const fichier = join(dossierTete(options.id, options.tete), empreinteA, `${jobNom}.json`);
  const resultat = JSON.parse(await readFile(fichier, 'utf8')) as Record<string, unknown>;
  await writeFile(fichier, JSON.stringify({ ...resultat, debut: iso(options.fin) }), {
    mode: 0o600,
  });
}

async function tracePubliee(id: string, tete: string): Promise<boolean> {
  if (!(await existe(cheminTrace(id, tete)))) return false;
  return (await lireTrace(id, tete)).publie === true;
}

describe(
  'la signature vient de la clé validée pour le passage (D77.5-al)',
  { timeout: delaiTest },
  () => {
    it('l’enveloppeur signe avec une autre clé que celle validée : rien n’est publié, texte fixe', async () => {
      const autre = join(racine, 'autre_ed25519');
      genererCle(autre);
      await enveloppeur(`if [[ " $* " == *' -Y '* ]]; then
    args=(); suivant=0
    for a in "$@"; do
        if (( suivant )); then args+=('${autre}'); suivant=0; else args+=("$a"); fi
        if [[ $a == -f ]]; then suivant=1; fi
    done
    exec '${sshKeygenReel}' "\${args[@]}"
fi
exec '${sshKeygenReel}' "$@"`);
      await publierTeteValide();

      expect(await api.publierDepots(config)).toBe(0);

      expect(requetesDepot(nomDepotA)).toEqual([]);
      expect(refs.size).toBe(0);
      expect(await tracePubliee(idA, teteA)).toBe(false);
      expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
    });

    it('la clé est remplacée entre la validation et la signature du second dépôt : ce dépôt n’est pas publié', async () => {
      config.depots = [
        { id: idA, nomDepot: nomDepotA },
        { id: idB, nomDepot: nomDepotB },
      ];
      const autre = join(racine, 'autre_ed25519');
      genererCle(autre);
      const compteur = join(racine, 'signatures.compte');
      // au second `-Y sign`, la clé configurée et sa clé publique sont remplacées par une autre
      // paire, au même chemin (ssh-keygen -Y sign refuse une clé publique qui ne correspond pas)
      await enveloppeur(`if [[ " $* " == *' -Y '* ]]; then
    n=0; if [[ -f '${compteur}' ]]; then n=$(<'${compteur}'); fi
    n=$((n + 1)); printf '%s' "$n" >'${compteur}'
    if (( n == 2 )); then
        /bin/cp -f '${autre}' '${cleSignature}.nouvelle' &&
            /bin/chmod 600 '${cleSignature}.nouvelle' &&
            /bin/cp -f '${autre}.pub' '${cleSignature}.pub.nouvelle' &&
            /bin/mv -f '${cleSignature}.pub.nouvelle' '${cleSignature}.pub' &&
            /bin/mv -f '${cleSignature}.nouvelle' '${cleSignature}' || exit 99
    fi
fi
exec '${sshKeygenReel}' "$@"`);
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idB, tete: teteB });
      const empreinteValidee = empreinteCle(cleSignature);
      const empreinteAutre = empreinteCle(autre);

      expect(await api.publierDepots(config)).toBe(1);
      // la substitution a bien eu lieu, au second `-Y sign`
      expect(readFileSync(compteur, 'utf8')).toBe('2');
      expect(readFileSync(cleSignature, 'utf8')).toBe(readFileSync(autre, 'utf8'));
      expect(empreinteCle(cleSignature)).toBe(empreinteAutre);

      // le premier dépôt est publié, signé par la clé validée
      const commitA = refPubliee(nomDepotA, teteA);
      assert(commitA, 'ref du premier dépôt absente');
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteValidee,
      });
      // le second, signé par une autre clé, ne l'est pas
      expect(requetesDepot(nomDepotB)).toEqual([]);
      expect(refPubliee(nomDepotB, teteB)).toBeUndefined();
      expect(await tracePubliee(idB, teteB)).toBe(false);
      expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idB}`);
    });
  },
);

describe(
  'la mémoire ne masque pas une intention plus récente (D77.5-am)',
  { timeout: delaiTest },
  () => {
    it('publié avec A, puis B avec la réponse du PATCH perdue, puis retour à A : republié signé par A', async () => {
      const cleA = await copierCle('cle_a_ed25519');
      const cleB = join(racine, 'cle_b_ed25519');
      genererCle(cleB);
      await publierTeteValide();

      // passage 1 : publié avec A
      expect(await api.publierDepots(config)).toBe(1);
      const commitA = refPubliee(nomDepotA, teteA);
      assert(commitA, 'ref absente');

      // passage 2 : clé B ; le PATCH est appliqué par GitHub, mais sa réponse est perdue
      await remplacerCle(cleB);
      envelopperFetch((methode) => (methode === 'PATCH' ? 'perdre' : undefined));
      expect(await api.publierDepots(config)).toBe(0);
      const commitB = refPubliee(nomDepotA, teteA);
      assert(commitB, 'ref absente');
      expect(commitB).not.toBe(commitA);
      expect((await prouverParGit(commitB, cleB)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: false,
        cle_signature: empreinteCle(cleB),
      });
      vi.mocked(globalThis.fetch).mockRestore();

      // passage 3, même processus : retour à A, la tête est republiée signée par A
      await remplacerCle(cleA);
      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(1);
      const repare = refPubliee(nomDepotA, teteA);
      assert(repare, 'ref absente');
      expect(repare).toBe(commitA);
      expect((await prouverParGit(repare, cleA)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(cleA),
      });
    });
  },
);

describe(
  'le mode de publication est fixé une fois par passage (D77.5-an)',
  { timeout: delaiTest },
  () => {
    /** Deux dépôts ; `modifier` s'applique une fois, après la ref du premier, passage suspendu. */
    async function passageModifie(modifier: () => void): Promise<number> {
      config.depots = [
        { id: idA, nomDepot: nomDepotA },
        { id: idB, nomDepot: nomDepotB },
      ];
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idB, tete: teteB });
      let fait = false;
      envelopperFetch((methode, chemin) => {
        if (!fait && methode === 'POST' && chemin === `/repos/${nomDepotA}/git/refs`) {
          fait = true;
          modifier();
        }
      });
      const publies = await api.publierDepots(config);
      expect(fait).toBe(true);
      return publies;
    }

    const commitDe = (nomDepot: string) => commits().find((r) => r.chemin.includes(nomDepot));

    it('signature supprimée de la configuration pendant le passage : le second commit reste signé', async () => {
      const empreinteValidee = empreinteCle(cleSignature);

      expect(await passageModifie(() => delete config.signature)).toBe(2);

      const commitB = refPubliee(nomDepotB, teteB);
      assert(commitB, 'ref du second dépôt absente');
      expect(commitDe(nomDepotB)?.corps.signature).toMatch(ARMURE_RE);
      expect((await prouverParGit(commitB, cleSignature)).code).toBe(0);
      expect(await lireTrace(idB, teteB)).toMatchObject({
        publie: true,
        cle_signature: empreinteValidee,
      });
    });

    it('signature remplacée par une autre clé pendant le passage : le second commit est signé par la clé validée', async () => {
      const autre = join(racine, 'autre_ed25519');
      genererCle(autre);
      const empreinteValidee = empreinteCle(cleSignature);

      expect(
        await passageModifie(() => {
          config.signature = autre;
        }),
      ).toBe(2);

      const commitB = refPubliee(nomDepotB, teteB);
      assert(commitB, 'ref du second dépôt absente');
      expect((await prouverParGit(commitB, cleSignature)).code).toBe(0);
      expect(await lireTrace(idB, teteB)).toMatchObject({
        publie: true,
        cle_signature: empreinteValidee,
      });
    });

    it('signature ajoutée pendant un passage non signé : le second commit reste non signé, trace null', async () => {
      delete config.signature;

      expect(
        await passageModifie(() => {
          config.signature = cleSignature;
        }),
      ).toBe(2);

      expect(commitDe(nomDepotB)?.corps).toEqual({
        message: `aid-ci success ${teteB}`,
        tree: expect.any(String),
        parents: [],
      });
      expect(refPubliee(nomDepotB, teteB)).toBe(commitDe(nomDepotB)?.reponse.sha);
      expect(await lireTrace(idB, teteB)).toMatchObject({ publie: true, cle_signature: null });
      expect(appels()).toEqual([]);
    });
  },
);

describe('plage de dates du commit signé (D77.5-ap)', { timeout: delaiTest }, () => {
  async function passageDate(dansPlage: number, horsPlage: number) {
    config.depots = [
      { id: idA, nomDepot: nomDepotA },
      { id: idB, nomDepot: nomDepotB },
    ];
    await publierTeteDatee({ id: idA, tete: teteA, fin: dansPlage });
    await publierTeteDatee({ id: idB, tete: teteB, fin: horsPlage });

    expect(await api.publierDepots(config)).toBe(1);

    // dans la plage : publié, daté de juge_le tronqué à la seconde
    const commitA = commits().find((r) => r.chemin.includes(nomDepotA));
    assert(commitA, 'commit du dépôt dans la plage absent');
    expect((commitA.corps.author as Identite).date).toBe(isoSeconde(dansPlage));
    expect(refPubliee(nomDepotA, teteA)).toBe(commitA.reponse.sha);
    // hors plage : échec de signature à texte fixe, sans publication
    expect(requetesDepot(nomDepotB)).toEqual([]);
    expect(refPubliee(nomDepotB, teteB)).toBeUndefined();
    expect(await tracePubliee(idB, teteB)).toBe(false);
    expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idB}`);
  }

  it('borne basse : 1970-01-01T00:00:00Z publié, 1969-12-31T23:59:59.999Z refusé', async () => {
    expect(iso(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(iso(-1)).toBe('1969-12-31T23:59:59.999Z');
    await passageDate(0, -1);
  });

  it('borne haute : 9999-12-31T23:59:59Z publié, +010000-01-01T00:00:00Z refusé', async () => {
    const haute = Date.UTC(9999, 11, 31, 23, 59, 59);
    const etendue = Date.UTC(10000, 0, 1);
    expect(iso(haute)).toBe('9999-12-31T23:59:59.000Z');
    expect(iso(etendue)).toBe('+010000-01-01T00:00:00.000Z');
    await passageDate(haute, etendue);
  });
});

/*
 * Retours de Codex, passe 2 (tri D77.5-aq à as, §16 du brief 77.5). Choix du testeur :
 * - aq : les armures fautives sont fabriquées à partir de la sortie du vrai `ssh-keygen -Y sign`,
 *   par l'enveloppeur `ssh-keygen` du PATH de test. Il signe avec le vrai ssh-keygen, puis passe
 *   l'armure à un petit script Node (`alterer.cjs`, lancé par `process.execPath`) qui la décode,
 *   altère un champ du blob SSHSIG ou son base64, puis la réencode en lignes de 70 caractères,
 *   comme ssh-keygen. Le script garde l'armure d'origine et l'armure altérée dans deux fichiers,
 *   ce qui prouve que l'altération a eu lieu. Le mode `identique` réencode sans rien changer : il
 *   rend l'armure de ssh-keygen octet pour octet, et elle reste publiée ;
 * - aq : un rejet a le texte fixe de l'échec de signature. Il n'émet aucune requête sous
 *   `/repos/<dépôt>/git/` et n'écrit aucune ref. La trace ne passe jamais à `publie: true`, et
 *   `publierDepots` se résout, sans exception ;
 * - aq : `sha256` est un algorithme accepté, obtenu par `ssh-keygen -Y sign -O hashalg=sha256`.
 *   `sha1` est l'algorithme inconnu, et `file` le namespace autre que `git` ;
 * - aq : le caractère hors alphabet est un caractère base64url (`-` ou `_`) mis à la place de
 *   `+` ou `/`, que `Buffer.from(…, 'base64')` décode comme l'original ;
 * - aq : la « longueur impossible » est celle du champ hash_algorithm, portée à 0xffffffff ;
 * - ar : la racine « résolue » est le chemin réel. Un lien symbolique vers la même racine
 *   désigne donc la même mémoire. Un autre objet de configuration du même processus n'est plus un
 *   redémarrage : seul un nouveau processus part d'une mémoire vide ;
 * - as : le contrôle de plage précède l'intention. Une date hors plage ne laisse AUCUN fichier
 *   `.verdict-publie`. Les bornes sont celles d'ap.
 */

/** Décode une armure SSH, altère son blob SSHSIG ou son base64 selon le mode, puis la réencode. */
const ALTERER = String.raw`'use strict';
const fs = require('node:fs');
const [mode, original, alteree] = process.argv.slice(2);
const texte = fs.readFileSync(0, 'utf8');
fs.writeFileSync(original, texte);
const lignes = texte.split('\n');
if (
  lignes[0] !== '-----BEGIN SSH SIGNATURE-----' ||
  lignes.at(-2) !== '-----END SSH SIGNATURE-----' ||
  lignes.at(-1) !== ''
) {
  process.exit(90);
}
function lecteur(b) {
  let o = 0;
  const octets = (n) => {
    if (o + n > b.length) process.exit(91);
    const v = b.subarray(o, o + n);
    o += n;
    return v;
  };
  return { octets, chaine: () => octets(octets(4).readUInt32BE(0)), fin: () => o === b.length };
}
const lu = lecteur(Buffer.from(lignes.slice(1, -2).join(''), 'base64'));
const magie = lu.octets(6);
const version = lu.octets(4).readUInt32BE(0);
const publickey = lu.chaine();
const namespace = lu.chaine();
const reserved = lu.chaine();
const hachage = lu.chaine();
const signature = lu.chaine();
if (!lu.fin() || magie.toString() !== 'SSHSIG' || version !== 1) process.exit(92);
const luSig = lecteur(signature);
const typeSig = luSig.chaine();
const octetsSig = luSig.chaine();
if (!luSig.fin()) process.exit(93);

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const str = (v) => Buffer.concat([u32(Buffer.from(v).length), Buffer.from(v)]);
const signatureDe = (type, sig) => str(Buffer.concat([str(type), str(sig)]));
const champs = {
  magie,
  version: u32(version),
  publickey: str(publickey),
  namespace: str(namespace),
  reserved: str(reserved),
  hachage: str(hachage),
  signature: signatureDe(typeSig, octetsSig),
};
const ordre = ['magie', 'version', 'publickey', 'namespace', 'reserved', 'hachage', 'signature'];
const assembler = (jusque = 'signature') =>
  Buffer.concat(ordre.slice(0, ordre.indexOf(jusque) + 1).map((c) => champs[c]));
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

let b64 = null;
let nouveau = null;
if (mode === 'identique') nouveau = assembler();
else if (mode === 'magie') champs.magie = Buffer.from('SSHSIH');
else if (mode === 'version-2') champs.version = u32(2);
else if (mode === 'namespace') champs.namespace = str('file');
else if (mode === 'reserved') champs.reserved = str('x');
else if (mode === 'hachage') champs.hachage = str('sha1');
else if (mode === 'longueur-impossible') champs.hachage = Buffer.concat([u32(0xffffffff), hachage]);
else if (mode === 'type-signature') champs.signature = signatureDe('ssh-rsa', octetsSig);
else if (mode === 'signature-63') champs.signature = signatureDe(typeSig, octetsSig.subarray(0, 63));
else if (mode === 'signature-65') {
  champs.signature = signatureDe(typeSig, Buffer.concat([octetsSig, Buffer.from([0])]));
} else if (mode === 'signature-fausse') {
  const fausse = Buffer.from(octetsSig);
  fausse[0] ^= 1;
  champs.signature = signatureDe(typeSig, fausse);
} else if (mode === 'octets-en-trop') nouveau = Buffer.concat([assembler(), Buffer.from([0])]);
else if (mode === 'tronque-dans-signature') nouveau = assembler().subarray(0, -1);
else if (mode.startsWith('tronque-apres-')) {
  const champ = mode.slice('tronque-apres-'.length);
  if (!ordre.includes(champ)) process.exit(94);
  nouveau = assembler(champ);
} else if (mode.startsWith('b64-')) {
  const c = assembler().toString('base64');
  if (!c.endsWith('=')) process.exit(95);
  if (mode === 'b64-apres-remplissage') b64 = c + 'AAAA';
  else if (mode === 'b64-remplissage-puis-donnees') b64 = c + '=AAAA';
  else if (mode === 'b64-sans-remplissage') b64 = c.replace(/=+$/, '');
  else if (mode === 'b64-bits-de-remplissage') {
    const i = c.search(/=+$/) - 1;
    b64 = c.slice(0, i) + ALPHABET[ALPHABET.indexOf(c[i]) + 1] + c.slice(i + 1);
  } else if (mode === 'b64-hors-alphabet') {
    const i = c.search(/[+/]/);
    b64 = i < 0 ? c.slice(0, 20) + '*' + c.slice(21) : c.slice(0, i) + (c[i] === '+' ? '-' : '_') + c.slice(i + 1);
  } else process.exit(96);
} else process.exit(97);
if (b64 === null) b64 = (nouveau ?? assembler()).toString('base64');
const armure =
  '-----BEGIN SSH SIGNATURE-----\n' + b64.match(/.{1,70}/g).join('\n') + '\n-----END SSH SIGNATURE-----\n';
fs.writeFileSync(alteree, armure);
process.stdout.write(armure);
`;

const armureOriginale = () => join(racine, 'armure.originale');
const armureAlteree = () => join(racine, 'armure.alteree');

/**
 * L'enveloppeur `ssh-keygen` signe avec le vrai ssh-keygen (`avant` : options ajoutées ;
 * `entree` : texte signé à la place de l'entrée standard), puis altère l'armure selon `mode`.
 */
async function signerPuisAlterer(
  mode: string,
  options: { avant?: string; entree?: string } = {},
): Promise<void> {
  const script = join(racine, 'alterer.cjs');
  await writeFile(script, ALTERER);
  const entree = options.entree ? `printf '%s' '${options.entree}' | ` : '';
  await enveloppeur(`if [[ " $* " == *' -Y '* ]]; then
    set -o pipefail
    ${entree}'${sshKeygenReel}' ${options.avant ?? ''} "$@" |
        '${process.execPath}' '${script}' '${mode}' '${armureOriginale()}' '${armureAlteree()}'
    exit $?
fi
exec '${sshKeygenReel}' "$@"`);
}

/** Le blob SSHSIG d'une armure. */
const blobDe = (armure: string) => Buffer.from(armure.split('\n').slice(1, -2).join(''), 'base64');

describe(
  'décodage SSHSIG complet et vérification ed25519 locale (D77.5-aq)',
  { timeout: delaiTest },
  () => {
    it.each([
      ['réencodée à l’identique', {}, 'sha512'],
      ['hachée en sha256', { avant: '-O hashalg=sha256' }, 'sha256'],
    ] as const)(
      'une vraie signature %s est publiée, et git la vérifie',
      async (_cas, options, hachage) => {
        await signerPuisAlterer('identique', options);
        await publierTeteValide();

        expect(await api.publierDepots(config)).toBe(1);

        const originale = readFileSync(armureOriginale(), 'utf8');
        expect(readFileSync(armureAlteree(), 'utf8')).toBe(originale);
        expect(blobDe(originale).includes(Buffer.from(`\0\0\0\x06${hachage}`))).toBe(true);
        expect(commits()[0]!.corps.signature).toBe(originale);
        const commit = refPubliee(nomDepotA, teteA);
        assert(commit, 'ref absente');
        expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
        expect(await lireTrace(idA, teteA)).toMatchObject({
          publie: true,
          cle_signature: empreinteCle(cleSignature),
        });
      },
    );

    const refus: [string, string, boolean][] = [
      ['une magie incorrecte', 'magie', true],
      ['une version 2', 'version-2', true],
      ['un namespace autre que git', 'namespace', true],
      ['un champ reserved non vide', 'reserved', true],
      ['un algorithme de hachage inconnu', 'hachage', true],
      ['tronquée après la magie', 'tronque-apres-magie', true],
      ['tronquée après la version', 'tronque-apres-version', true],
      ['tronquée après publickey', 'tronque-apres-publickey', true],
      ['tronquée après namespace', 'tronque-apres-namespace', true],
      ['tronquée après reserved', 'tronque-apres-reserved', true],
      ['tronquée après hash_algorithm', 'tronque-apres-hachage', true],
      ['tronquée dans le champ signature', 'tronque-dans-signature', true],
      ['avec une longueur impossible', 'longueur-impossible', true],
      ['avec des octets en trop', 'octets-en-trop', true],
      ['dont la signature n’est pas de type ssh-ed25519', 'type-signature', true],
      ['dont la signature a 63 octets', 'signature-63', true],
      ['dont la signature a 65 octets', 'signature-65', true],
      ['dont la signature de 64 octets est fausse', 'signature-fausse', true],
      ['avec AAAA après le remplissage base64', 'b64-apres-remplissage', true],
      ['avec =AAAA après le remplissage base64', 'b64-remplissage-puis-donnees', true],
      ['sans le remplissage base64', 'b64-sans-remplissage', true],
      ['dont les bits de remplissage base64 ne sont pas nuls', 'b64-bits-de-remplissage', true],
      ['avec un caractère hors de l’alphabet base64', 'b64-hors-alphabet', false],
    ];

    it.each(refus)(
      'refuse une armure %s : texte fixe, rien n’est publié',
      async (_cas, mode, enveloppeValide) => {
        await signerPuisAlterer(mode);
        await publierTeteValide();

        const publies = await api.publierDepots(config);

        // l'altération a bien eu lieu, sur une vraie signature de ssh-keygen
        const originale = readFileSync(armureOriginale(), 'utf8');
        const alteree = readFileSync(armureAlteree(), 'utf8');
        expect(originale).toMatch(ARMURE_RE);
        expect(alteree).not.toBe(originale);
        if (enveloppeValide) expect(alteree).toMatch(ARMURE_RE);

        expect(publies).toBe(0);
        expect(requetesDepot(nomDepotA)).toEqual([]);
        expect(refs.size).toBe(0);
        expect(await tracePubliee(idA, teteA)).toBe(false);
        expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
      },
    );

    it('refuse une signature valide de la clé validée, mais faite sur un autre texte', async () => {
      await signerPuisAlterer('identique', { entree: 'un autre texte' });
      await publierTeteValide();

      const publies = await api.publierDepots(config);

      // une vraie signature SSHSIG de la clé validée, intacte, mais d'un autre texte
      const armure = readFileSync(armureOriginale(), 'utf8');
      expect(armure).toMatch(ARMURE_RE);
      expect(readFileSync(armureAlteree(), 'utf8')).toBe(armure);
      const signataires = join(racine, 'signataires-autre-texte');
      await writeFile(signataires, `${EMAIL_AUTEUR} ${clePublique(cleSignature)}\n`);
      await writeFile(join(racine, 'armure.sig'), armure);
      const verifie = (texte: string) =>
        spawnSync(
          sshKeygenReel,
          [
            '-Y',
            'verify',
            '-f',
            signataires,
            '-I',
            EMAIL_AUTEUR,
            '-n',
            'git',
            '-s',
            join(racine, 'armure.sig'),
          ],
          { input: texte, stdio: ['pipe', 'ignore', 'ignore'] },
        ).status;
      expect(verifie('un autre texte')).toBe(0);
      expect(verifie('un texte de commit')).not.toBe(0);

      expect(publies).toBe(0);
      expect(requetesDepot(nomDepotA)).toEqual([]);
      expect(refs.size).toBe(0);
      expect(await tracePubliee(idA, teteA)).toBe(false);
      expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
    });
  },
);

describe(
  'mémoire indexée par la racine des résultats, le dépôt et la tête (D77.5-ar)',
  { timeout: delaiTest },
  () => {
    it.each([
      ['par la même chaîne', false],
      ['par un lien symbolique vers la même racine', true],
    ] as const)(
      'objet A avec la clé A, objet B (racine désignée %s) avec la clé B et la réponse perdue, puis objet A : republié signé par A',
      async (_cas, parLien) => {
        const cleA = cleSignature;
        const cleB = join(racine, 'cle_b_ed25519');
        genererCle(cleB);
        let resultatsB = config.resultats;
        if (parLien) {
          resultatsB = join(racine, 'lien-resultats');
          await symlink(config.resultats, resultatsB);
        }
        const objetA: Config = { ...config, signature: cleA };
        const objetB: Config = { ...config, resultats: resultatsB, signature: cleB };
        await publierTeteValide();

        // passage 1 : objet A, clé A
        expect(await api.publierDepots(objetA)).toBe(1);
        const commitA = refPubliee(nomDepotA, teteA);
        assert(commitA, 'ref absente');
        expect(await lireTrace(idA, teteA)).toMatchObject({
          publie: true,
          cle_signature: empreinteCle(cleA),
        });

        // passage 2 : objet B, clé B ; le PATCH est appliqué par GitHub, sa réponse est perdue
        envelopperFetch((methode) => (methode === 'PATCH' ? 'perdre' : undefined));
        expect(await api.publierDepots(objetB)).toBe(0);
        const commitB = refPubliee(nomDepotA, teteA);
        assert(commitB, 'ref absente');
        expect(commitB).not.toBe(commitA);
        expect((await prouverParGit(commitB, cleB)).code).toBe(0);
        expect(await lireTrace(idA, teteA)).toMatchObject({
          publie: false,
          cle_signature: empreinteCle(cleB),
        });
        vi.mocked(globalThis.fetch).mockRestore();

        // passage 3 : de nouveau l'objet A, clé A : la tête est republiée, signée par A
        requetes.length = 0;
        expect(await api.publierDepots(objetA)).toBe(1);
        const repare = refPubliee(nomDepotA, teteA);
        assert(repare, 'ref absente');
        expect(repare).toBe(commitA);
        expect((await prouverParGit(repare, cleA)).code).toBe(0);
        expect(await lireTrace(idA, teteA)).toMatchObject({
          publie: true,
          cle_signature: empreinteCle(cleA),
        });
      },
    );

    it('trace finale en échec avec un objet, puis un autre objet de même racine : aucune republication', async () => {
      await publierTeteValide();
      const dossier = dossierTete(idA, teteA);
      // la ref est créée, puis le dossier de la tête devient inécrivable : la trace finale échoue
      envelopperFetch((methode, chemin, statut) => {
        if (methode === 'POST' && chemin === `/repos/${nomDepotA}/git/refs` && statut === 201) {
          chmodSync(dossier, 0o500);
        }
      });
      try {
        expect(await api.publierDepots(config)).toBe(1);
      } finally {
        chmodSync(dossier, 0o700);
      }
      vi.mocked(globalThis.fetch).mockRestore();
      expect(refPubliee(nomDepotA, teteA)).toBe(commits()[0]!.reponse.sha);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: false,
        cle_signature: empreinteCle(cleSignature),
      });
      expect(avertissements.join('\n')).toContain(idA);

      // un autre objet de configuration, même racine, même clé : la mémoire est partagée
      requetes.length = 0;
      expect(await api.publierDepots({ ...config })).toBe(0);
      expect(requetesDepot(nomDepotA)).toEqual([]);
      expect(await api.publierDepots(config)).toBe(0);
      expect(requetesDepot(nomDepotA)).toEqual([]);
    });
  },
);

describe('plage de dates contrôlée avant l’intention (D77.5-as)', { timeout: delaiTest }, () => {
  it.each([
    ['+010000-01-01T00:00:00.000Z', Date.UTC(10000, 0, 1)],
    ['1969-12-31T23:59:59.999Z', -1],
  ])(
    'une date hors plage (%s) ne laisse aucune trace, et le bilan corrigé, daté de 2026, est publié au passage suivant',
    async (date, horsPlage) => {
      expect(iso(horsPlage)).toBe(date);
      await publierTeteDatee({ id: idA, tete: teteA, fin: horsPlage });

      expect(await api.publierDepots(config)).toBe(0);
      expect(requetesDepot(nomDepotA)).toEqual([]);
      expect(refs.size).toBe(0);
      expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
      expect(await existe(cheminTrace(idA, teteA))).toBe(false);

      // le bilan est corrigé : le même job, daté de 2026
      const corrigee = debut + 1_000;
      await publierTeteDatee({ id: idA, tete: teteA, fin: corrigee });
      requetes.length = 0;
      expect(await api.publierDepots(config)).toBe(1);
      const commit = refPubliee(nomDepotA, teteA);
      assert(commit, 'ref absente');
      expect((commits()[0]!.corps.author as Identite).date).toBe(isoSeconde(corrigee));
      expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        juge_le: iso(corrigee),
        cle_signature: empreinteCle(cleSignature),
      });
    },
  );
});

/*
 * Retours de Codex, passe 3 (tri D77.5-at et au, tri-codex-7752c.md). Choix du testeur :
 * - at : « requête Git de publication » garde le sens de la passe 1 : toute requête sous
 *   `/repos/<dépôt>/git/`. Le jeton de l'App n'est pas contraint. Une préparation en échec n'en
 *   émet aucune pour ce dépôt à ce passage, et aucune trace de ce dépôt ne passe à
 *   `publie: true`. L'écriture d'une intention `publie: false` n'est pas contrainte ;
 * - at : l'échec au second appel de signature est obtenu par un enveloppeur qui compte les
 *   `ssh-keygen -Y` du passage, quel que soit l'ordre des têtes. Deux variantes : `ssh-keygen`
 *   sort en 1, ou il signe avec une autre clé que celle validée (clé remplacée entre deux
 *   signatures). Le troisième appel, celui du second dépôt, signe normalement ;
 * - at : la « seconde tête » hors plage est la seconde dans l'ordre de `readdir` du dossier du
 *   dépôt, celui que parcourt le publieur. Le test lit cet ordre, puis date la seconde tête hors
 *   plage ; sur le code de 1ce31c58, la première est donc publiée avant le contrôle de la seconde ;
 * - at : « dans l'ordre actuel » : pour chaque tête, dans l'ordre de `readdir`, blob, arbre,
 *   commit puis ref, la première tête entièrement avant la seconde. Ce test de non-régression est
 *   vert sur 1ce31c58 ;
 * - at : la préparation avant le réseau est observée directement : à la première requête sous
 *   `/repos/<dépôt>/git/`, les deux `ssh-keygen -Y sign` du dépôt ont déjà eu lieu ;
 * - at : le passage retourne le nombre de publications, soit 1 (le second dépôt), et le passage
 *   suivant, signature rétablie, publie les deux têtes du premier dépôt ;
 * - au : un redémarrage est `vi.resetModules()` puis un import dynamique du publieur, comme dans
 *   le test de déterminisme. Les autres `{ ...config }` du fichier, hors des deux tests nommés
 *   par le tri, restent des objets de configuration du même processus (D77.5-ar).
 */

const teteA2 = 'e'.repeat(40);

/** Les têtes d'un dépôt, dans l'ordre où `readdir` les rend, celui du publieur. */
async function ordreDesTetes(id: string): Promise<string[]> {
  const entrees = await readdir(join(config.resultats, 'depots', id));
  return entrees.filter((nom) => /^[0-9a-f]{40}$/.test(nom));
}

/** L'enveloppeur `ssh-keygen` : le second `-Y` du passage échoue selon `mode`, les autres signent. */
async function secondeSignatureEnEchec(mode: 'echec' | 'autre-cle'): Promise<string> {
  const autre = join(racine, 'autre_ed25519');
  genererCle(autre);
  const compteur = join(racine, 'signatures.compte');
  const action =
    mode === 'echec'
      ? 'exit 1'
      : `args=(); suivant=0
        for a in "$@"; do
            if (( suivant )); then args+=('${autre}'); suivant=0; else args+=("$a"); fi
            if [[ $a == -f ]]; then suivant=1; fi
        done
        exec '${sshKeygenReel}' "\${args[@]}"`;
  await enveloppeur(`if [[ " $* " == *' -Y '* ]]; then
    n=0; if [[ -f '${compteur}' ]]; then n=$(<'${compteur}'); fi
    n=$((n + 1)); printf '%s' "$n" >'${compteur}'
    if (( n == 2 )); then
        ${action}
    fi
fi
exec '${sshKeygenReel}' "$@"`);
  return compteur;
}

/** Le second dépôt du passage est publié, signé par la clé validée. */
async function secondDepotPublie(): Promise<void> {
  const commitB = refPubliee(nomDepotB, teteB);
  assert(commitB, 'ref du second dépôt absente');
  const envoye = commits().find((r) => r.chemin.includes(nomDepotB));
  expect(envoye?.corps.signature).toMatch(ARMURE_RE);
  expect(envoye?.reponse.sha).toBe(commitB);
  expect((await prouverParGit(commitB, cleSignature)).code).toBe(0);
  expect(await lireTrace(idB, teteB)).toMatchObject({
    publie: true,
    cle_signature: empreinteCle(cleSignature),
  });
}

/** Aucune publication du premier dépôt à ce passage : ni requête Git, ni ref, ni trace publiée. */
async function premierDepotIntact(): Promise<void> {
  expect(requetesDepot(nomDepotA)).toEqual([]);
  expect(refPubliee(nomDepotA, teteA)).toBeUndefined();
  expect(refPubliee(nomDepotA, teteA2)).toBeUndefined();
  expect(await tracePubliee(idA, teteA)).toBe(false);
  expect(await tracePubliee(idA, teteA2)).toBe(false);
  expect(avertissements.join('\n')).toContain(`${ECHEC_SIGNATURE} ${idA}`);
}

describe(
  'toutes les signatures d’un dépôt sont préparées avant son premier envoi (D77.5-at)',
  { timeout: delaiTest },
  () => {
    it.each([
      ['ssh-keygen sort en 1', 'echec'],
      ['ssh-keygen signe avec une autre clé que celle validée', 'autre-cle'],
    ] as const)(
      'deux têtes du même dépôt, échec au second appel de signature (%s) : rien n’est publié pour ce dépôt, le second dépôt l’est',
      async (_cas, mode) => {
        config.depots = [
          { id: idA, nomDepot: nomDepotA },
          { id: idB, nomDepot: nomDepotB },
        ];
        await publierTeteValide({ id: idA, tete: teteA });
        await publierTeteValide({ id: idA, tete: teteA2 });
        await publierTeteValide({ id: idB, tete: teteB });
        const compteur = await secondeSignatureEnEchec(mode);

        expect(await api.publierDepots(config)).toBe(1);

        // l'échec a bien eu lieu au second appel, celui de la seconde tête du premier dépôt
        expect(readFileSync(compteur, 'utf8')).toBe('3');
        await premierDepotIntact();
        await secondDepotPublie();

        // signature rétablie : le passage suivant publie les deux têtes du premier dépôt
        await enveloppeur(`exec '${sshKeygenReel}' "$@"`);
        requetes.length = 0;
        expect(await api.publierDepots(config)).toBe(2);
        for (const tete of [teteA, teteA2]) {
          const commit = refPubliee(nomDepotA, tete);
          assert(commit, 'ref du premier dépôt absente');
          expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
          expect(await lireTrace(idA, tete)).toMatchObject({
            publie: true,
            cle_signature: empreinteCle(cleSignature),
          });
        }
        expect(requetesDepot(nomDepotB)).toEqual([]);
      },
    );

    it.each([
      ['+010000-01-01T00:00:00.000Z', Date.UTC(10000, 0, 1)],
      ['1969-12-31T23:59:59.999Z', -1],
    ])(
      'deux têtes du même dépôt, la seconde jugée hors plage (%s) : rien n’est publié pour ce dépôt, le second dépôt l’est',
      async (date, horsPlage) => {
        expect(iso(horsPlage)).toBe(date);
        config.depots = [
          { id: idA, nomDepot: nomDepotA },
          { id: idB, nomDepot: nomDepotB },
        ];
        await publierTeteValide({ id: idA, tete: teteA });
        await publierTeteValide({ id: idA, tete: teteA2 });
        await publierTeteValide({ id: idB, tete: teteB });
        const ordre = await ordreDesTetes(idA);
        expect([...ordre].sort()).toEqual([teteA, teteA2].sort());
        const seconde = ordre[1]!;
        await publierTeteDatee({ id: idA, tete: seconde, fin: horsPlage });
        // réécrire les fichiers de la seconde tête ne change pas l'ordre du dossier du dépôt
        expect(await ordreDesTetes(idA)).toEqual(ordre);

        expect(await api.publierDepots(config)).toBe(1);

        await premierDepotIntact();
        await secondDepotPublie();
      },
    );

    it('deux têtes qui se signent bien : les deux refs sont publiées, dans l’ordre actuel', async () => {
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idA, tete: teteA2 });
      const ordre = await ordreDesTetes(idA);

      expect(await api.publierDepots(config)).toBe(2);

      const base = `/repos/${nomDepotA}/git`;
      expect(
        requetesDepot(nomDepotA).map(({ methode, chemin, statut, corps }) => [
          methode,
          chemin,
          statut,
          chemin.endsWith('/refs') ? corps.ref : undefined,
        ]),
      ).toEqual(
        ordre.flatMap((tete) => [
          ['POST', `${base}/blobs`, 201, undefined],
          ['POST', `${base}/trees`, 201, undefined],
          ['POST', `${base}/commits`, 201, undefined],
          ['POST', `${base}/refs`, 201, `refs/aid-ci/${tete}`],
        ]),
      );
      expect(commits().map(({ corps }) => corps.message)).toEqual(
        ordre.map((tete) => `aid-ci success ${tete}`),
      );
      expect(appelsSignature()).toHaveLength(2);
      for (const tete of ordre) {
        const commit = refPubliee(nomDepotA, tete);
        assert(commit, 'ref absente');
        expect((await prouverParGit(commit, cleSignature)).code).toBe(0);
        expect(await lireTrace(idA, tete)).toMatchObject({
          publie: true,
          cle_signature: empreinteCle(cleSignature),
        });
      }
    });

    it('les signatures des deux têtes sont faites avant la première requête Git du dépôt', async () => {
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idA, tete: teteA2 });
      const signaturesAuPremierEnvoi: number[] = [];
      const reel = globalThis.fetch.bind(globalThis);
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (entree: string | URL | Request, init?: RequestInit) => {
          const adresse = entree instanceof Request ? entree.url : String(entree);
          if (
            signaturesAuPremierEnvoi.length === 0 &&
            new URL(adresse).pathname.startsWith(`/repos/${nomDepotA}/git/`)
          ) {
            signaturesAuPremierEnvoi.push(appelsSignature().length);
          }
          return reel(entree, init);
        },
      );

      expect(await api.publierDepots(config)).toBe(2);

      expect(signaturesAuPremierEnvoi).toEqual([2]);
      expect(appelsSignature()).toHaveLength(2);
      expect(refPubliee(nomDepotA, teteA)).toBeDefined();
      expect(refPubliee(nomDepotA, teteA2)).toBeDefined();
    });
  },
);

describe('redémarrage réel du publieur (D77.5-au)', { timeout: delaiTest }, () => {
  it('un processus neuf, avec la même clé et la trace signée sur disque, n’émet aucune requête', async () => {
    await publierTeteValide();
    expect(await api.publierDepots(config)).toBe(1);
    const trace = await readFile(cheminTrace(idA, teteA), 'utf8');
    expect(JSON.parse(trace)).toMatchObject({
      publie: true,
      cle_signature: empreinteCle(cleSignature),
    });
    const signatures = appelsSignature().length;

    vi.resetModules();
    const neuf = (await import(publieurModule)) as PublieurDepots;
    requetes.length = 0;
    expect(await neuf.publierDepots({ ...config })).toBe(0);

    expect(requetes).toEqual([]);
    expect(appelsSignature()).toHaveLength(signatures);
    expect(await readFile(cheminTrace(idA, teteA), 'utf8')).toBe(trace);
  });
});

/*
 * Dernier passage commun (tri-final-77-verdicts-signes.md, D77.5-av). Choix du testeur :
 * - seul `realpath` de `node:fs/promises` échoue (EIO), par `vi.doMock` du module puis un import
 *   neuf du publieur : le publieur de ce test a sa propre mémoire, gardée pour tous ses passages ;
 *   les autres opérations de fichier restent les vraies, et la racine désignée par le lien reste
 *   lisible (`readdir`, `readFile`, `stat` réussissent) ;
 * - la panne vise le PREMIER appel à `realpath` du passage B, celui du premier dépôt inscrit :
 *   la racine est résolue une fois par dépôt, et le second dépôt, sain, est résolu normalement ;
 * - « aucune intention écrite » : la trace du premier dépôt garde, octet pour octet, le contenu
 *   laissé par le passage 1 (publiée, clé A) ;
 * - le message fixe est contenu dans une ligne du journal, sans la racine, sans le lien, sans le
 *   texte de l'erreur système (une sentinelle y est placée) ;
 * - au passage suivant, `realpath` rétabli, la ref du premier dépôt est republiée signée par la
 *   clé courante (B) ; puis le retour à l'objet A la republie signée par A (garantie ar).
 */

const RACINE_ILLISIBLE = (id: string) =>
  `Racine des résultats illisible pour le dépôt inscrit ${id} : verdict non publié`;

describe(
  'realpath en échec : pas de publication pour ce dépôt à ce passage (D77.5-av)',
  { timeout: delaiTest },
  () => {
    it('objet A avec la clé A, puis objet B par un lien, realpath en échec pour le premier dépôt : ni requête ni intention, message fixe ; le second dépôt est publié ; au passage suivant, republié signé par la clé courante', async () => {
      const SENTINELLE = 'SENTINELLE-77-5-av erreur systeme';
      const panne = { restants: 0, appels: [] as string[] };
      vi.doMock('node:fs/promises', async (importOriginal) => {
        const reel = await importOriginal<typeof import('node:fs/promises')>();
        const realpathPanne = (async (
          chemin: Parameters<typeof reel.realpath>[0],
          ...reste: unknown[]
        ) => {
          panne.appels.push(String(chemin));
          if (panne.restants > 0) {
            panne.restants--;
            throw Object.assign(new Error(`EIO: ${SENTINELLE} ${String(chemin)}`), {
              code: 'EIO',
            });
          }
          return (reel.realpath as (...a: unknown[]) => Promise<string>)(chemin, ...reste);
        }) as typeof reel.realpath;
        return { ...reel, realpath: realpathPanne, default: { ...reel, realpath: realpathPanne } };
      });
      let publieur: PublieurDepots;
      try {
        vi.resetModules();
        publieur = (await import(publieurModule)) as PublieurDepots;
      } finally {
        vi.doUnmock('node:fs/promises');
      }

      const cleA = cleSignature;
      const cleB = join(racine, 'cle_b_ed25519');
      genererCle(cleB);
      const lien = join(racine, 'lien-resultats');
      await symlink(config.resultats, lien);
      const depots = [
        { id: idA, nomDepot: nomDepotA },
        { id: idB, nomDepot: nomDepotB },
      ];
      const objetA: Config = { ...config, depots, signature: cleA };
      const objetB: Config = { ...config, depots, resultats: lien, signature: cleB };
      await publierTeteValide({ id: idA, tete: teteA });
      await publierTeteValide({ id: idB, tete: teteB });

      // passage 1 : objet A, clé A, les deux dépôts sont publiés
      expect(await publieur.publierDepots(objetA)).toBe(2);
      const commitA = refPubliee(nomDepotA, teteA);
      assert(commitA, 'ref absente');
      const traceA = await readFile(cheminTrace(idA, teteA), 'utf8');
      expect(JSON.parse(traceA)).toMatchObject({ publie: true, cle_signature: empreinteCle(cleA) });
      // témoin : realpath est bien appelé par le publieur, une fois par dépôt
      expect(panne.appels.length).toBeGreaterThan(0);

      // passage 2 : objet B par le lien, clé B ; realpath échoue pour le premier dépôt seulement
      requetes.length = 0;
      avertissements.length = 0;
      panne.appels.length = 0;
      panne.restants = 1;
      const publiesB = await publieur.publierDepots(objetB);
      // la panne a bien eu lieu, sur la racine désignée par le lien
      expect(panne.restants).toBe(0);
      expect(panne.appels[0]).toBe(lien);

      // premier dépôt : aucune requête réseau, aucune intention, la ref reste signée par A
      expect(requetesDepot(nomDepotA)).toEqual([]);
      expect(refPubliee(nomDepotA, teteA)).toBe(commitA);
      expect(await readFile(cheminTrace(idA, teteA), 'utf8')).toBe(traceA);
      const journal = avertissements.join('\n');
      expect(avertissements.some((ligne) => ligne.includes(RACINE_ILLISIBLE(idA)))).toBe(true);
      expect(journal).not.toContain(SENTINELLE);
      expect(journal).not.toContain('EIO');
      expect(journal).not.toContain(racine);

      // second dépôt, sain : publié normalement au même passage, signé par la clé B
      expect(publiesB).toBe(1);
      const commitDepotB = refPubliee(nomDepotB, teteB);
      assert(commitDepotB, 'ref du second dépôt absente');
      expect(requetesDepot(nomDepotB).length).toBeGreaterThan(0);
      expect((await prouverParGit(commitDepotB, cleB)).code).toBe(0);
      expect(await lireTrace(idB, teteB)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(cleB),
      });

      // passage 3 : realpath rétabli, même objet B : republié, signé par la clé courante (B)
      requetes.length = 0;
      expect(await publieur.publierDepots(objetB)).toBe(1);
      const commitB = refPubliee(nomDepotA, teteA);
      assert(commitB, 'ref absente');
      expect(commitB).not.toBe(commitA);
      expect((await prouverParGit(commitB, cleB)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(cleB),
      });
      expect(requetesDepot(nomDepotB)).toEqual([]);

      // passage 4 : retour à l'objet A, clé A : republié, signé par A
      requetes.length = 0;
      expect(await publieur.publierDepots(objetA)).toBe(2);
      const repare = refPubliee(nomDepotA, teteA);
      assert(repare, 'ref absente');
      expect(repare).toBe(commitA);
      expect((await prouverParGit(repare, cleA)).code).toBe(0);
      expect(await lireTrace(idA, teteA)).toMatchObject({
        publie: true,
        cle_signature: empreinteCle(cleA),
      });
    });
  },
);
