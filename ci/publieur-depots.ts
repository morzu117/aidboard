import { spawn } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { CHEMIN_OUTILS } from './configuration.js';
import { SHA_RE } from './instance.js';
import {
  adresseApi,
  avecResultats,
  ecrireTrace,
  MARGE_EXPIRATION_MS,
  nomDepot as nomCourtDepot,
  poster,
  signerJwt,
  type ConfigPublieur,
} from './publieur.js';
import { validerResultatDepot, type ResultatDepot } from './resultat-depot.js';
import { validerRevueStockee, type RevueDepot } from './revue-depot.js';
import { validerBilanDepot, type BilanDepot } from './superviseur.js';
import { construireVerdictDepot, type VerdictDepot } from './verdict-depot.js';

/** Un dépôt inscrit, vu du publieur : son identifiant court et son nom GitHub complet. */
export interface DepotPublie {
  readonly id: string;
  readonly nomDepot: string;
  readonly prive?: boolean;
}

export interface ConfigPublieurDepots {
  api: string;
  appId: number;
  installationId: number;
  cle: string;
  resultats: string;
  depots: readonly DepotPublie[];
  intervalleMs?: number;
  maintenant?: () => number;
  /** D77.5-ae : la clé privée ed25519 qui signe les verdicts ; absente, rien n'est signé. */
  signature?: string;
  /** Le PATH exact donné à `ssh-keygen`, `CHEMIN_OUTILS` par défaut. */
  chemin?: string;
  /** Le délai borné de chaque appel à `ssh-keygen`. */
  delaiSignatureMs?: number;
}

interface Jeton {
  valeur: string;
  expiration: number;
}

interface Candidat {
  verdict: VerdictDepot;
  recence: number;
  mtime: number;
  dossier: string;
  bilan: BilanDepot;
  resultats: ResultatDepot[];
}

/**
 * Ce qui a déjà été publié pour une tête : l'empreinte du verdict, sa date de jugement et l'état
 * de la publication. `publie: false` est une intention persistée avant toute écriture réseau
 * (D77.4-ab) : elle interdit la régression même après un arrêt brutal, et se republie au passage
 * suivant, ce qui répare une publication interrompue. `cle_signature` est l'empreinte de la clé
 * publique qui a signé, `null` si le verdict n'est pas signé (B1 du 77.5.2).
 */
interface Publication {
  empreinte: string;
  juge_le: string;
  publie: boolean;
  cle_signature: string | null;
}

/**
 * Le mode de publication d'un passage, capturé une seule fois au début (D77.5-an) : la clé qui
 * signe et l'empreinte validée de sa clé publique, ou `null` sans signature. La préparation du
 * commit, la signature, la trace et la mémoire n'utilisent que lui, jamais `config.signature`.
 */
type ContexteSignature = Readonly<{ chemin: string; empreinte: string }> | null;

/** Ce qu'un passage prépare pour une tête, verrou tenu, avant de parler au réseau. */
interface Prepare {
  verdict: VerdictDepot;
  contenu: string;
  empreinte: string;
  trace: string;
  lue: Publication | null;
}

/** Le jeton d'écriture de contenu, par dépôt inscrit, pour la durée de vie de la configuration. */
const jetonsParDepot = new WeakMap<ConfigPublieurDepots, Map<string, Jeton>>();
/**
 * Les verdicts déjà publiés par ce processus, par (racine des résultats en chemin réel, dépôt,
 * tête) : ils survivent à un échec d'écriture de la trace, qui sinon ferait republier le même
 * verdict au passage suivant (M1). Deux configurations de même racine partagent donc la même
 * mémoire, comme elles partagent la même trace (D77.5-ar).
 */
const publicationsConnues = new Map<string, Publication>();
const NOM_TRACE = '.verdict-publie';
const AVERTISSEMENT_TRACE = 'Trace de publication non écrite pour le dépôt inscrit';
const AVERTISSEMENT_JETON = 'Jeton d’écriture indisponible pour le dépôt inscrit';
const AVERTISSEMENT_PUBLICATION = 'Publication du verdict impossible pour le dépôt inscrit';
const REFUS_CLE = 'Clé de signature des verdicts refusée : aucun verdict publié';
const ECHEC_SIGNATURE = 'Signature du verdict impossible pour le dépôt inscrit';
const DIVERGENCE = 'Objet de verdict divergent pour le dépôt inscrit';
const RACINE_ILLISIBLE = 'Racine des résultats illisible pour le dépôt inscrit';
/** D77.5-ag : auteur et committer constants, sans donnée personnelle ni nom de machine. */
const NOM_AUTEUR = 'aid-ci';
const EMAIL_AUTEUR = 'aid-ci@aid-ci.invalid';
const DELAI_SIGNATURE_MS = 10_000;
/** Une clé publique ou une signature tient en quelques centaines d'octets. */
const SORTIE_MAX_SSH_KEYGEN = 64 * 1024;
const ARMURE_RE =
  /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+\n-----END SSH SIGNATURE-----\n$/;
const CLE_PUBLIQUE_RE = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\n]*)?\n?$/;
const EMPREINTE_CLE_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
/** D77.5-ap : la dernière seconde représentable sur quatre chiffres, 9999-12-31T23:59:59Z. */
const DERNIERE_SECONDE = 253_402_300_799;
/** Le passage en cours du publieur des dépôts : les passages se suivent, un seul à la fois (M3). */
let passagesDepots: Promise<number> = Promise.resolve(0);

/** Une erreur HTTP d'un appel à l'API, réduite à son code : le corps n'est jamais conservé. */
class ErreurApi extends Error {
  constructor(
    readonly statut: number,
    message: string,
  ) {
    super(message);
  }
}

function maintenant(config: ConfigPublieurDepots): number {
  return (config.maintenant ?? Date.now)();
}

/**
 * Lance `ssh-keygen` (N3) : cherché dans le PATH maîtrisé, avec ce seul PATH pour environnement
 * (ni `SSH_AUTH_SOCK` ni `SSH_ASKPASS`), l'entrée et la sortie standard pour seuls canaux, arrêté
 * au délai borné. stderr est ignoré : seuls le code de sortie et la sortie sont jugés.
 */
function lancerSshKeygen(
  config: ConfigPublieurDepots,
  args: string[],
  entree = '',
): Promise<{ code: number | null; sortie: string }> {
  return new Promise((resoudre) => {
    let enfant;
    try {
      enfant = spawn('ssh-keygen', args, {
        env: { PATH: config.chemin ?? CHEMIN_OUTILS },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resoudre({ code: null, sortie: '' });
      return;
    }
    let fini = false;
    const finir = (code: number | null, sortie = '') => {
      if (fini) return;
      fini = true;
      clearTimeout(minuterie);
      resoudre({ code, sortie });
    };
    const arreter = () => {
      enfant.kill('SIGKILL');
      finir(null);
    };
    const minuterie = setTimeout(arreter, config.delaiSignatureMs ?? DELAI_SIGNATURE_MS);
    const morceaux: Buffer[] = [];
    let taille = 0;
    enfant.stdout.on('data', (morceau: Buffer) => {
      taille += morceau.length;
      if (taille > SORTIE_MAX_SSH_KEYGEN) arreter();
      else morceaux.push(morceau);
    });
    enfant.on('error', () => finir(null));
    enfant.on('close', (code) => finir(code, Buffer.concat(morceaux).toString('utf8')));
    enfant.stdin.on('error', () => {});
    enfant.stdin.end(entree);
  });
}

/**
 * Valide la clé de signature, une fois par passage (D77.5-ae, N2, N4), et rend l'empreinte OpenSSH
 * de sa clé publique (`SHA256:<base64 sans remplissage>`, B1). `null` si elle est refusée : lien
 * symbolique ou autre chose qu'un fichier, lisible par le groupe ou les autres, ou clé que
 * `ssh-keygen -y -P ''` ne lit pas comme une clé ed25519 sans phrase de passe.
 */
async function empreinteCleSignature(
  config: ConfigPublieurDepots,
  chemin: string,
): Promise<string | null> {
  try {
    const infos = await lstat(chemin);
    if (!infos.isFile() || (infos.mode & 0o077) !== 0) return null;
  } catch {
    return null;
  }
  const { code, sortie } = await lancerSshKeygen(config, ['-y', '-P', '', '-f', chemin]);
  const lue = code === 0 ? CLE_PUBLIQUE_RE.exec(sortie) : null;
  if (!lue) return null;
  return empreinteOpenSsh(Buffer.from(lue[1]!, 'base64'));
}

/** L'empreinte OpenSSH d'une clé publique au format de transport : `SHA256:<base64 sans =>`. */
function empreinteOpenSsh(clePublique: Buffer): string {
  const condensat = createHash('sha256').update(clePublique).digest('base64');
  return `SHA256:${condensat.replace(/=+$/, '')}`;
}

/** Lit un tampon au format de transport SSH ; toute longueur impossible lève. */
function lecteurSsh(tampon: Buffer) {
  let position = 0;
  const octets = (n: number) => {
    if (n > tampon.length - position) throw new Error('longueur impossible');
    const lus = tampon.subarray(position, position + n);
    position += n;
    return lus;
  };
  const chaine = () => octets(octets(4).readUInt32BE(0));
  return { octets, chaine, fini: () => position === tampon.length };
}

/** `string` du format de transport SSH : la longueur sur 4 octets, puis les octets. */
function chaineSsh(valeur: Buffer | string): Buffer {
  const octets = Buffer.from(valeur);
  const longueur = Buffer.alloc(4);
  longueur.writeUInt32BE(octets.length);
  return Buffer.concat([longueur, octets]);
}

/**
 * D77.5-aq : décode entièrement l'armure d'une signature SSH et la vérifie, sans fichier ni
 * processus. Le base64, après retrait des seuls sauts de ligne, est canonique et se réencode à
 * l'identique. Le blob SSHSIG porte, dans l'ordre et sans aucun octet de reste : `SSHSIG`, la
 * version 1, une clé `ssh-ed25519` de 32 octets, le namespace `git`, un champ reserved vide, le
 * hachage `sha512` ou `sha256`, puis une signature `ssh-ed25519` de 64 octets. Cette signature
 * est vérifiée par ed25519 sur le message signé SSHSIG du texte. Rend l'empreinte de la clé
 * publique qui a signé (D77.5-al), `null` au moindre écart, sans jamais lever.
 */
function empreinteDeLaSignature(armure: string, texte: string): string | null {
  try {
    const base64 = armure.split('\n').slice(1, -2).join('');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
    const blob = Buffer.from(base64, 'base64');
    if (blob.toString('base64') !== base64) return null;
    const lu = lecteurSsh(blob);
    if (!lu.octets(6).equals(Buffer.from('SSHSIG')) || lu.octets(4).readUInt32BE(0) !== 1) {
      return null;
    }
    const clePublique = lu.chaine();
    const namespace = lu.chaine().toString('latin1');
    const reserve = lu.chaine();
    const hachage = lu.chaine().toString('latin1');
    const signature = lecteurSsh(lu.chaine());
    if (!lu.fini() || namespace !== 'git' || reserve.length !== 0) return null;
    if (hachage !== 'sha512' && hachage !== 'sha256') return null;
    const cle = lecteurSsh(clePublique);
    if (cle.chaine().toString('latin1') !== 'ssh-ed25519') return null;
    const x = cle.chaine();
    if (!cle.fini() || x.length !== 32) return null;
    if (signature.chaine().toString('latin1') !== 'ssh-ed25519') return null;
    const octetsSignature = signature.chaine();
    if (!signature.fini() || octetsSignature.length !== 64) return null;
    const signe = Buffer.concat([
      Buffer.from('SSHSIG'),
      chaineSsh('git'),
      chaineSsh(''),
      chaineSsh(hachage),
      chaineSsh(createHash(hachage).update(texte, 'utf8').digest()),
    ]);
    const publique = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: x.toString('base64url') },
      format: 'jwk',
    });
    if (!verify(null, signe, publique, octetsSignature)) return null;
    return empreinteOpenSsh(clePublique);
  } catch {
    return null;
  }
}

/**
 * D77.5-ap : `juge_le` tronqué à la seconde, s'il tient de 1970-01-01T00:00:00Z à
 * 9999-12-31T23:59:59Z, `null` sinon.
 */
function secondesSignees(jugeLe: string): number | null {
  const secondes = Math.floor(Date.parse(jugeLe) / 1000);
  return secondes >= 0 && secondes <= DERNIERE_SECONDE ? secondes : null;
}

function sha1Objet(type: string, octets: Buffer): string {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`${type} ${octets.length}\0`), octets]))
    .digest('hex');
}

/**
 * Le commit de verdict, préparé une seule fois avant la boucle de reprise (N1). Sans `signature`,
 * c'est le commit d'aujourd'hui : message, arbre, aucun parent (D77.5-af). Avec `signature`, il
 * est entièrement déterminé par le VPS (D77.5-ag, D77.5-ah) : blob, arbre et commit sont calculés
 * localement, auteur et committer constants sont datés de `juge_le` tronqué à la seconde, et
 * l'objet est signé par `ssh-keygen -Y sign -n git`. ed25519 étant déterministe, une nouvelle
 * tentative redonne exactement le même commit.
 */
async function preparerCommitVerdict(
  config: ConfigPublieurDepots,
  contexte: ContexteSignature,
  depot: DepotPublie,
  verdict: VerdictDepot,
  contenu: string,
) {
  const message = `aid-ci ${verdict.conclusion} ${verdict.tete}`;
  if (contexte === null) return { message, signe: null };

  const echec = new Error(`${ECHEC_SIGNATURE} ${depot.id}`);
  const blob = sha1Objet('blob', Buffer.from(contenu, 'utf8'));
  const arbre = sha1Objet(
    'tree',
    Buffer.concat([Buffer.from('100644 verdict.json\0'), Buffer.from(blob, 'hex')]),
  );
  // D77.5-ap : de 1970-01-01T00:00:00Z à 9999-12-31T23:59:59Z, sinon rien n'est signé.
  const secondes = secondesSignees(verdict.juge_le);
  if (secondes === null) throw echec;
  const ligne = `${NOM_AUTEUR} <${EMAIL_AUTEUR}> ${secondes} +0000`;
  const enTete = `tree ${arbre}\nauthor ${ligne}\ncommitter ${ligne}\n`;
  const nonSigne = `${enTete}\n${message}`;
  const { code, sortie: signature } = await lancerSshKeygen(
    config,
    ['-Y', 'sign', '-n', 'git', '-f', contexte.chemin],
    nonSigne,
  );
  if (code !== 0 || !ARMURE_RE.test(signature)) throw echec;
  // D77.5-al : la clé a pu changer depuis sa validation ; seule la clé validée peut signer.
  // D77.5-aq : la signature est entière et vérifiée sur le texte du commit non signé.
  if (empreinteDeLaSignature(signature, nonSigne) !== contexte.empreinte) throw echec;
  // Mesure 2 du §6 : GitHub garde la signature avec son saut de ligne final, et stocke le
  // message tel quel. L'en-tête `gpgsig` finit donc par une ligne de continuation réduite à une
  // espace, puis viennent la ligne vide et le message.
  const commit = sha1Objet(
    'commit',
    Buffer.from(`${enTete}gpgsig ${signature.replace(/\n/g, '\n ')}\n\n${message}`, 'utf8'),
  );
  const date = new Date(secondes * 1000).toISOString().replace('.000Z', 'Z');
  const identite = { name: NOM_AUTEUR, email: EMAIL_AUTEUR, date };
  return { message, signe: { identite, signature, blob, arbre, commit } };
}

type CommitVerdict = Awaited<ReturnType<typeof preparerCommitVerdict>>;

function configJwt(config: ConfigPublieurDepots, depot: DepotPublie): ConfigPublieur {
  return {
    api: config.api,
    depot: depot.nomDepot,
    appId: config.appId,
    installationId: config.installationId,
    cle: config.cle,
    resultats: config.resultats,
    maintenant: config.maintenant,
  };
}

function oublierJeton(config: ConfigPublieurDepots, id: string): void {
  jetonsParDepot.get(config)?.delete(id);
}

/**
 * Un jeton restreint au seul dépôt inscrit et à l'écriture du contenu (D77.4, §4.3 du brief),
 * gardé en cache par dépôt jusqu'à son expiration moins la marge.
 */
async function jetonDepot(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  signal?: AbortSignal,
): Promise<string> {
  const api = adresseApi(config.api);
  const court = nomCourtDepot(depot.nomDepot);
  if (![config.appId, config.installationId].every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error('Identifiants de l’App invalides');
  }

  let cache = jetonsParDepot.get(config);
  if (!cache) {
    cache = new Map();
    jetonsParDepot.set(config, cache);
  }
  const connu = cache.get(depot.id);
  if (connu && connu.expiration - maintenant(config) > MARGE_EXPIRATION_MS) return connu.valeur;

  const route = `app/installations/${config.installationId}/access_tokens`;
  const jwt = await signerJwt(configJwt(config, depot));
  const reponse = await poster(
    api,
    route,
    jwt,
    { repositories: [court], permissions: { contents: 'write' } },
    signal,
  );
  if (!reponse.ok) {
    void reponse.body?.cancel().catch(() => {});
    throw new ErreurApi(
      reponse.status,
      `${AVERTISSEMENT_JETON} ${depot.id} (HTTP ${reponse.status})`,
    );
  }

  const donnees = (await reponse.json().catch(() => null)) as {
    token?: unknown;
    expires_at?: unknown;
  } | null;
  const expiration = typeof donnees?.expires_at === 'string' ? Date.parse(donnees.expires_at) : NaN;
  if (
    typeof donnees?.token !== 'string' ||
    !donnees.token ||
    /[^!-~]/.test(donnees.token) ||
    !Number.isFinite(expiration) ||
    expiration <= maintenant(config)
  ) {
    throw new Error(`${AVERTISSEMENT_JETON} ${depot.id} (réponse invalide)`);
  }
  cache.set(depot.id, { valeur: donnees.token, expiration });
  return donnees.token;
}

async function patcher(
  api: URL,
  route: string,
  autorisation: string,
  corps: object,
  signal?: AbortSignal,
): Promise<Response> {
  const delai = AbortSignal.timeout(30_000);
  try {
    return await fetch(new URL(route, api), {
      method: 'PATCH',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${autorisation}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(corps),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, delai]) : delai,
    });
  } catch {
    throw new Error(`Requête impossible sur /${route}`);
  }
}

async function lireSha(reponse: Response, route: string): Promise<string> {
  const donnees = (await reponse.json().catch(() => null)) as { sha?: unknown } | null;
  if (typeof donnees?.sha !== 'string' || !donnees.sha) {
    throw new Error(`Réponse invalide sur /${route}`);
  }
  return donnees.sha;
}

async function creerObjet(
  api: URL,
  route: string,
  jeton: string,
  corps: object,
  signal?: AbortSignal,
): Promise<string> {
  const reponse = await poster(api, route, jeton, corps, signal);
  if (!reponse.ok) {
    void reponse.body?.cancel().catch(() => {});
    throw new ErreurApi(reponse.status, `HTTP ${reponse.status} /${route}`);
  }
  return lireSha(reponse, route);
}

/**
 * Écrit `refs/aid-ci/<tête>` par l'API Git Data (§4.2 du brief) : blob, arbre sans `base_tree`,
 * commit sans parent, puis création de la ref ; sur 422 (la ref existe), mise à jour forcée.
 * Hors de `refs/heads`, GitHub ne contrôle pas le fast-forward : `force` ne détecte rien, c'est
 * le publieur unique et le choix du bilan le plus récent qui garantissent l'ordre.
 * Avec `signature`, chaque SHA rendu par GitHub est comparé au calcul local : un écart arrête la
 * publication avant l'objet suivant, et le SHA rendu n'est jamais journalisé (D77.5-ag, ah).
 */
async function ecrireRefVerdict(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  { message, signe }: CommitVerdict,
  verdict: VerdictDepot,
  contenu: string,
  signal?: AbortSignal,
): Promise<void> {
  const api = adresseApi(config.api);
  const base = `repos/${depot.nomDepot}/git`;
  const divergence = () => new Error(`${DIVERGENCE} ${depot.id}`);

  for (let essai = 0; essai < 2; essai++) {
    const jeton = await jetonDepot(config, depot, signal);
    try {
      const blob = await creerObjet(
        api,
        `${base}/blobs`,
        jeton,
        { content: contenu, encoding: 'utf-8' },
        signal,
      );
      if (signe && blob !== signe.blob) throw divergence();
      const arbre = await creerObjet(
        api,
        `${base}/trees`,
        jeton,
        { tree: [{ path: 'verdict.json', mode: '100644', type: 'blob', sha: blob }] },
        signal,
      );
      if (signe && arbre !== signe.arbre) throw divergence();
      const commit = await creerObjet(
        api,
        `${base}/commits`,
        jeton,
        {
          message,
          tree: arbre,
          parents: [],
          ...(signe && {
            author: signe.identite,
            committer: signe.identite,
            signature: signe.signature,
          }),
        },
        signal,
      );
      // Un SHA différent : la ref n'est ni créée ni mise à jour.
      if (signe && commit !== signe.commit) throw divergence();

      const ref = `refs/aid-ci/${verdict.tete}`;
      const creation = await poster(api, `${base}/refs`, jeton, { ref, sha: commit }, signal);
      if (creation.ok) {
        void creation.body?.cancel().catch(() => {});
        return;
      }
      if (creation.status !== 422) {
        void creation.body?.cancel().catch(() => {});
        throw new ErreurApi(creation.status, `HTTP ${creation.status} /${base}/refs`);
      }
      // Seul le refus « la ref existe » autorise l'écrasement forcé (§4.2 du brief). Le corps
      // n'est lu que pour reconnaître ce message, et n'est jamais journalisé.
      const refus = (await creation.json().catch(() => null)) as { message?: unknown } | null;
      if (refus?.message !== 'Reference already exists') {
        throw new ErreurApi(422, `HTTP 422 /${base}/refs`);
      }

      const route = `${base}/refs/aid-ci/${verdict.tete}`;
      const mise = await patcher(api, route, jeton, { sha: commit, force: true }, signal);
      void mise.body?.cancel().catch(() => {});
      if (!mise.ok) throw new ErreurApi(mise.status, `HTTP ${mise.status} /${route}`);
      return;
    } catch (erreur) {
      const expire = erreur instanceof ErreurApi && erreur.statut === 401;
      if (!expire || essai === 1) throw erreur;
      oublierJeton(config, depot.id);
    }
  }
}

async function lireBilanValide(dossier: string, id: string, tete: string, empreinte: string) {
  try {
    const bilan = validerBilanDepot(
      JSON.parse(await readFile(join(dossier, 'bilan.json'), 'utf8')),
    );
    if (bilan?.depot === id && bilan.tete === tete && bilan.empreinte === empreinte) return bilan;
  } catch {
    // Un bilan absent ou illisible n'est jamais publié.
  }
  return null;
}

/**
 * La revue du bilan (77.5.1), lue dans `_revue.json` (D77.5-q) : `null` si elle est absente, invalide ou
 * d'une autre identité que le bilan. Sans revue, aucun verdict n'est publié (D77.5-n).
 */
async function lireRevueDuBilan(dossier: string, bilan: BilanDepot): Promise<RevueDepot | null> {
  try {
    const lue = validerRevueStockee(
      JSON.parse(await readFile(join(dossier, '_revue.json'), 'utf8')),
    );
    if (
      lue?.depot === bilan.depot &&
      lue.tete === bilan.tete &&
      lue.main === bilan.main &&
      lue.empreinte === bilan.empreinte
    ) {
      return { chemins: lue.chemins, trop_large: lue.trop_large, illisible: lue.illisible };
    }
  } catch {
    // Une revue absente ou illisible ne donne aucun verdict.
  }
  return null;
}

async function lireResultatsDuBilan(
  dossier: string,
  bilan: BilanDepot,
): Promise<ResultatDepot[] | null> {
  const resultats: ResultatDepot[] = [];
  for (const job of bilan.jobs) {
    try {
      const lu = validerResultatDepot(
        JSON.parse(await readFile(join(dossier, `${job}.json`), 'utf8')),
      );
      // `<job>.json` doit porter son propre job et l'identité du bilan : deux fichiers
      // valides intervertis ne sont jamais publiés (M2).
      if (
        !lu ||
        lu.job !== job ||
        lu.depot !== bilan.depot ||
        lu.tete !== bilan.tete ||
        lu.main !== bilan.main ||
        lu.empreinte !== bilan.empreinte
      ) {
        return null;
      }
      resultats.push(lu);
    } catch {
      return null;
    }
  }
  return resultats;
}

/**
 * Le verdict à publier pour une tête : celui du bilan le plus récent (D77.4-z), c'est-à-dire
 * celui dont le plus grand `fin` de ses jobs est le plus tardif, le mtime de `bilan.json`
 * départageant les ex æquo. Un bilan invalide ou dont le verdict ne se construit pas est ignoré.
 * La revue n'entre pas dans ce choix (D77.5-t) : elle est exigée ensuite, pour le bilan retenu
 * seul ; si elle manque ou ne correspond pas, rien n'est publié, jamais un bilan plus ancien.
 */
async function verdictDeLaTete(
  dossierDepot: string,
  id: string,
  tete: string,
): Promise<VerdictDepot | null> {
  let entrees;
  try {
    entrees = await readdir(join(dossierDepot, tete), { withFileTypes: true });
  } catch {
    return null;
  }

  let meilleur: Candidat | null = null;
  for (const entree of entrees) {
    const empreinte = entree.name;
    if (!entree.isDirectory() || !SHA_RE.test(empreinte)) continue;
    const dossier = join(dossierDepot, tete, empreinte);

    const bilan = await lireBilanValide(dossier, id, tete, empreinte);
    if (!bilan) continue;
    const resultats = await lireResultatsDuBilan(dossier, bilan);
    if (!resultats || resultats.length === 0) continue;

    const recence = Math.max(...resultats.map(({ fin }) => Date.parse(fin)));
    if (!Number.isFinite(recence)) continue;
    // `juge_le` est l'instant du dernier job : le verdict d'un même bilan ne change pas d'un
    // passage à l'autre, sans quoi la trace de publication ne retiendrait jamais rien.
    const verdict = construireVerdictDepot(bilan, resultats, new Date(recence).toISOString());
    if (!verdict) continue;

    const mtime = await stat(join(dossier, 'bilan.json')).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    );
    if (
      !meilleur ||
      recence > meilleur.recence ||
      (recence === meilleur.recence && mtime > meilleur.mtime)
    ) {
      meilleur = { verdict, recence, mtime, dossier, bilan, resultats };
    }
  }
  if (!meilleur) return null;
  const revue = await lireRevueDuBilan(meilleur.dossier, meilleur.bilan);
  if (!revue) return null;
  return construireVerdictDepot(
    meilleur.bilan,
    meilleur.resultats,
    new Date(meilleur.recence).toISOString(),
    revue,
  );
}

function empreinteVerdict(contenu: string): string {
  return createHash('sha256').update(contenu).digest('hex');
}

function clePublication(racine: string, depot: DepotPublie, tete: string): string {
  return `${racine}\u0000${depot.id}\u0000${tete}`;
}

/**
 * La trace est un JSON strict : empreinte du verdict, sa date de jugement et l'état de la
 * publication (B1, D77.4-ab). Une trace sans `publie` est du format précédent, qui ne s'écrivait
 * qu'après une publication réussie : elle se lit comme publiée. Une trace sans `cle_signature`
 * valide vaut non signée (B1 du 77.5.2). Tout autre contenu — fichier tronqué ou illisible — vaut
 * « rien publié de connu ».
 */
function lireTracePubliee(texte: string | null): Publication | null {
  if (texte === null) return null;
  try {
    const lu = JSON.parse(texte) as {
      empreinte?: unknown;
      juge_le?: unknown;
      publie?: unknown;
      cle_signature?: unknown;
    } | null;
    if (
      !lu ||
      typeof lu !== 'object' ||
      typeof lu.empreinte !== 'string' ||
      !/^[0-9a-f]{64}$/.test(lu.empreinte) ||
      typeof lu.juge_le !== 'string' ||
      !Number.isFinite(Date.parse(lu.juge_le))
    ) {
      return null;
    }
    return {
      empreinte: lu.empreinte,
      juge_le: lu.juge_le,
      publie: typeof lu.publie === 'boolean' ? lu.publie : true,
      cle_signature:
        typeof lu.cle_signature === 'string' && EMPREINTE_CLE_RE.test(lu.cle_signature)
          ? lu.cle_signature
          : null,
    };
  } catch {
    return null;
  }
}

/** Écrit la trace d'une tête, verrou des résultats tenu le temps du seul remplacement. */
async function ecrireTracePublication(
  config: ConfigPublieurDepots,
  chemin: string,
  publication: Publication,
): Promise<void> {
  await avecResultats(config.resultats, () => ecrireTrace(chemin, JSON.stringify(publication)));
}

/**
 * Prépare la publication d'une tête, verrou tenu : lecture des bilans, des résultats et de la
 * trace. Le verrou n'est jamais tenu pendant les requêtes réseau (M3).
 */
async function preparerTete(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  tete: string,
): Promise<Prepare | null> {
  return avecResultats(config.resultats, async (racine) => {
    const dossierDepot = join(racine, 'depots', depot.id);
    const verdict = await verdictDeLaTete(dossierDepot, depot.id, tete);
    if (!verdict) return null;
    const contenu = `${JSON.stringify(verdict, null, 2)}\n`;
    const trace = join(dossierDepot, tete, NOM_TRACE);
    const lue = lireTracePubliee(await readFile(trace, 'utf8').catch(() => null));
    return { verdict, contenu, empreinte: empreinteVerdict(contenu), trace, lue };
  });
}

async function publierDepot(
  config: ConfigPublieurDepots,
  depot: DepotPublie,
  contexte: ContexteSignature,
  signal?: AbortSignal,
): Promise<number> {
  const cleSignature = contexte?.empreinte ?? null;
  const lu = await avecResultats(config.resultats, async (racine) => {
    // D77.5-ar : la mémoire est indexée par la racine en chemin réel, liens symboliques résolus.
    // D77.5-av : jamais de chemin non résolu comme identité ; `realpath` en échec, ce dépôt
    // attend le passage suivant, avant toute intention et toute écriture réseau.
    const reelle = await realpath(racine).catch(() => null);
    if (reelle === null) return null;
    try {
      const entrees = await readdir(join(racine, 'depots', depot.id), { withFileTypes: true });
      const tetes = entrees
        .filter((entree) => entree.isDirectory() && SHA_RE.test(entree.name))
        .map(({ name }) => name);
      return { racineReelle: reelle, tetes };
    } catch {
      return { racineReelle: reelle, tetes: [] };
    }
  });
  if (lu === null) {
    // Texte fixe : ni chemin, ni message d'erreur système.
    console.warn(`${RACINE_ILLISIBLE} ${depot.id} : verdict non publié`);
    return 0;
  }
  const { racineReelle, tetes } = lu;

  const connues = publicationsConnues;
  // D77.5-at : toutes les publications du dépôt sont préparées, signatures comprises, avant sa
  // première écriture réseau. Une seule préparation en échec, et rien n'est publié pour ce dépôt
  // à ce passage. Les objets préparés servent aussi aux reprises 401 et 422.
  const lot: { cle: string; prepare: Prepare; commit: CommitVerdict }[] = [];
  for (const tete of tetes) {
    if (signal?.aborted) return 0;

    const prepare = await preparerTete(config, depot, tete);
    if (!prepare) continue;

    const cle = clePublication(racineReelle, depot, tete);
    const deja = [connues.get(cle), prepare.lue].filter((v): v is Publication => Boolean(v));
    // Une intention restée à `publie: false` pour la même empreinte est republiée : c'est la
    // réparation d'une publication interrompue (D77.4-ab). Avec `signature`, « déjà publié »
    // exige aussi la même clé : son activation ou sa rotation republie une fois (B1 du 77.5.2).
    const publiee = ({ empreinte, publie, cle_signature }: Publication) =>
      publie &&
      empreinte === prepare.empreinte &&
      (cleSignature === null || cle_signature === cleSignature);
    if (deja.some(publiee)) continue;
    // Un verdict antérieur au dernier publié ne reprend jamais la main, même après un
    // redémarrage : c'est la date gardée dans la trace qui le dit, publiée ou seulement
    // envisagée (B1, D77.4-ab).
    const publieLe = Math.max(...deja.map(({ juge_le }) => Date.parse(juge_le)), -Infinity);
    if (Number.isFinite(publieLe) && Date.parse(prepare.verdict.juge_le) < publieLe) continue;

    // D77.5-as : la plage de dates d'une publication signée est contrôlée avant l'intention ;
    // hors plage, rien n'est écrit, et un bilan corrigé reste publiable au passage suivant.
    if (contexte !== null && secondesSignees(prepare.verdict.juge_le) === null) {
      console.warn(`${ECHEC_SIGNATURE} ${depot.id}`);
      return 0;
    }
    try {
      const commit = await preparerCommitVerdict(
        config,
        contexte,
        depot,
        prepare.verdict,
        prepare.contenu,
      );
      lot.push({ cle, prepare, commit });
    } catch {
      console.warn(`${ECHEC_SIGNATURE} ${depot.id}`);
      return 0;
    }
  }

  let publies = 0;
  for (const { cle, prepare, commit } of lot) {
    if (signal?.aborted) return publies;

    const publication = {
      empreinte: prepare.empreinte,
      juge_le: prepare.verdict.juge_le,
      cle_signature: cleSignature,
    };
    // L'intention est persistée avant toute écriture réseau : sans elle, rien n'est publié pour
    // cette tête, qui attend le passage suivant (D77.4-ab). Les autres têtes continuent.
    try {
      await ecrireTracePublication(config, prepare.trace, { ...publication, publie: false });
    } catch {
      console.warn(`${AVERTISSEMENT_TRACE} ${depot.id}`);
      continue;
    }
    // D77.5-am : l'intention persistée l'emporte désormais ; une publication plus ancienne
    // gardée en mémoire ne doit plus la masquer, même si la réponse réseau est perdue.
    connues.delete(cle);

    try {
      await ecrireRefVerdict(config, depot, commit, prepare.verdict, prepare.contenu, signal);
    } catch (erreur) {
      if (signal?.aborted) return publies;
      if (depot.prive) {
        console.warn('Publication du verdict privé en échec');
        return publies;
      }
      const message = (erreur as Error).message;
      // Un dépôt absent de l'installation de l'App échoue ici : texte fixe, identifiant et code
      // HTTP, jamais le corps de la réponse, et les autres dépôts continuent.
      if (erreur instanceof ErreurApi && message.startsWith(AVERTISSEMENT_JETON)) {
        console.warn(message);
        return publies;
      }
      console.warn(`${AVERTISSEMENT_PUBLICATION} ${depot.id} : ${message}`);
      // Après une erreur d'API, les autres têtes de ce dépôt attendent le passage suivant : un
      // dépôt en panne ne consomme pas le passage des autres (M3).
      return publies;
    }

    publies++;
    connues.set(cle, { ...publication, publie: true });
    // L'échec d'écriture de la trace est isolé : la mémoire du processus évite la republication,
    // et les têtes comme les dépôts suivants continuent (M1). L'intention reste sur le disque :
    // au passage suivant d'un autre processus, le même verdict est republié, sans régression.
    try {
      await ecrireTracePublication(config, prepare.trace, { ...publication, publie: true });
    } catch {
      console.warn(`${AVERTISSEMENT_TRACE} ${depot.id}`);
    }
  }
  return publies;
}

async function passerDepots(config: ConfigPublieurDepots, signal?: AbortSignal): Promise<number> {
  // La clé est vérifiée une fois par passage, avant toute intention et toute requête : refusée,
  // rien ne bouge, et aucun verdict n'est publié non signé (D77.5-ae, N2).
  // Le mode de publication est capturé ici, une seule fois, dans un contexte immuable (D77.5-an).
  const chemin = config.signature;
  let contexte: ContexteSignature = null;
  if (chemin !== undefined) {
    const empreinte = await empreinteCleSignature(config, chemin);
    if (!empreinte) {
      console.warn(REFUS_CLE);
      return 0;
    }
    contexte = Object.freeze({ chemin, empreinte });
  }
  let publies = 0;
  for (const depot of config.depots) {
    if (signal?.aborted) break;
    publies += await publierDepot(config, depot, contexte, signal);
  }
  return publies;
}

/**
 * Publie le verdict de chaque tête jugée des dépôts inscrits, et rend le nombre de publications.
 * Les passages se suivent : deux appels concurrents ne s'entrelacent jamais, sinon un passage
 * suspendu pendant le réseau écraserait la ref avec un verdict plus ancien (M3). Le verrou est
 * propre à ce publieur : il n'immobilise ni `avecResultats` ni le publieur d'aidboard.
 */
export async function publierDepots(
  config: ConfigPublieurDepots,
  signal?: AbortSignal,
): Promise<number> {
  const precedent = passagesDepots;
  const passage = (async () => {
    await precedent.catch(() => {});
    return passerDepots(config, signal);
  })();
  passagesDepots = passage;
  try {
    return await passage;
  } finally {
    if (passagesDepots === passage) passagesDepots = Promise.resolve(0);
  }
}

export async function publieurDepots(
  config: ConfigPublieurDepots,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await publierDepots(config, signal);
    } catch {
      if (!signal.aborted) console.warn('Passage du publieur des dépôts inscrits en échec');
    }
    await attendre(config.intervalleMs ?? 60_000, undefined, { signal }).catch(() => {});
  }
}
