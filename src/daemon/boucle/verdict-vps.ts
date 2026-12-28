import { lireDeclarationAuCommit } from '../../../ci/lecture-declaration.js';
import {
  JUGE_PAR,
  validerVerdictDepot,
  type ConclusionVerdict,
  type JobVerdict,
} from '../../../ci/verdict-depot-schema.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { empreinteSignataires } from '../signataires.js';
import { gitBoucle, gitLivraison, protectionsGit } from './git.js';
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

const ARBRE_VERDICT = /^100644 blob ([0-9a-f]{40})\tverdict\.json\n$/;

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

// Le PATH maîtrisé de `verify-commit` : ssh-keygen y est pris, jamais dans le PATH du processus.
const PATH_SIGNATURE = '/usr/bin:/bin';
// Présent sous macOS comme sous Linux, contrairement à /bin/false.
const REFUS = '/usr/bin/false';
// D77.6-x : la vérification et les lectures d'objets du verdict prennent ce git, jamais celui
// du PATH du processus. Présent sous macOS comme sous Linux.
const GIT_FIXE = '/usr/bin/git';

const lireObjet = (depot: string, args: string[]) =>
  gitBoucle(depot, args, undefined, undefined, GIT_FIXE);

/**
 * D77.6-af : l'empreinte de l'unique ligne de succès SSH de `verify-commit`, sur stdout et
 * stderr réunis ; `null` sans ligne `Good`, avec plus d'une, ou si elle n'est pas reconnue.
 */
export function empreinteSignatureSsh(stdout: string, stderr: string): string | null {
  const succes = `${stdout}\n${stderr}`.split('\n').filter((ligne) => /\bGood\b/.test(ligne));
  if (succes.length !== 1) return null;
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
async function verifierSignature(depot: string, commit: string, signataires: unknown) {
  const attendue = await etape(RAISON_SIGNATAIRES, async () =>
    typeof signataires === 'string' && isAbsolute(signataires)
      ? empreinteSignataires(await readFile(signataires, 'utf8'))
      : null,
  );
  exiger(attendue, RAISON_SIGNATAIRES);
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
  return (await gitBoucle(depot, ['rev-parse', '--show-object-format'])).trim() === 'sha1';
}

/**
 * Lit le verdict publié par le VPS dans `refs/aid-ci/<tête>` d'`origin` (D77.6-b).
 * Le commit est récupéré par son SHA : aucune ref locale créée, `FETCH_HEAD` intact.
 * 77.6.3a : sa signature est vérifiée avant toute lecture de son arbre (D77.6-q).
 * Ne lève jamais : toute erreur rend `illisible` (§9 b).
 */
export async function lireVerdictVps(
  depot: string,
  tete: string,
  { id, signataires }: { id: string; signataires: string },
): Promise<LectureVerdictVps> {
  try {
    exiger(shaValide(tete), 'Tête illisible.');
    exiger(
      await etape('Format d’objet du dépôt illisible.', () => formatSha1(depot)),
      'Format d’objet du dépôt autre que sha1.',
    );
    const commit = await etape('Référence de verdict distante illisible.', () =>
      lireRefDistante(depot, `refs/aid-ci/${tete}`),
    );
    if (!commit) return { etat: 'absent' };
    exiger(existsSync(GIT_FIXE), RAISON_GIT);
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
    await verifierSignature(depot, commit, signataires);
    const objet = await etape('Commit de verdict illisible.', () =>
      lireObjet(depot, ['cat-file', 'commit', commit]),
    );
    const entetes = objet.split('\n\n', 1)[0]!.split('\n');
    exiger(!entetes.some((ligne) => ligne.startsWith('parent ')), 'Commit de verdict avec parent.');
    const arbre = /^tree ([0-9a-f]{40})$/.exec(entetes[0] ?? '')?.[1];
    exiger(arbre, 'Commit de verdict illisible.');
    await exigerType(depot, arbre, 'tree', 'Arbre du verdict illisible.');

    const entrees = await etape('Arbre du verdict illisible.', () =>
      lireObjet(depot, ['ls-tree', arbre]),
    );
    const blob = ARBRE_VERDICT.exec(entrees)?.[1];
    exiger(blob, 'Arbre du verdict non conforme.');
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
    const texte = await etape('Verdict illisible.', () =>
      lireObjet(depot, ['cat-file', 'blob', blob]),
    );

    let entree: unknown;
    try {
      entree = JSON.parse(texte);
    } catch {
      throw new VerdictIllisible('Verdict qui n’est pas du JSON.');
    }
    const verdict = validerVerdictDepot(entree);
    exiger(verdict, 'Verdict refusé par le schéma aid-ci-verdict/1.');
    exiger(verdict.tete === tete, 'Verdict publié pour une autre tête.');
    exiger(verdict.depot === id, 'Verdict d’un autre dépôt.');
    exiger(verdict.juge_par === JUGE_PAR, 'Verdict jugé par un autre que la CI locale.');
    // La ref distante est relue : déplacée ou disparue depuis ls-remote, le verdict est illisible.
    const relue = await etape('Référence de verdict distante illisible.', () =>
      lireRefDistante(depot, `refs/aid-ci/${tete}`),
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

/**
 * D77.6-v, D77.6-w : le contrôle chronologique d'un verdict, partagé par les conditions et
 * l'exécution du merge. Un verdict vérifié plus ancien que le dernier lu pour `cle`
 * (`<id>/<tête>`) devient illisible ; sinon, même rouge, il devient la mémoire, que l'appelant
 * persiste avant de décider.
 */
export function controlerRejeu(
  lecture: LectureVerdictVps,
  cle: string,
  verdictsLus: Record<string, string> | undefined,
): { lecture: LectureVerdictVps; verdictsLus: Record<string, string> | undefined } {
  if (lecture.etat !== 'lu') return { lecture, verdictsLus };
  const dernier = verdictsLus?.[cle];
  if (dernier !== undefined && Date.parse(lecture.verdict.juge_le) < Date.parse(dernier))
    return { lecture: { etat: 'illisible', raison: RAISON_REJEU }, verdictsLus };
  return { lecture, verdictsLus: { ...verdictsLus, [cle]: lecture.verdict.juge_le } };
}

/**
 * L'oid du blob `.aid/ci.json` au commit de main déjà lu par la boucle (D77.6-c), ou `null`
 * si la déclaration est absente, invalide ou illisible. Ne lève jamais.
 */
export async function empreinteDeclarationMain(
  depot: string,
  shaMain: string,
): Promise<string | null> {
  try {
    if (!shaValide(shaMain) || !(await formatSha1(depot))) return null;
    const lecture = await lireDeclarationAuCommit((args) => gitBoucle(depot, args), shaMain);
    return lecture.etat === 'valide' ? lecture.empreinte : null;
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
