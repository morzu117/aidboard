import { lireDeclarationAuCommit } from '../../../ci/lecture-declaration.js';
import {
  JUGE_PAR,
  validerVerdictDepot,
  type ConclusionVerdict,
  type JobVerdict,
} from '../../../ci/verdict-depot-schema.js';
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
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
  const lu = await etape(raison, () => gitBoucle(depot, ['cat-file', '-t', oid]));
  exiger(lu.trim() === type, raison);
}

/** 77.6.3a (D77.6-q) : toute vérification de signature en échec, sans détail. */
export const RAISON_SIGNATURE = 'Signature du verdict invalide.';
export const RAISON_SIGNATAIRES = 'Signataires du verdict illisibles.';

// Le PATH maîtrisé de `verify-commit` : ssh-keygen y est pris, jamais dans le PATH du processus.
const PATH_SIGNATURE = '/usr/bin:/bin';
// Présent sous macOS comme sous Linux, contrairement à /bin/false.
const REFUS = '/usr/bin/false';

/** Le git du daemon, résolu une fois dans son PATH, comme ses autres appels git. */
function gitDuDaemon() {
  for (const dossier of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dossier)) continue;
    try {
      accessSync(join(dossier, 'git'), constants.X_OK);
      return join(dossier, 'git');
    } catch {
      // Dossier suivant.
    }
  }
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
  const git = gitDuDaemon();
  exiger(sshKeygen && git && shaValide(commit), RAISON_SIGNATURE);
  const sortie = await etape(
    RAISON_SIGNATURE,
    () =>
      new Promise<string>((resoudre, rejeter) => {
        const enfant = execFile(
          git,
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
          (erreur, stdout, stderr) => (erreur ? rejeter(erreur) : resoudre(`${stdout}\n${stderr}`)),
        );
        enfant.stdin?.end();
      }),
  );
  const empreinte =
    /^Good "git" signature for .+ with ED25519 key (SHA256:[A-Za-z0-9+/]{43})$/m.exec(sortie)?.[1];
  exiger(empreinte === attendue, RAISON_SIGNATURE);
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
    await etape('Récupération du commit de verdict impossible.', () =>
      gitLivraison(depot, [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        // Ni mapping de remote.origin.fetch, ni nettoyage : aucune ref locale touchée.
        '--refmap=',
        '--no-prune',
        'origin',
        commit,
      ]),
    );

    await exigerType(depot, commit, 'commit', 'Commit de verdict illisible.');
    await verifierSignature(depot, commit, signataires);
    const objet = await etape('Commit de verdict illisible.', () =>
      gitBoucle(depot, ['cat-file', 'commit', commit]),
    );
    const entetes = objet.split('\n\n', 1)[0]!.split('\n');
    exiger(!entetes.some((ligne) => ligne.startsWith('parent ')), 'Commit de verdict avec parent.');
    const arbre = /^tree ([0-9a-f]{40})$/.exec(entetes[0] ?? '')?.[1];
    exiger(arbre, 'Commit de verdict illisible.');
    await exigerType(depot, arbre, 'tree', 'Arbre du verdict illisible.');

    const entrees = await etape('Arbre du verdict illisible.', () =>
      gitBoucle(depot, ['ls-tree', arbre]),
    );
    const blob = ARBRE_VERDICT.exec(entrees)?.[1];
    exiger(blob, 'Arbre du verdict non conforme.');
    await exigerType(depot, blob, 'blob', 'Verdict illisible.');

    const taille = Number(
      (
        await etape('Taille du verdict illisible.', () =>
          gitBoucle(depot, ['cat-file', '-s', blob]),
        )
      ).trim(),
    );
    exiger(
      Number.isSafeInteger(taille) && taille >= 0 && taille <= TAILLE_MAX_VERDICT,
      'Verdict trop volumineux.',
    );
    const texte = await etape('Verdict illisible.', () =>
      gitBoucle(depot, ['cat-file', 'blob', blob]),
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
