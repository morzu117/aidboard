import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  analyserDeclaration,
  CHEMIN_DECLARATION,
  TAILLE_MAX_DECLARATION,
  type Declaration,
} from './declaration.js';
import { envSshLecture } from './ssh-lecture.js';
import { SHA_RE } from './instance.js';

const executer = promisify(execFile);

const REF_MAIN = 'refs/aid-ci/main';

export interface ConfigLectureDeclaration {
  readonly depot: string;
  readonly idPrive?: string;
  readonly chemin: string;
  readonly travail: string;
}

export type ResultatLecture =
  | {
      readonly etat: 'valide';
      readonly main: string;
      readonly declaration: Declaration;
      readonly empreinte: string;
    }
  | { readonly etat: 'absente'; readonly main: string }
  | { readonly etat: 'invalide'; readonly main: string; readonly raison: string };

export async function git(
  bare: string,
  config: ConfigLectureDeclaration,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await executer('git', args, {
    cwd: bare,
    env: {
      ...envSshLecture(config.idPrive),
      PATH: config.chemin,
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    signal,
    timeout: 30_000,
  }).catch((erreur: unknown) => {
    if (config.idPrive) throw new Error('Lecture Git privée en échec');
    throw erreur;
  });
  return stdout;
}

/** Un `git` déjà lié à un dépôt : il rend la sortie standard et échoue sur un code non nul. */
export type GitLecture = (args: string[]) => Promise<string>;

/**
 * Lit `.aid/ci.json` à une révision donnée d'un dépôt git local, sans checkout.
 * L'empreinte rendue est l'oid du blob de la déclaration.
 */
export async function lireDeclarationAuCommit(
  git: GitLecture,
  revision: string,
): Promise<ResultatLecture> {
  const main = (await git(['rev-parse', '--verify', revision])).trim();
  if (!SHA_RE.test(main)) throw new Error('SHA de main invalide');

  const ligne = (await git(['ls-tree', revision, '--', CHEMIN_DECLARATION])).trim();
  if (!ligne) return { etat: 'absente', main };

  const correspondance = /^100644 blob ([0-9a-f]{40})\t/.exec(ligne);
  if (!correspondance) {
    return {
      etat: 'invalide',
      main,
      raison: 'Le fichier de déclaration n’est pas un fichier régulier.',
    };
  }
  const blob = correspondance[1]!;

  const taille = Number((await git(['cat-file', '-s', blob])).trim());
  if (!Number.isInteger(taille) || taille > TAILLE_MAX_DECLARATION) {
    return {
      etat: 'invalide',
      main,
      raison: 'Le fichier de déclaration dépasse la taille maximale autorisée.',
    };
  }

  const texte = await git(['cat-file', 'blob', blob]);
  const resultat = analyserDeclaration(texte);
  if ('raison' in resultat) return { etat: 'invalide', main, raison: resultat.raison };
  return { etat: 'valide', main, declaration: resultat.declaration, empreinte: blob };
}

export async function lireDeclaration(
  config: ConfigLectureDeclaration,
  signal?: AbortSignal,
): Promise<ResultatLecture> {
  const bare = await mkdtemp(join(resolve(config.travail), 'aid-ci-lecture-'));
  try {
    await git(bare, config, ['init', '--quiet', '--bare'], signal);
    await git(
      bare,
      config,
      ['fetch', '--depth=1', '--no-tags', '--', config.depot, `+refs/heads/main:${REF_MAIN}`],
      signal,
    );
    return await lireDeclarationAuCommit((args) => git(bare, config, args, signal), REF_MAIN);
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
}
