import type { ConsignerGroupe } from '../daemon/boucle/groupes.js';
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { environnementGate } from '../daemon/boucle/git.js';
import {
  BubblewrapIndisponible,
  envelopperCommande,
  type IsolationCommande,
} from '../daemon/isolation/lanceur.js';
import { git, lireCommits, racineDepot } from './verifier.js';

const executer = promisify(execFile);
const delaiDixMinutes = 10 * 60 * 1000;

interface Suite {
  passed: number;
  failed: number;
  ids: string[];
}

interface Commande {
  argv: string[];
  exit: number | null;
  head: string;
  delai_depasse?: true;
}

export interface PreuveD5 {
  schema_version: 1;
  repo: string;
  head: string;
  base: string;
  outcome: 'pass' | 'fail' | 'cannot_evaluate';
  commands: Commande[];
  not_checked: string[];
  suites: { base: Suite; head: Suite };
  pass_to_fail: string[];
  fail_to_pass?: string[];
}

interface OptionsPreuve {
  depot: string;
  base: string;
  chemins: readonly string[];
  lancer: Record<string, string>;
}

async function nomDepot(depot: string, lireGit: typeof git): Promise<string> {
  const origine = (await lireGit(depot, ['remote', 'get-url', 'origin'])).trim();
  const chemin = origine.includes('://')
    ? new URL(origine).pathname
    : origine.replace(/^[^/]+:/, '');
  const segments = chemin
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/')
    .filter(Boolean);
  if (segments.length < 2) throw new Error('Le remote origin doit désigner un dépôt owner/name');
  return segments.slice(-2).join('/');
}

interface OptionsProcessusPreuve {
  isolation?: IsolationCommande;
  enGroupe?: boolean;
  consignerGroupe?: ConsignerGroupe;
}

function lancerEnGroupe(
  dossier: string,
  head: string,
  argv: string[],
  delai: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  consignerGroupe?: ConsignerGroupe,
  isolation?: IsolationCommande,
  sourcePreuve?: string,
): Promise<Commande> {
  const [programme, ...args] = argv;
  const lancement =
    isolation &&
    envelopperCommande(isolation, programme!, args, env ?? environnementGate(), sourcePreuve);
  return new Promise<Commande>((resoudre, rejeter) => {
    const enfant = spawn(lancement?.file ?? programme!, lancement?.args ?? args, {
      cwd: dossier,
      env: lancement?.env ?? env,
      detached: true,
      stdio: 'ignore',
    });
    let expire = false;
    let erreurSuivi: unknown;
    let oublier: (() => void) | undefined;
    function tuer() {
      if (!enfant.pid) return;
      try {
        process.kill(-enfant.pid, 'SIGKILL');
      } catch (erreur) {
        if ((erreur as NodeJS.ErrnoException).code !== 'ESRCH') rejeter(erreur);
      }
    }
    const minuteur = setTimeout(() => {
      expire = true;
      tuer();
    }, delai);
    function nettoyer() {
      clearTimeout(minuteur);
      signal?.removeEventListener('abort', tuer);
      try {
        oublier?.();
      } catch (erreur) {
        rejeter(erreur);
      }
    }
    signal?.addEventListener('abort', tuer, { once: true });
    if (signal?.aborted) tuer();
    enfant.once('error', (erreur) => {
      nettoyer();
      rejeter(isolation ? new BubblewrapIndisponible() : erreur);
    });
    enfant.once('exit', (code) => {
      tuer();
      nettoyer();
      if (erreurSuivi !== undefined) return rejeter(erreurSuivi);
      resoudre({
        argv,
        head,
        exit: expire || signal?.aborted ? null : code,
        ...(expire && { delai_depasse: true as const }),
      });
    });
    if (enfant.pid) {
      try {
        oublier = consignerGroupe?.(enfant.pid);
      } catch (erreur) {
        erreurSuivi = erreur;
        tuer();
      }
    }
  }).finally(lancement?.nettoyer);
}

async function lancerDansWorktree(
  depot: string,
  head: string,
  argv: string[],
  delai: number,
  env: NodeJS.ProcessEnv | undefined,
  signal: AbortSignal | undefined,
  lireGit: typeof git,
  options: OptionsProcessusPreuve,
): Promise<Commande> {
  signal?.throwIfAborted();
  const dossier = await mkdtemp(join(tmpdir(), 'aid-preuve-worktree-'));
  let ajoute = false;
  try {
    await lireGit(depot, ['worktree', 'add', '--detach', dossier, head]);
    ajoute = true;
    const modules = join(depot, 'node_modules');
    const dependances = await lstat(modules).catch((erreur: NodeJS.ErrnoException) => {
      if (erreur.code !== 'ENOENT') throw erreur;
    });
    if (dependances) await symlink(modules, join(dossier, 'node_modules'), 'dir');

    let isolation = options.isolation;
    if (isolation) {
      const gitDir = (
        await lireGit(dossier, ['rev-parse', '--path-format=absolute', '--git-dir'])
      ).trimEnd();
      isolation = { ...isolation, profil: { ...isolation.profil, worktree: dossier, gitDir } };
    }

    const [programme, ...args] = argv;
    try {
      if (options.enGroupe || isolation)
        return await lancerEnGroupe(
          dossier,
          head,
          argv,
          delai,
          env,
          signal,
          options.consignerGroupe,
          isolation,
          dependances ? options.isolation?.profil.worktree : undefined,
        );
      await executer(programme!, args, {
        cwd: dossier,
        timeout: delai,
        killSignal: 'SIGKILL',
        env,
        signal,
      });
      return { argv, exit: 0, head };
    } catch (erreur) {
      if (erreur instanceof BubblewrapIndisponible) throw erreur;
      const arret = erreur as { code?: number; killed?: boolean; signal?: string };
      if (arret.killed && arret.signal === 'SIGKILL') {
        return { argv, exit: null, head, delai_depasse: true };
      }
      if (typeof arret.code === 'number') return { argv, exit: arret.code, head };
      if (arret.signal) return { argv, exit: null, head };
      if (erreur instanceof Error) throw new Error(`Impossible de lancer ${programme}`);
      throw erreur;
    }
  } finally {
    try {
      if (ajoute) await lireGit(depot, ['worktree', 'remove', '--force', dossier]);
    } finally {
      try {
        await rm(dossier, { recursive: true, force: true });
      } finally {
        await lireGit(depot, ['worktree', 'prune']);
      }
    }
  }
}

function noter(suite: Suite, fichier: string, commande: Commande): void {
  suite.ids.push(fichier);
  if (commande.exit === 0) suite.passed++;
  else suite.failed++;
}

export async function produirePreuves(
  { depot, base, chemins, lancer }: OptionsPreuve,
  delai = delaiDixMinutes,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  lireGit = git,
  options: OptionsProcessusPreuve = {},
): Promise<{ point: string; preuve: PreuveD5; fautes: string[] }[]> {
  depot = await racineDepot(depot, lireGit);
  const head = (await lireGit(depot, ['rev-parse', 'HEAD'])).trim();
  const commits = await lireCommits(depot, base, head, lireGit);
  const prefixes = chemins.map((chemin) => chemin.replace(/\/+$/, '') + '/');
  const points = new Map<string, { base: string; fichiers: Map<string, string> }>();
  for (const { sha, points: marques, changements } of commits) {
    const fichiers = changements
      .filter(({ statut }) => statut !== 'D')
      .map(({ fichier, destination }) => destination ?? fichier)
      .filter((fichier) => prefixes.some((prefixe) => fichier.startsWith(prefixe)));
    for (const point of marques) {
      const detail = points.get(point) ?? { base: sha, fichiers: new Map<string, string>() };
      for (const fichier of fichiers) detail.fichiers.set(fichier, sha);
      points.set(point, detail);
    }
  }
  const repo = await nomDepot(depot, lireGit);
  const commandes = Object.entries(lancer).sort(([a], [b]) => b.length - a.length);
  const rapports = [];
  for (const [point, detail] of [...points].sort(([a], [b]) =>
    a.localeCompare(b, 'fr', { numeric: true }),
  )) {
    const preuve: PreuveD5 = {
      schema_version: 1,
      repo,
      head,
      base: detail.base,
      outcome: 'pass',
      commands: [],
      not_checked: [],
      suites: {
        base: { passed: 0, failed: 0, ids: [] },
        head: { passed: 0, failed: 0, ids: [] },
      },
      pass_to_fail: [],
      fail_to_pass: [],
    };
    const fautes: string[] = [];
    for (const [fichier, commit] of detail.fichiers) {
      const commande = commandes.find(([prefixe]) => fichier.startsWith(prefixe))?.[1];
      if (!commande) {
        preuve.not_checked.push(fichier);
        continue;
      }
      const argv = commande
        .trim()
        .split(/\s+/)
        .map((arg) => (arg === '{fichiers}' ? fichier : arg));
      const avant = await lancerDansWorktree(
        depot,
        commit,
        argv,
        delai,
        env,
        signal,
        lireGit,
        options,
      );
      const apres = await lancerDansWorktree(
        depot,
        head,
        argv,
        delai,
        env,
        signal,
        lireGit,
        options,
      );
      preuve.commands.push(avant, apres);
      noter(preuve.suites.base, fichier, avant);
      noter(preuve.suites.head, fichier, apres);
      if (avant.exit === null || apres.exit === null) {
        preuve.not_checked.push(fichier);
        continue;
      }
      if (avant.exit === 0 || apres.exit !== 0) fautes.push(fichier);
      if (avant.exit === 0 && apres.exit !== 0) preuve.pass_to_fail.push(fichier);
      if (avant.exit !== 0 && apres.exit === 0) preuve.fail_to_pass!.push(fichier);
    }
    if (fautes.length) preuve.outcome = 'fail';
    else if (!detail.fichiers.size || preuve.not_checked.length) preuve.outcome = 'cannot_evaluate';
    rapports.push({ point, preuve, fautes });
  }
  return rapports;
}

export async function prouverAcceptation(options: OptionsPreuve): Promise<PreuveD5[]> {
  return (await produirePreuves(options)).map(({ preuve }) => preuve);
}
