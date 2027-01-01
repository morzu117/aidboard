import {
  analyserDeclaration,
  CHEMIN_DECLARATION,
  TAILLE_MAX_DECLARATION,
} from '../../../ci/declaration.js';
import {
  JUGE_PAR,
  validerVerdictDepot,
  type ConclusionVerdict,
  type JobVerdict,
} from '../../../ci/verdict-depot-schema.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Db } from '../db.js';
import { empreinteSignataires } from '../signataires.js';
import { gitBoucle, gitBoucleOctets, gitLivraison, protectionsGit } from './git.js';
import { depotValide, lireRefDistante, shaValide } from './mergeur.js';

/**
 * Le verdict du VPS tel qu'AID le garde (D77.6-b) : sans journaux, ni unités, ni invocations.
 * Il est persisté avec les conditions du merge et servi par l'API.
 */
export interface ResumeVerdict {
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  conclusion: ConclusionVerdict;
  juge_le: string;
  jobs: { nom: string; conclusion: JobVerdict['conclusion']; raison: string }[];
}

export type LectureVerdictVps =
  | { etat: 'absent' }
  | { etat: 'illisible'; raison: string }
  | { etat: 'lu'; commit: string; verdict: ResumeVerdict };

/** Taille maximale de `verdict.json`, lue avant le contenu (§9 a). */
const TAILLE_MAX_VERDICT = 1024 * 1024;
/** D77.6-bi : la marge du tampon de lecture d'un blob borné, au-delà de sa taille maximale. */
const MARGE_TAMPON = 4096;

// L'arbre du verdict en octets : une seule entrée, `100644 verdict.json\0`, puis l'oid binaire.
const ENTREE_ARBRE_VERDICT = Buffer.from('100644 verdict.json\0');
const TAILLE_OID = 20;

class VerdictIllisible extends Error {}

/** Une raison à texte fixe : ni chemin local, ni sortie de git. */
function exiger(condition: unknown, raison: string): asserts condition {
  if (!condition) throw new VerdictIllisible(raison);
}

async function etape<T>(raison: string, lecture: () => Promise<T>): Promise<T> {
  try {
    return await lecture();
  } catch {
    throw new VerdictIllisible(raison);
  }
}

/** Le type exact d'un objet, lu avant toute lecture typée : `cat-file <type>` déréférence un tag. */
async function exigerType(depot: string, oid: string, type: string, raison: string) {
  const lu = await etape(raison, () => lireObjet(depot, ['cat-file', '-t', oid]));
  exiger(lu.trim() === type, raison);
}

/** 77.6.3a (D77.6-q) : toute vérification de signature en échec, sans détail. */
export const RAISON_SIGNATURE = 'Signature du verdict invalide.';
export const RAISON_SIGNATAIRES = 'Signataires du verdict illisibles.';
export const RAISON_GIT = 'Git du verdict introuvable.';
export const RAISON_REJEU = 'Verdict plus ancien que le dernier lu.';
/** D77.6-ay : un objet lu dont l'empreinte recalculée n'est pas son oid. */
export const RAISON_ALTERE = 'Objet du verdict altéré.';
/** D77.6-ba : `juge_le` au-delà de maintenant + MARGE_FUTUR. */
export const RAISON_FUTUR = 'Verdict daté dans le futur.';
/** D77.6-bd : la clé du fichier n'est plus celle lue au chargement de la configuration. */
export const RAISON_CLE_CHANGEE = 'Clé de signature changée depuis le démarrage.';
/** D77.6-bh : aucune empreinte de clé figée (mode vps persisté avant l'épinglage, ou vide). */
export const RAISON_CLE_ABSENTE = 'Empreinte de la clé de signature absente.';

const MARGE_FUTUR = 10 * 60_000;

// Le PATH maîtrisé de `verify-commit` : ssh-keygen y est pris, jamais dans le PATH du processus.
const PATH_SIGNATURE = '/usr/bin:/bin';
// Présent sous macOS comme sous Linux, contrairement à /bin/false.
const REFUS = '/usr/bin/false';
// D77.6-x : la vérification et les lectures d'objets du verdict prennent ce git, jamais celui
// du PATH du processus. Présent sous macOS comme sous Linux.
const GIT_FIXE = '/usr/bin/git';

const lireObjet = (depot: string, args: string[]) =>
  gitBoucle(depot, args, undefined, undefined, GIT_FIXE);

/** L'oid sha1 d'un objet git, d'après son type et ses octets (copie de `ci/publieur-depots.ts`). */
function sha1Objet(type: string, octets: Buffer): string {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`${type} ${octets.length}\0`), octets]))
    .digest('hex');
}

/**
 * D77.6-ay : les octets de l'objet `oid`, lus par le git fixe et rattachés à leur oid avant
 * toute analyse : `cat-file` ne recalcule pas l'empreinte d'un objet libre réécrit.
 * D77.6-bi : avec `borne`, le tampon de lecture est limité à sa taille plus une marge, et la
 * taille des octets lus est revérifiée.
 */
async function lireObjetVerifie(
  depot: string,
  type: string,
  oid: string,
  raison: string,
  borne?: { taille: number; raison: string },
) {
  const octets = await etape(raison, () =>
    gitBoucleOctets(depot, ['cat-file', type, oid], GIT_FIXE, borne && borne.taille + MARGE_TAMPON),
  );
  exiger(!borne || octets.length <= borne.taille, borne?.raison ?? raison);
  exiger(sha1Objet(type, octets) === oid, RAISON_ALTERE);
  return octets;
}

/**
 * D77.6-af : l'empreinte de l'unique ligne de succès SSH de `verify-commit`, sur stdout et
 * stderr réunis ; `null` sans ligne `Good`, avec plus d'une, ou si elle n'est pas reconnue.
 * D77.6-an : la sortie réunie contient exactement une empreinte `SHA256:` reconnue.
 */
export function empreinteSignatureSsh(stdout: string, stderr: string): string | null {
  const sortie = `${stdout}\n${stderr}`;
  const succes = sortie.split('\n').filter((ligne) => /\bGood\b/.test(ligne));
  if (succes.length !== 1 || sortie.match(/SHA256:[A-Za-z0-9+/]{43}/g)?.length !== 1) return null;
  return (
    /^Good "git" signature for .+ with ED25519 key (SHA256:[A-Za-z0-9+/]{43})$/.exec(
      succes[0]!,
    )?.[1] ?? null
  );
}

/**
 * D77.6-q et §7 : le commit de verdict est signé par l'unique clé ed25519 de `signataires`.
 * Sur la ligne de commande, l'outil de chaque format est imposé (git choisit l'outil d'après la
 * signature, pas d'après `gpg.format`) ; ni configuration système ou globale, ni PATH du
 * compte. Le succès exige le code 0 ET l'empreinte de la clé du fichier.
 */
async function verifierSignature(
  depot: string,
  commit: string,
  signataires: unknown,
  empreinteCle: string,
) {
  const attendue = await etape(RAISON_SIGNATAIRES, async () =>
    typeof signataires === 'string' && isAbsolute(signataires)
      ? empreinteSignataires(await readFile(signataires, 'utf8'))
      : null,
  );
  exiger(attendue, RAISON_SIGNATAIRES);
  // D77.6-bd : l'empreinte relue du fichier est celle figée au chargement de la configuration.
  exiger(attendue === empreinteCle, RAISON_CLE_CHANGEE);
  const sshKeygen = PATH_SIGNATURE.split(':')
    .map((dossier) => join(dossier, 'ssh-keygen'))
    .find((chemin) => existsSync(chemin));
  exiger(sshKeygen && shaValide(commit), RAISON_SIGNATURE);
  const sortie = await etape(
    RAISON_SIGNATURE,
    () =>
      new Promise<{ stdout: string; stderr: string }>((resoudre, rejeter) => {
        const enfant = execFile(
          GIT_FIXE,
          [
            ...protectionsGit,
            '-c',
            'gpg.format=ssh',
            '-c',
            `gpg.ssh.allowedSignersFile=${signataires as string}`,
            '-c',
            `gpg.ssh.program=${sshKeygen}`,
            '-c',
            `gpg.program=${REFUS}`,
            '-c',
            `gpg.x509.program=${REFUS}`,
            'verify-commit',
            commit,
          ],
          {
            cwd: depot,
            env: {
              PATH: PATH_SIGNATURE,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
              GIT_OPTIONAL_LOCKS: '0',
              LC_ALL: 'C',
            },
            timeout: 10_000,
            killSignal: 'SIGKILL',
          },
          (erreur, stdout, stderr) => (erreur ? rejeter(erreur) : resoudre({ stdout, stderr })),
        );
        enfant.stdin?.end();
      }),
  );
  exiger(empreinteSignatureSsh(sortie.stdout, sortie.stderr) === attendue, RAISON_SIGNATURE);
}

async function formatSha1(depot: string): Promise<boolean> {
  return (await lireObjet(depot, ['rev-parse', '--show-object-format'])).trim() === 'sha1';
}

/**
 * Lit le verdict publié par le VPS dans `refs/aid-ci/<tête>` d'`origin` (D77.6-b).
 * Le commit est récupéré par son SHA : aucune ref locale créée, `FETCH_HEAD` intact.
 * 77.6.3a : sa signature est vérifiée avant toute lecture de son arbre (D77.6-q). Toute la
 * lecture passe par le git fixe, vérifié avant tout autre appel (D77.6-ah). Chaque objet lu est
 * rattaché à son oid (D77.6-ay). `empreinteCle`, figée au chargement de la configuration, est
 * comparée à celle du fichier `signataires` à chaque lecture (D77.6-bd) ; absente ou vide, toute
 * lecture est illisible (D77.6-bh).
 * Ne lève jamais : toute erreur rend `illisible` (§9 b).
 */
export async function lireVerdictVps(
  depot: string,
  tete: string,
  { id, signataires, empreinteCle }: { id: string; signataires: string; empreinteCle: string },
  memoriser?: (jugeLe: string) => void,
): Promise<LectureVerdictVps> {
  try {
    // D77.6-bh : avant tout, y compris pour un appel direct ou un mode vps persisté sans elle.
    exiger(typeof empreinteCle === 'string' && empreinteCle !== '', RAISON_CLE_ABSENTE);
    exiger(existsSync(GIT_FIXE), RAISON_GIT);
    exiger(shaValide(tete), 'Tête illisible.');
    exiger(
      await etape('Format d’objet du dépôt illisible.', () => formatSha1(depot)),
      'Format d’objet du dépôt autre que sha1.',
    );
    const commit = await etape('Référence de verdict distante illisible.', () =>
      lireRefDistante(depot, `refs/aid-ci/${tete}`, GIT_FIXE),
    );
    if (!commit) return { etat: 'absent' };
    await etape('Récupération du commit de verdict impossible.', () =>
      gitLivraison(
        depot,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-recurse-submodules',
          // Ni mapping de remote.origin.fetch, ni nettoyage : aucune ref locale touchée.
          '--refmap=',
          '--no-prune',
          'origin',
          commit,
        ],
        GIT_FIXE,
      ),
    );

    await exigerType(depot, commit, 'commit', 'Commit de verdict illisible.');
    await verifierSignature(depot, commit, signataires, empreinteCle);
    const objet = await lireObjetVerifie(depot, 'commit', commit, 'Commit de verdict illisible.');
    const entetes = objet.toString('utf8').split('\n\n', 1)[0]!.split('\n');
    exiger(!entetes.some((ligne) => ligne.startsWith('parent ')), 'Commit de verdict avec parent.');
    const arbre = /^tree ([0-9a-f]{40})$/.exec(entetes[0] ?? '')?.[1];
    exiger(arbre, 'Commit de verdict illisible.');
    await exigerType(depot, arbre, 'tree', 'Arbre du verdict illisible.');

    const entrees = await lireObjetVerifie(depot, 'tree', arbre, 'Arbre du verdict illisible.');
    exiger(
      entrees.length === ENTREE_ARBRE_VERDICT.length + TAILLE_OID &&
        entrees.subarray(0, ENTREE_ARBRE_VERDICT.length).equals(ENTREE_ARBRE_VERDICT),
      'Arbre du verdict non conforme.',
    );
    const blob = entrees.subarray(ENTREE_ARBRE_VERDICT.length).toString('hex');
    await exigerType(depot, blob, 'blob', 'Verdict illisible.');

    const taille = Number(
      (
        await etape('Taille du verdict illisible.', () =>
          lireObjet(depot, ['cat-file', '-s', blob]),
        )
      ).trim(),
    );
    exiger(
      Number.isSafeInteger(taille) && taille >= 0 && taille <= TAILLE_MAX_VERDICT,
      'Verdict trop volumineux.',
    );
    // D77.6-bi : la taille est revérifiée sur les octets lus, le tampon borné.
    const octets = await lireObjetVerifie(depot, 'blob', blob, 'Verdict illisible.', {
      taille: TAILLE_MAX_VERDICT,
      raison: 'Verdict trop volumineux.',
    });

    let entree: unknown;
    try {
      entree = JSON.parse(octets.toString('utf8'));
    } catch {
      throw new VerdictIllisible('Verdict qui n’est pas du JSON.');
    }
    const verdict = validerVerdictDepot(entree);
    exiger(verdict, 'Verdict refusé par le schéma aid-ci-verdict/1.');
    exiger(verdict.tete === tete, 'Verdict publié pour une autre tête.');
    exiger(verdict.depot === id, 'Verdict d’un autre dépôt.');
    exiger(verdict.juge_par === JUGE_PAR, 'Verdict jugé par un autre que la CI locale.');
    // D77.6-ba : daté au-delà de la marge, refusé avant la mémorisation.
    exiger(Date.parse(verdict.juge_le) <= Date.now() + MARGE_FUTUR, RAISON_FUTUR);
    // D77.6-aq : authentifié, le verdict est mémorisé avant la relecture de la ref ; si elle a
    // bougé, il reste refusé, mais le maximum partagé a avancé.
    memoriser?.(verdict.juge_le);
    // La ref distante est relue : déplacée ou disparue depuis ls-remote, le verdict est illisible.
    const relue = await etape('Référence de verdict distante illisible.', () =>
      lireRefDistante(depot, `refs/aid-ci/${tete}`, GIT_FIXE),
    );
    exiger(relue === commit, 'Référence de verdict déplacée pendant la lecture.');

    return {
      etat: 'lu',
      commit,
      verdict: {
        depot: verdict.depot,
        tete: verdict.tete,
        main: verdict.main,
        empreinte: verdict.empreinte,
        conclusion: verdict.conclusion,
        juge_le: verdict.juge_le,
        jobs: verdict.jobs.map(({ nom, conclusion, raison }) => ({ nom, conclusion, raison })),
      },
    };
  } catch (erreur) {
    return {
      etat: 'illisible',
      raison:
        erreur instanceof VerdictIllisible ? erreur.message : 'Lecture du verdict impossible.',
    };
  }
}

// Créée à la demande, sans migration : la version du schéma de la base ne change pas.
const TABLE_VERDICTS_LUS =
  'CREATE TABLE IF NOT EXISTS verdicts_vps_lus (cle TEXT PRIMARY KEY NOT NULL, juge_le TEXT NOT NULL)';

/**
 * D77.6-av : le maximum de sécurité en mémoire, `<id du dépôt>/<tête>` → `juge_le` le plus
 * récent authentifié, partagé par toutes les boucles du processus (même portée que le verrou de
 * merge vps). Il ne recule jamais et survit à un échec de la persistance SQLite, qu'il permet de
 * réessayer. Valable pour un seul processus daemon : perdu au redémarrage.
 */
const maximaEnMemoire = new Map<string, string>();

/**
 * Réservé aux tests : vide la carte en mémoire, comme le redémarrage du daemon. Chaque montage
 * de test est un daemon neuf (sa propre base) ; sans cela, la carte d'un cas passe au suivant
 * dès que les deux produisent la même tête (mêmes contenus, auteurs et seconde de commit).
 */
export function oublierMaximaEnMemoire(): void {
  maximaEnMemoire.clear();
}

function avancerEnMemoire(cle: string, jugeLe: string): void {
  const connu = maximaEnMemoire.get(cle);
  if (connu === undefined || Date.parse(jugeLe) > Date.parse(connu))
    maximaEnMemoire.set(cle, jugeLe);
}

/** Avance le maximum persisté de `cle` jusqu'à `jugeLe`, sans jamais le faire reculer. */
function persisterMaximum(db: Db, cle: string, jugeLe: string): void {
  const juge = Date.parse(jugeLe);
  db.transaction(() => {
    db.exec(TABLE_VERDICTS_LUS);
    const commun = db.prepare('SELECT juge_le FROM verdicts_vps_lus WHERE cle = ?').get(cle) as
      { juge_le: string } | undefined;
    if (commun !== undefined && !(juge > Date.parse(commun.juge_le))) return;
    db.prepare(
      'INSERT INTO verdicts_vps_lus (cle, juge_le) VALUES (?, ?) ON CONFLICT (cle) DO UPDATE SET juge_le = excluded.juge_le',
    ).run(cle, jugeLe);
  }).immediate();
}

/** D77.6-av : nouvel essai de persistance du maximum en mémoire ; un échec est sans effet. */
function reessayerPersistance(db: Db, cle: string): void {
  const enMemoire = maximaEnMemoire.get(cle);
  if (enMemoire === undefined) return;
  try {
    persisterMaximum(db, cle, enMemoire);
  } catch {
    // La mémoire garde la valeur ; le prochain contrôle ou la prochaine mémorisation réessaie.
  }
}

/**
 * D77.6-v, D77.6-w : le contrôle chronologique d'un verdict, partagé par les conditions et
 * l'exécution du merge. Un verdict vérifié plus ancien que le dernier lu pour `cle`
 * (`<id>/<tête>`) devient illisible ; sinon, même rouge, il devient la mémoire, que l'appelant
 * persiste avant de décider.
 * D77.6-ai, A4 : le dernier lu est le plus récent de deux sources, le maximum commun à toutes
 * les boucles, dans l'état du daemon, qui fait foi, et la copie de la boucle (`verdictsLus`).
 * Le maximum commun est comparé et mis à jour dans une seule transaction.
 * D77.6-av : le maximum en mémoire du daemon compte aussi ; un rejeu refusé réessaie de le
 * persister.
 */
export function controlerRejeu(
  db: Db,
  lecture: LectureVerdictVps,
  cle: string,
  verdictsLus: Record<string, string> | undefined,
): { lecture: LectureVerdictVps; verdictsLus: Record<string, string> | undefined } {
  if (lecture.etat !== 'lu') return { lecture, verdictsLus };
  const juge = Date.parse(lecture.verdict.juge_le);
  const retenu = db
    .transaction(() => {
      db.exec(TABLE_VERDICTS_LUS);
      const commun = db.prepare('SELECT juge_le FROM verdicts_vps_lus WHERE cle = ?').get(cle) as
        { juge_le: string } | undefined;
      if (
        [commun?.juge_le, verdictsLus?.[cle], maximaEnMemoire.get(cle)].some(
          (dernier) => dernier !== undefined && juge < Date.parse(dernier),
        )
      )
        return false;
      db.prepare(
        'INSERT INTO verdicts_vps_lus (cle, juge_le) VALUES (?, ?) ON CONFLICT (cle) DO UPDATE SET juge_le = excluded.juge_le',
      ).run(cle, lecture.verdict.juge_le);
      return true;
    })
    .immediate();
  if (!retenu) {
    reessayerPersistance(db, cle);
    return { lecture: { etat: 'illisible', raison: RAISON_REJEU }, verdictsLus };
  }
  return { lecture, verdictsLus: { ...verdictsLus, [cle]: lecture.verdict.juge_le } };
}

/**
 * D77.6-aq : un verdict authentifié, même refusé ensuite (ref déplacée pendant la lecture), fait
 * avancer le maximum partagé de `cle`, sans jamais le faire reculer.
 * D77.6-av : le maximum en mémoire avance d'abord, puis la persistance est tentée avec sa valeur
 * (ce qui réessaie un échec antérieur). Un échec de persistance est levé : la lecture en cours
 * reste illisible, mais la mémoire garde la valeur.
 */
export function memoriserVerdictLu(db: Db, cle: string, jugeLe: string): void {
  if (!Number.isFinite(Date.parse(jugeLe))) return;
  avancerEnMemoire(cle, jugeLe);
  persisterMaximum(db, cle, maximaEnMemoire.get(cle)!);
}

/**
 * D77.6-ap : le maximum partagé `juge_le` de `cle`, relu juste avant le merge, ou `null`.
 * D77.6-av : le plus récent de la base et du maximum en mémoire ; si la mémoire dépasse la base,
 * sa persistance est réessayée. Une erreur de lecture de la base est levée.
 */
export function maximumVerdictLu(db: Db, cle: string): string | null {
  db.exec(TABLE_VERDICTS_LUS);
  const commun = db.prepare('SELECT juge_le FROM verdicts_vps_lus WHERE cle = ?').get(cle) as
    { juge_le: string } | undefined;
  const enMemoire = maximaEnMemoire.get(cle);
  if (
    enMemoire !== undefined &&
    (commun === undefined || Date.parse(enMemoire) > Date.parse(commun.juge_le))
  ) {
    reessayerPersistance(db, cle);
    return enMemoire;
  }
  return commun?.juge_le ?? null;
}

/**
 * D77.6-bg : les entrées d'un arbre git au format binaire (`<mode> <nom>\0<20 octets>`), lues
 * entrée par entrée. Une entrée malformée lève.
 */
function entreesArbre(octets: Buffer): { mode: string; nom: string; oid: string }[] {
  const entrees: { mode: string; nom: string; oid: string }[] = [];
  let position = 0;
  while (position < octets.length) {
    const espace = octets.indexOf(0x20, position);
    exiger(espace > position, 'Arbre illisible.');
    const zero = octets.indexOf(0, espace + 1);
    exiger(zero > espace + 1 && zero + 1 + TAILLE_OID <= octets.length, 'Arbre illisible.');
    const mode = octets.subarray(position, espace).toString('latin1');
    exiger(/^[0-7]{5,6}$/.test(mode), 'Arbre illisible.');
    entrees.push({
      mode,
      nom: octets.subarray(espace + 1, zero).toString('utf8'),
      oid: octets.subarray(zero + 1, zero + 1 + TAILLE_OID).toString('hex'),
    });
    position = zero + 1 + TAILLE_OID;
  }
  return entrees;
}

/** D77.6-bg : l'entrée `nom` d'un arbre, au mode exigé ; `null` si absente, en double ou autre. */
function entreeArbre(octets: Buffer, nom: string, mode: string): string | null {
  const trouvees = entreesArbre(octets).filter((entree) => entree.nom === nom);
  return trouvees.length === 1 && trouvees[0]!.mode === mode ? trouvees[0]!.oid : null;
}

/**
 * L'oid du blob `.aid/ci.json` au commit de main déjà lu par la boucle (D77.6-c), ou `null`
 * si la déclaration est absente, invalide ou illisible. Ne lève jamais.
 * D77.6-bg : lue par une chaîne vérifiée, commit de main → arbre racine → entrée `.aid` (mode
 * `40000`) → arbre `.aid` → entrée `ci.json` (mode `100644`) → blob, chaque objet rattaché à son
 * oid avant d'être analysé ; mêmes règles que `lireDeclarationAuCommit` (`ci/`), dont le
 * comportement côté VPS est inchangé.
 */
export async function empreinteDeclarationMain(
  depot: string,
  shaMain: string,
): Promise<string | null> {
  try {
    // D77.6-ah : lue par le git fixe, comme le verdict auquel elle est comparée.
    if (!shaValide(shaMain) || !(await formatSha1(depot))) return null;
    const illisible = 'Déclaration de main illisible.';
    const commit = await lireObjetVerifie(depot, 'commit', shaMain, illisible);
    const racine = /^tree ([0-9a-f]{40})\n/.exec(commit.toString('utf8'))?.[1];
    exiger(racine, illisible);
    const [dossier, fichier] = CHEMIN_DECLARATION.split('/') as [string, string];
    const arbreAid = entreeArbre(
      await lireObjetVerifie(depot, 'tree', racine, illisible),
      dossier,
      '40000',
    );
    if (!arbreAid) return null;
    const blob = entreeArbre(
      await lireObjetVerifie(depot, 'tree', arbreAid, illisible),
      fichier,
      '100644',
    );
    if (!blob) return null;
    const taille = Number((await lireObjet(depot, ['cat-file', '-s', blob])).trim());
    if (!Number.isInteger(taille) || taille > TAILLE_MAX_DECLARATION) return null;
    const octets = await lireObjetVerifie(depot, 'blob', blob, illisible, {
      taille: TAILLE_MAX_DECLARATION,
      raison: illisible,
    });
    return 'raison' in analyserDeclaration(octets.toString('utf8')) ? null : blob;
  } catch {
    return null;
  }
}

const ADRESSES_GITHUB = [
  /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i,
  /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i,
  /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i,
];

/**
 * Le dépôt GitHub `owner/repo` d'un worktree, lu sans `gh` dans `remote.origin.url` tel
 * qu'écrit, sans réécriture `insteadOf` (D77.6-e). `null` hors de github.com ou sans URL,
 * `'erreur'` si git n'a pas pu lire la config (D77.6-m). Ne lève jamais.
 */
export async function depotGitHubLocal(depot: string): Promise<string | null | 'erreur'> {
  try {
    // `--get` sort en 1 pour une clé absente comme pour une config illisible ; `--list`
    // sort en 128 sur une erreur de lecture (review Codex 2, D77.6-m).
    const liste = await gitBoucle(depot, ['config', '--local', '--null', '--list']);
    // La dernière valeur l'emporte, comme pour `--get` ; une clé sans valeur vaut ''.
    let adresse = '';
    for (const entree of liste.split('\0')) {
      const saut = entree.indexOf('\n');
      if ((saut === -1 ? entree : entree.slice(0, saut)) === 'remote.origin.url')
        adresse = saut === -1 ? '' : entree.slice(saut + 1);
    }
    for (const forme of ADRESSES_GITHUB) {
      const [, proprietaire, nom] = forme.exec(adresse) ?? [];
      if (proprietaire && nom) {
        const repo = `${proprietaire}/${nom}`;
        return depotValide(repo) ? repo : null;
      }
    }
    return null;
  } catch {
    return 'erreur';
  }
}
