import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import type {
  GitBranch,
  GitCommitDetail,
  GitFileChange,
  GitLiveInfo,
  GitLogCommit,
  GitTransfert,
  LivraisonGit,
} from '../../shared/git.js';
import type { FileStatus } from '../../shared/files.js';
import { isValidNamespace } from '../memory/slug.js';
import type { StructuralService } from '../structural/service.js';
import { git } from './exec.js';

export interface RepoInfo {
  root: string;
  baseBranch: string | null;
  hasOrigin: boolean;
  /** branche courante (dépôt sans origin : la base par défaut) */
  currentBranch: string | null;
  isLinkedWorktree: boolean;
  hasStructuralIndex: boolean;
}

export class NotARepo extends Error {}

export async function inspectRepo(path: string, structural: StructuralService): Promise<RepoInfo> {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new NotARepo(`chemin introuvable : ${path}`);
  }
  const top = await git(real, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new NotARepo(`${real} n'est pas un dépôt git`);
  if (realpathSync(top.stdout) !== real) {
    throw new NotARepo(`${real} n'est pas la racine du dépôt (${top.stdout})`);
  }
  const dir = await git(real, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const common = await git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const origin = await git(real, ['remote', 'get-url', 'origin']);
  const head = await git(real, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const current = await git(real, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return {
    root: real,
    baseBranch: head.ok ? head.stdout.replace(/^origin\//, '') : null,
    hasOrigin: origin.ok,
    currentBranch: current.ok ? current.stdout : null,
    isLinkedWorktree: dir.stdout !== common.stdout,
    hasStructuralIndex: structural.detect(real),
  };
}

export async function localBranchExists(root: string, branch: string): Promise<boolean> {
  return (await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
}

// `project.namespace` d'un agent.yml à la racine (DM2) ; absent ou invalide → undefined.
export function readProjectNamespace(root: string): string | undefined {
  const file = join(root, 'agent.yml');
  if (!existsSync(file)) return undefined;
  try {
    const doc = parse(readFileSync(file, 'utf8')) as { project?: { namespace?: unknown } } | null;
    const ns = doc?.project?.namespace;
    return typeof ns === 'string' && isValidNamespace(ns) ? ns : undefined;
  } catch {
    return undefined;
  }
}

export async function remoteBranchExists(root: string, branch: string): Promise<boolean> {
  return (await git(root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok;
}

// null en détached HEAD : pas une branche, rien à rapprocher de topic.branch.
export async function currentBranch(root: string): Promise<string | null> {
  // sans --short : git abrège en heads/<nom> une branche homonyme d'un tag, la lecture sur le disque donne <nom>
  const r = await git(root, ['symbolic-ref', '--quiet', 'HEAD']);
  // une HEAD hors refs/heads (refs/remotes/…) n'est pas une branche
  return r.ok && r.stdout.startsWith('refs/heads/') ? r.stdout.slice('refs/heads/'.length) : null;
}

// Ce que le disque peut rendre sans git : ASCII sans `..`, sans tiret en tête. Le reste (accents compris) passe par git.
const NOM_SUR = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/#+@-]+$/;

// HEAD lu sur le disque, sans lancer git : GET /api/state relit la branche de chaque sujet à chaque appel, et chaque
// page ouverte relit l'état à chaque événement. `null` = HEAD détachée ; `undefined` = forme inhabituelle (reftable,
// ref hors refs/heads, .git illisible) : l'appelant repasse par git.
export function headBranchOnDisk(worktree: string): string | null | undefined {
  try {
    let gitDir = join(worktree, '.git');
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, 'utf8'));
      if (!m) return undefined;
      gitDir = resolve(worktree, m[1]!.trim());
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return null;
    const ref = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
    // un nom que git refuserait (`..`, espace : HEAD abîmée ou réécrite) n'est jamais cru sur parole, git tranche
    return ref && ref !== '.invalid' && NOM_SUR.test(ref) ? ref : undefined;
  } catch {
    return undefined;
  }
}

export async function currentBranchFast(root: string): Promise<string | null> {
  const disk = headBranchOnDisk(root);
  const branch = disk === undefined ? await currentBranch(root) : disk;
  // un nom en tiret passe git mais irait jusqu'aux scripts (AID_BRANCH) comme une option : jamais rendu
  return branch?.startsWith('-') ? null : branch;
}

// D16 : avance/retard et rebase en cours ne sont jamais stockés — relus en direct à chaque
// GET /api/state, comme currentBranch l'est déjà pour topic.branch.
export async function gitLiveInfo(
  worktree: string,
  base: string,
  topicBranch?: string,
): Promise<GitLiveInfo> {
  const gitDir = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const rebaseInProgress =
    gitDir.ok &&
    (existsSync(join(gitDir.stdout, 'rebase-merge')) ||
      existsSync(join(gitDir.stdout, 'rebase-apply')));

  // HEAD plutôt que la branche : en rebase, HEAD est détaché, la branche ne résout plus rien.
  const counts = await git(worktree, [
    'rev-list',
    '--left-right',
    '--count',
    `origin/${base}...HEAD`,
  ]);
  // 11.10 (D28) : même appel que ci-dessus réutilisé pour le bandeau de dérive (3.6) — null en
  // HEAD détachée, jamais un second appel git juste pour l'exposer.
  const headBranch = await currentBranch(worktree);
  const onTopicBranch = topicBranch === undefined ? true : headBranch === topicBranch;
  if (!counts.ok) return { aheadBehind: null, rebaseInProgress, onTopicBranch, headBranch };
  const [behind, ahead] = counts.stdout.split(/\s+/).map(Number);
  return {
    aheadBehind: { ahead: ahead ?? 0, behind: behind ?? 0 },
    rebaseInProgress,
    onTopicBranch,
    headBranch,
  };
}

// chemin de worktree -> branche locale qui y est extraite (vide si détachée).
function parseWorktreeBranches(porcelain: string): Map<string, string> {
  const byBranch = new Map<string, string>();
  let path = '';
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/'))
      byBranch.set(line.slice('branch refs/heads/'.length), path);
  }
  return byBranch;
}

// 11.5 : pour le refus net si la branche visée est déjà extraite ailleurs — avant de lancer
// topic-switch.sh, pas après (die_human ne se traduit pas en 409 HTTP, l'action est async).
export async function branchWorktree(repoRoot: string, branch: string): Promise<string | null> {
  const r = await git(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!r.ok) return null;
  return parseWorktreeBranches(r.stdout).get(branch) ?? null;
}

// branches-libres : variante de hasUncommittedChanges qui ignore les non-suivis — un fichier
// non suivi ne bloque jamais un changement de branche, seul son propre `git switch` en décide
// s'il y a conflit avec un fichier de la branche cible.
export async function hasUncommittedTrackedChanges(worktree: string): Promise<boolean> {
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=no']);
  return status.ok && status.stdout.length > 0;
}

// 15 (b) / review (3, 6) : X a des modifications non commitées ou une opération en cours —
// même liste de marqueurs que topic-switch.sh, doublée ici pour un refus 409 synchrone.
// branches-libres : seules les modifications suivies comptent ici, cette fonction ne sert qu'au
// refus de changement de branche — pas la pastille WIP (11.3) qui appelle hasUncommittedChanges
// directement et doit continuer à compter les non-suivis.
export async function hasUncommittedOrOperationInProgress(worktree: string): Promise<boolean> {
  if (await hasUncommittedTrackedChanges(worktree)) return true;
  const dir = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']);
  if (!dir.ok) return false;
  return [
    'rebase-merge',
    'rebase-apply',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'sequencer',
    'BISECT_LOG',
  ].some((marker) => existsSync(join(dir.stdout, marker)));
}

export interface LiberationTarget {
  // null = détacher. Absent de toute pertinence si `racine` est faux (jamais utilisé alors).
  vers: string | null;
  // X (`worktreeAilleurs`) est la racine du dépôt, comparaison realpath.
  racine: boolean;
}

// 15 (d) / review (5) : cible de la libération d'un worktree qui détient encore la branche
// visée — la racine du dépôt bascule sur la base si elle n'est extraite nulle part ailleurs,
// sinon reste détachée (null). Même fonction côté route d'action et côté /git/branches, pour
// que la commande affichée à l'écran soit toujours celle que le script va réellement jouer.
// C4 : `worktreeAilleurs` peut être un worktree listé par git mais supprimé du disque
// (prunable) — realpathSync y lèverait, existsSync l'écarte en amont plutôt que de planter.
export async function liberationTarget(
  repoRoot: string,
  baseBranch: string,
  worktreeAilleurs: string,
): Promise<LiberationTarget> {
  if (!existsSync(worktreeAilleurs) || realpathSync(worktreeAilleurs) !== realpathSync(repoRoot)) {
    return { vers: null, racine: false };
  }
  const baseElsewhere = await branchWorktree(repoRoot, baseBranch);
  return { vers: baseElsewhere ? null : baseBranch, racine: true };
}

const BRANCH_FORMAT = '%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)';

// 11.5 (D25/D26) : branches locales seulement — un `git switch` ne s'applique qu'à elles ;
// une branche distante non extraite localement n'est pas une cible de ce sélecteur.
export async function gitBranches(
  worktree: string,
  base: string,
): Promise<Array<Omit<GitBranch, 'isCurrent' | 'topicId'>>> {
  const [refs, worktrees] = await Promise.all([
    git(worktree, ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads']),
    git(worktree, ['worktree', 'list', '--porcelain']),
  ]);
  if (!refs.ok) return [];
  const worktreeByBranch = parseWorktreeBranches(worktrees.ok ? worktrees.stdout : '');
  const lines = refs.stdout.split('\n').filter(Boolean);
  return Promise.all(
    lines.map(async (line) => {
      const [name, hash, date] = line.split('\t');
      const counts = await git(worktree, [
        'rev-list',
        '--left-right',
        '--count',
        `origin/${base}...${name}`,
      ]);
      let ahead = 0;
      let behind = 0;
      if (counts.ok) {
        const [b, a] = counts.stdout.split(/\s+/).map(Number);
        behind = b ?? 0;
        ahead = a ?? 0;
      }
      return {
        name: name ?? '',
        hash: hash ?? '',
        date: date ?? '',
        ahead,
        behind,
        worktree: worktreeByBranch.get(name ?? '') ?? null,
      };
    }),
  );
}

const LOG_FORMAT = '%H%x01%P%x01%an%x01%aI%x01%s%x01%D%x00';

function parseLog(raw: string, inHead: Set<string>): GitLogCommit[] {
  return raw
    .split('\x00')
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean)
    .map((record) => {
      const [hash, parents, author, date, message, refs] = record.split('\x01');
      return {
        hash: hash ?? '',
        parents: (parents ?? '').split(' ').filter(Boolean),
        author: author ?? '',
        date: date ?? '',
        message: message ?? '',
        refs: (refs ?? '').split(', ').filter(Boolean),
        inHead: inHead.has(hash ?? ''),
      };
    });
}

// 11.2 (D24) : commits bruts seulement — hash, parents, auteur, date, résumé, refs, et si le
// commit est atteignable depuis HEAD. Aucune géométrie de voie n'est calculée ici : le graphe
// se reconstruit côté client à partir de ces champs (design/aid-export-git-flow/README.md).
// Deux passes : les commits propres au sujet (origin/<base>..HEAD, jamais tronqués — c'est
// l'historique que le sujet doit voir en entier) puis une fenêtre bornée sur l'ensemble des
// branches locales et distantes visibles, pour les refs décorées sur l'historique partagé.
export async function gitLog(
  worktree: string,
  base: string,
  maxCount = 200,
): Promise<GitLogCommit[]> {
  const [own, shared, reachable] = await Promise.all([
    git(worktree, ['log', '--topo-order', `--format=${LOG_FORMAT}`, `origin/${base}..HEAD`]),
    git(worktree, [
      'log',
      '--topo-order',
      `--max-count=${maxCount}`,
      `--format=${LOG_FORMAT}`,
      '--branches',
      '--remotes',
    ]),
    git(worktree, ['rev-list', 'HEAD']),
  ]);
  const inHead = new Set(reachable.ok ? reachable.stdout.split('\n').filter(Boolean) : []);
  const commits = new Map<string, GitLogCommit>();
  for (const commit of [
    ...parseLog(own.ok ? own.stdout : '', inHead),
    ...parseLog(shared.ok ? shared.stdout : '', inHead),
  ]) {
    if (!commits.has(commit.hash)) commits.set(commit.hash, commit);
  }
  return [...commits.values()];
}

// 11.3 : signale le commit WIP (pointillé) dans le graphe — suivi ou non, peu importe lequel.
export async function hasUncommittedChanges(worktree: string): Promise<boolean> {
  const status = await git(worktree, ['status', '--porcelain']);
  return status.ok && status.stdout.length > 0;
}

function gitSansRemplacement(worktree: string, args: string[]) {
  return git(worktree, ['-c', 'core.useReplaceRefs=false', ...args]);
}

const DETAIL_FORMAT = '%H%x01%P%x01%an%x01%aI%x01%s%x01%b%x01%D%x00';

// 11.3 : panneau de détail d'un commit — corps, parents, refs, et fichiers touchés avec leurs
// compteurs. Les renommages ne sont pas détectés (`-M` omis) : un renommage apparaît comme une
// suppression et une addition, plus simple à apparier entre numstat et name-status.
export async function gitCommitDetail(
  worktree: string,
  hash: string,
): Promise<GitCommitDetail | null> {
  const [show, numstat, nameStatus, ancestor] = await Promise.all([
    gitSansRemplacement(worktree, ['show', '--no-patch', `--format=${DETAIL_FORMAT}`, hash]),
    gitSansRemplacement(worktree, ['diff-tree', '--no-commit-id', '-r', '--numstat', hash]),
    gitSansRemplacement(worktree, ['diff-tree', '--no-commit-id', '-r', '--name-status', hash]),
    gitSansRemplacement(worktree, ['merge-base', '--is-ancestor', hash, 'HEAD']),
  ]);
  if (!show.ok) return null;
  const header = show.stdout.split('\x00')[0] ?? '';
  const [h, parents, author, date, message, body, refs] = header.split('\x01');

  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (const line of numstat.ok ? numstat.stdout.split('\n').filter(Boolean) : []) {
    const [a, d, ...rest] = line.split('\t');
    counts.set(rest.join('\t'), {
      additions: a === '-' ? null : Number(a),
      deletions: d === '-' ? null : Number(d),
    });
  }
  const statusByPath = new Map<string, GitFileChange['status']>();
  for (const line of nameStatus.ok ? nameStatus.stdout.split('\n').filter(Boolean) : []) {
    const [code, ...rest] = line.split('\t');
    const letter = code?.[0] as GitFileChange['status'] | undefined;
    statusByPath.set(
      rest.join('\t'),
      letter && ['A', 'M', 'D', 'R'].includes(letter) ? letter : '?',
    );
  }
  const files: GitFileChange[] = [...counts.entries()].map(([path, c]) => ({
    path,
    status: statusByPath.get(path) ?? '?',
    additions: c.additions,
    deletions: c.deletions,
  }));

  return {
    hash: h || hash,
    parents: (parents ?? '').split(' ').filter(Boolean),
    author: author ?? '',
    date: date ?? '',
    message: message ?? '',
    body: (body ?? '').trim(),
    refs: (refs ?? '').split(', ').filter(Boolean),
    inHead: ancestor.ok,
    files,
  };
}

// Chantier 27 (D125) : le changement que la livraison porte, `origin/<base>...HEAD`, et la place du
// commit d'une revue par rapport à HEAD. L'empreinte se calcule sur `diff --raw` (les blobs avant et
// après de chaque fichier) : elle identifie le changement sans lire un diff de plusieurs mégaoctets.
export async function gitLivraison(
  worktree: string,
  base: string,
  revue?: string,
): Promise<LivraisonGit> {
  const [head, mb] = await Promise.all([
    gitSansRemplacement(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitSansRemplacement(worktree, ['merge-base', `origin/${base}`, 'HEAD']),
  ]);
  const out: LivraisonGit = {
    head: head.ok && head.stdout ? head.stdout : null,
    base,
    mergeBase: mb.ok && mb.stdout ? mb.stdout : null,
    files: [],
    additions: 0,
    deletions: 0,
    empreinte: null,
  };
  if (out.head && out.mergeBase) {
    const [numstat, nameStatus, raw] = await Promise.all([
      gitSansRemplacement(worktree, [
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'diff.external=',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--numstat',
        '-z',
        '--no-renames',
        out.mergeBase,
        out.head,
      ]),
      gitSansRemplacement(worktree, [
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'diff.external=',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-status',
        '-z',
        '--no-renames',
        out.mergeBase,
        out.head,
      ]),
      gitSansRemplacement(worktree, [
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'diff.external=',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--raw',
        '--no-renames',
        '--no-abbrev',
        out.mergeBase,
        out.head,
      ]),
    ]);
    const statusByPath = new Map<string, GitFileChange['status']>();
    // -z conserve les chemins exacts, même avec accents, tabulations ou retours à la ligne.
    const statuts = nameStatus.ok ? nameStatus.stdout.split('\0') : [];
    for (let i = 0; i + 1 < statuts.length; i += 2) {
      const lettre = statuts[i]?.[0] as GitFileChange['status'];
      statusByPath.set(statuts[i + 1]!, ['A', 'M', 'D'].includes(lettre) ? lettre : '?');
    }
    for (const entree of numstat.ok ? numstat.stdout.split('\0').filter(Boolean) : []) {
      const [a, d, ...rest] = entree.split('\t');
      const path = rest.join('\t');
      const additions = a === '-' ? null : Number(a);
      const deletions = d === '-' ? null : Number(d);
      out.files.push({ path, status: statusByPath.get(path) ?? '?', additions, deletions });
      out.additions += additions ?? 0;
      out.deletions += deletions ?? 0;
    }
    if (raw.ok) out.empreinte = createHash('sha1').update(raw.stdout).digest('hex').slice(0, 8);
  }
  if (revue !== undefined) {
    const r = await gitSansRemplacement(worktree, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${revue}^{commit}`,
    ]);
    const commit = r.ok && r.stdout ? r.stdout : null;
    let ancetre = false;
    let retard = 0;
    if (commit && out.head) {
      ancetre = (
        await gitSansRemplacement(worktree, ['merge-base', '--is-ancestor', commit, out.head])
      ).ok;
      if (ancetre) {
        const n = await gitSansRemplacement(worktree, [
          'rev-list',
          '--count',
          `${commit}..${out.head}`,
        ]);
        retard = n.ok ? Number(n.stdout) : 0;
      }
    }
    out.revue = { commit, connu: commit !== null, ancetre, retard };
  }
  return out;
}

// Chantier 28 (D148) : ce qu'un agent repreneur doit savoir de la branche. Lecture seule, sans fetch.
export async function gitTransfert(
  worktree: string,
  branche: string,
  base: string,
): Promise<GitTransfert> {
  const existe = async (ref: string) =>
    (await git(worktree, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok;
  const depuisBase = (await existe(`origin/${base}`)) ? `origin/${base}` : base;
  const depuis = (await existe(`origin/${branche}`)) ? `origin/${branche}` : depuisBase;
  const [log, n, dirty] = await Promise.all([
    git(worktree, ['log', '--format=%s', '-n', '20', `${depuisBase}..HEAD`]),
    git(worktree, ['rev-list', '--count', `${depuis}..HEAD`]),
    hasUncommittedChanges(worktree),
  ]);
  return {
    branche,
    base,
    commits: log.ok ? log.stdout.split('\n').filter(Boolean) : [],
    nonPousses: n.ok ? Number(n.stdout) : 0,
    dirty,
  };
}

// 11.11 (D32) : contenu d'un fichier à une révision donnée, pour diff.ouvrir-fichier — null
// si le fichier n'existe pas à cette révision (ajouté ou supprimé par le commit diffé).
// git() (exec.ts) rogne la fin de la sortie : un contenu terminé par \n revient sans lui,
// cosmétique pour un diff ouvert dans l'éditeur, pas pour une lecture fidèle octet à octet.
export async function fileAtRevision(
  worktree: string,
  rev: string,
  path: string,
): Promise<string | null> {
  const r = await git(worktree, ['show', '--end-of-options', `${rev}:${path}`, '--']);
  return r.ok ? r.stdout : null;
}

// 11.7 (D29) : un statut par chemin (relatif au worktree), fusionné à l'arbre de fichiers.
// `--untracked-files=all` liste chaque fichier non suivi individuellement, pas son dossier.
export async function gitFileStatuses(worktree: string): Promise<Map<string, FileStatus>> {
  const status = await git(worktree, ['status', '--porcelain=v1', '--untracked-files=all']);
  const byPath = new Map<string, FileStatus>();
  if (!status.ok) return byPath;
  for (const line of status.stdout.split('\n').filter(Boolean)) {
    const xy = line.slice(0, 2);
    const rest = line.slice(3);
    // un renommage s'écrit "ancien -> nouveau" : seul le nouveau chemin nous intéresse ici.
    const path = rest.includes(' -> ') ? rest.split(' -> ')[1]! : rest;
    const letter =
      xy === '??'
        ? 'U'
        : ((['A', 'M', 'D', 'R'].find((c) => xy.includes(c)) as FileStatus | undefined) ?? 'M');
    byPath.set(path, letter);
  }
  return byPath;
}

// F.2 (chantier 17) : même format et même lecture pour le journal d'un dépôt de serveur distant.
export { LOG_FORMAT, parseLog };
