import { createHash } from 'node:crypto';
import { jsonCanonique, type ParametresActions } from '../../shared/pda.js';
import type { Db } from '../db.js';
import type { EntreeAction } from '../confirmations/porte.js';
import { lire } from './depot.js';
import type { EtatBoucle, PreuveMerge, TraceLivraison } from './etat.js';
import { lireReglagesBoucle } from './reglages.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AidHttpError } from '../errors.js';
import { gitLivraison } from './git.js';
import {
  evaluerSources,
  gardeAidEnVigueur,
  REGLES_TRANSITION,
  type ConditionMerge,
  type ProtectionRuleset,
  type SourcesMerge,
} from './conditions-merge.js';
import {
  controlerRejeu,
  empreinteDeclarationMain,
  lireVerdictVps,
  maximumVerdictLu,
  memoriserVerdictLu,
} from './verdict-vps.js';

const executer = promisify(execFile);

export const shaValide = (sha: unknown): sha is string =>
  typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);

export const depotValide = (depot: unknown): depot is string =>
  typeof depot === 'string' && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(depot);

/** 77.6.3a (D77.6-am) : l'erreur d'une commande gh, dont le message est le stderr de gh. */
export class ErreurGh extends AidHttpError {}

/**
 * D77.6-am : en mode vps, la raison persistée ou journalisée d'une erreur. Les textes fixes
 * d'AID passent ; une sortie de gh ou de git, ou toute autre erreur, devient un texte fixe.
 */
export function raisonFixe(erreur: unknown): string {
  if (erreur instanceof ErreurGh) return 'Commande GitHub en échec.';
  if (erreur instanceof AidHttpError) return erreur.message;
  return erreur instanceof Error &&
    Object.getPrototypeOf(erreur) === Error.prototype &&
    !['code', 'cmd', 'stderr'].some((cle) => cle in erreur)
    ? erreur.message
    : 'Commande externe en échec.';
}

export async function gh(depot: string, ...args: string[]) {
  try {
    return (
      await executer(process.env.AID_GH_BIN || 'gh', args, {
        cwd: depot,
        timeout: 120_000,
        maxBuffer: args.includes('--slurp') ? 32 * 1024 * 1024 : undefined,
      })
    ).stdout.trim();
  } catch (erreur) {
    const detail = (erreur as { stderr?: string }).stderr?.trim();
    throw new ErreurGh(409, detail || 'Lecture ou commande GitHub impossible');
  }
}

/**
 * D77.6-bj : l'analyse de la sortie de `gh api …/compare/<main>...<tête>` (après `--jq`) : vrai
 * si et seulement si c'est un objet JSON avec `behind_by === 0` (le nombre) et
 * `merge_base_commit.sha === main` (même casse). Faux pour tout le reste. Ne lève jamais.
 */
export function analyserCompare(sortie: string, main: string): boolean {
  let reponse: unknown;
  try {
    reponse = JSON.parse(sortie);
  } catch {
    return false;
  }
  if (typeof reponse !== 'object' || reponse === null || Array.isArray(reponse)) return false;
  const { behind_by, merge_base_commit } = reponse as Record<string, unknown>;
  return (
    behind_by === 0 &&
    typeof merge_base_commit === 'object' &&
    merge_base_commit !== null &&
    (merge_base_commit as Record<string, unknown>).sha === main
  );
}

/**
 * 77.6.3a (D77.6-az) : en mode vps, GitHub confirme que `tete` contient `main` :
 * `compare/<main>...<tête>` rend `behind_by === 0` et `merge_base_commit.sha === main`. Toute
 * réponse absente, illisible ou en erreur rend `false`. Ne lève jamais.
 */
export async function ascendanceConfirmee(
  depot: string,
  repo: string | undefined,
  main: string,
  tete: string,
): Promise<boolean> {
  if (!depotValide(repo) || !shaValide(main) || !shaValide(tete)) return false;
  try {
    return analyserCompare(
      await gh(
        depot,
        'api',
        `repos/${repo}/compare/${main}...${tete}?per_page=1`,
        // Seuls ces deux champs servent : la liste des fichiers peut dépasser le tampon de sortie.
        '--jq',
        '{behind_by: .behind_by, merge_base_commit: {sha: .merge_base_commit.sha}}',
      ),
      main,
    );
  } catch {
    return false;
  }
}

export interface PrMerge {
  number: number;
  headRefOid: string;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  headRepository?: { nameWithOwner?: string; name?: string };
  headRepositoryOwner?: { login?: string };
  mergeable: string;
  statusCheckRollup: Array<{ status?: string; conclusion?: string; state?: string }>;
  state: string;
  mergeCommit?: { oid?: string };
}

/** 77.6.3a (D77.6-ae) : en mode vps, sans `statusCheckRollup` ; en gh, les champs d'aujourd'hui. */
export async function lirePrMerge(depot: string, pr: number, vps = false) {
  const champs = [
    'number',
    'headRefOid',
    'baseRefName',
    'headRefName',
    'headRepositoryOwner',
    'isDraft',
    'isCrossRepository',
    'headRepository',
    'mergeable',
    'statusCheckRollup',
    'state',
    'mergeCommit',
  ].filter((champ) => !vps || champ !== 'statusCheckRollup');
  return JSON.parse(
    await gh(depot, 'pr', 'view', String(pr), '--json', champs.join(',')),
  ) as PrMerge;
}

export function depotPr(vue: PrMerge | null): string | undefined {
  const nom = vue?.headRepository?.nameWithOwner;
  if (depotValide(nom)) return nom;
  const proprietaire = vue?.headRepositoryOwner?.login;
  const depot = vue?.headRepository?.name;
  return proprietaire && depot && depotValide(`${proprietaire}/${depot}`)
    ? `${proprietaire}/${depot}`
    : undefined;
}

interface ChecksProtection {
  strict: boolean;
  contexts?: string[];
  checks?: Array<{ context: string; app_id?: number | null }>;
}

export async function lireProtection(depot: string, repo: string, base: string) {
  const regle = JSON.parse(
    await gh(depot, 'api', `repos/${repo}/branches/${encodeURIComponent(base)}/protection`),
  ) as { required_status_checks?: ChecksProtection | null };
  return {
    strict: regle.required_status_checks?.strict === true,
    checksRequis: regle.required_status_checks,
  };
}

async function lirePages<T>(depot: string, route: string): Promise<T[]> {
  const pages = JSON.parse(await gh(depot, 'api', route, '--paginate', '--slurp')) as T[];
  if (!Array.isArray(pages) || pages.length === 0) throw new Error('Pages GitHub illisibles');
  return pages;
}

/**
 * 77.6.3a (D77.6-o) : les règles actives de la base, lisibles sans droit d'admin. Le nombre
 * d'approbations de `pull_request` est rendu pour être persisté, jamais exigé.
 */
export async function lireReglesBase(
  depot: string,
  repo: string,
  base: string,
): Promise<ProtectionRuleset> {
  if (!depotValide(repo)) throw new Error('Dépôt illisible');
  const pages = await lirePages<
    Array<{ type: string; parameters?: { required_approving_review_count?: unknown } }>
  >(depot, `repos/${repo}/rules/branches/${encodeURIComponent(base)}`);
  if (!pages.every((page) => Array.isArray(page))) throw new Error('Règles de branche illisibles');
  const regles = pages.flat();
  let approbations: number | null = null;
  for (const regle of regles) {
    if (typeof regle?.type !== 'string' || !regle.type.trim())
      throw new Error('Règle de branche illisible');
    const nombre = regle.parameters?.required_approving_review_count;
    if (regle.type !== 'pull_request' || nombre === undefined) continue;
    // D77.6-ag : absente, `null` ; présente, un entier naturel, ou la réponse est illisible.
    if (!Number.isSafeInteger(nombre) || (nombre as number) < 0)
      throw new Error('Approbations de la règle illisibles');
    approbations = Math.max(approbations ?? 0, nombre as number);
  }
  return {
    garde: 'ruleset',
    regles: regles.map(({ type }) => type),
    required_approving_review_count: approbations,
  };
}

export async function lireSourcesMerge(
  depot: string,
  repo: string,
  base: string,
  tete: string,
  classique: ChecksProtection | null | undefined,
): Promise<SourcesMerge> {
  if (!depotValide(repo) || !shaValide(tete)) throw new Error('Tête ou dépôt illisible');
  type Regle = {
    type: string;
    parameters?: { required_status_checks: Array<{ context: string; integration_id?: number }> };
  };
  const commit = `repos/${repo}/commits/${tete}`;
  const [lectureRegles, lectureRuns, lectureStatuts] = await Promise.allSettled([
    lirePages<Regle[]>(depot, `repos/${repo}/rules/branches/${encodeURIComponent(base)}`),
    lirePages<{ check_runs: SourcesMerge['checkRuns'] }>(
      depot,
      `${commit}/check-runs?filter=latest`,
    ),
    lirePages<SourcesMerge['statuts']>(depot, `${commit}/statuses`),
  ]);
  if (lectureRegles.status === 'rejected') throw lectureRegles.reason;
  if (lectureRuns.status === 'rejected') throw lectureRuns.reason;
  if (lectureStatuts.status === 'rejected') throw lectureStatuts.reason;

  const regles = lectureRegles.value;
  const runs = lectureRuns.value;
  const statuts = lectureStatuts.value;
  if (
    !regles.every((page) => Array.isArray(page)) ||
    !runs.every((page) => Array.isArray(page?.check_runs)) ||
    !statuts.every((page) => Array.isArray(page)) ||
    (classique?.checks !== undefined && !Array.isArray(classique.checks)) ||
    (classique?.checks === undefined &&
      classique?.contexts !== undefined &&
      !Array.isArray(classique.contexts))
  )
    throw new Error('Sources des checks illisibles');

  const exigences: SourcesMerge['exigences'][number][] =
    classique?.checks?.map(({ context, app_id }) => ({ context, appId: app_id })) ??
    (classique?.contexts ?? []).map((context) => ({ context }));
  for (const regle of regles.flat()) {
    if (typeof regle?.type !== 'string' || !regle.type.trim())
      throw new Error('Règle de branche illisible');
    if (regle.type !== 'required_status_checks') continue;
    const requis = regle.parameters?.required_status_checks;
    if (!Array.isArray(requis) || !requis.length) throw new Error('Checks de branche illisibles');
    for (const { context, integration_id } of requis)
      exigences.push({ context, appId: integration_id });
  }
  return {
    exigences,
    checkRuns: runs.flatMap(({ check_runs }) =>
      check_runs.map(({ name, app, status, conclusion }) => ({
        name,
        app: app === null ? null : { id: app?.id },
        status,
        conclusion,
      })),
    ),
    statuts: statuts.flatMap((page) => page.map(({ context, state }) => ({ context, state }))),
  };
}

export async function lireRefDistante(depot: string, ref: string, executable?: string) {
  const sortie = (await gitLivraison(depot, ['ls-remote', 'origin', ref], executable)).trim();
  if (!sortie) return '';
  const [sha, nom] = sortie.split('\t');
  if (!shaValide(sha) || nom !== ref) throw new Error('Référence distante illisible');
  return sha;
}

export async function pousserTete(depot: string, branche: string, tete: string) {
  const ref = `refs/heads/${branche}`;
  const distante = await lireRefDistante(depot, ref);
  if (distante !== tete)
    await gitLivraison(depot, [
      'push',
      `--force-with-lease=${ref}:${distante}`,
      'origin',
      `${tete}:${ref}`,
    ]);
}

export async function ouvrirPr(depot: string, branche: string, base: string, plan: string) {
  const args = ['pr', 'list', '--head', branche, '--base', base, '--json', 'number,url'];
  const lire = async () =>
    JSON.parse(await gh(depot, ...args)) as Array<{ number: number; url: string }>;
  let prs = await lire();
  if (prs.length === 0) {
    const [titre, ...suite] = plan.trim().split('\n');
    await gh(
      depot,
      'pr',
      'create',
      '--head',
      branche,
      '--base',
      base,
      `--title=${titre?.replace(/^#+\s+/, '') || branche}`,
      `--body=${
        suite
          .join('\n')
          .trim()
          .split(/\r?\n[ \t]*\r?\n/, 1)[0] ?? ''
      }`,
    );
    prs = await lire();
  }
  const numero = prs[0]?.number;
  if (prs.length !== 1 || typeof numero !== 'number' || !Number.isSafeInteger(numero) || numero < 1)
    throw new Error('PR du sujet illisible');
  return { numero, url: prs[0]!.url };
}

export function construirePreuve(
  repo: unknown,
  head: string,
  base: string,
  patch_id: string,
  conditions: ConditionMerge[],
  go: string,
  heure: number,
  points: string[],
  codeSortie: number,
  interventions: number,
  trace?: TraceLivraison,
): PreuveMerge {
  const nombres = points.map(Number);
  if (
    !depotValide(repo) ||
    ![head, base, patch_id, go].every(shaValide) ||
    ![heure, codeSortie, interventions].every(Number.isSafeInteger) ||
    !points.every((point) => /^\d+(?:\.\d+)?$/.test(point)) ||
    !nombres.every(Number.isFinite)
  )
    throw new Error('Valeurs de preuve illisibles');
  return {
    repo,
    head,
    base,
    patch_id,
    rows: conditions.map(({ nom }) => nom),
    outcomes: conditions.map(({ vraie }) => vraie),
    closers: {
      plan: 'plan',
      acceptation: 'acceptation',
      dev: 'dev',
      gate: 'gate',
      revue: 'revue',
      merge: 'daemon',
    },
    relationship: 'not-author',
    aid: {
      version: 1,
      go,
      heure,
      points: nombres,
      gate: { codeSortie, points: points.length },
      interventions,
      ...trace,
      revueFournisseurUnique: trace?.revueFournisseurUnique ?? false,
    },
  };
}

export async function preparerMergeDaemon(
  db: Db,
  sujetId: string | undefined,
  acteur: NonNullable<EntreeAction['acteur']>,
): Promise<ParametresActions['merge']> {
  const boucle = lire(db, acteur.boucleId);
  const sujet = db
    .prepare('SELECT worktree, pr_number FROM topics WHERE id = ?')
    .get(sujetId ?? '') as { worktree: string; pr_number: number | null } | undefined;
  const etat = boucle?.etat as (EtatBoucle & { go?: string }) | undefined;
  const etape = etat?.etapes.at(-1);
  if (
    !sujet ||
    !boucle ||
    !etat ||
    !etape ||
    boucle.sujetId !== sujetId ||
    etat.phase !== 'merge_en_cours' ||
    etat.livraison !== 'preuves' ||
    etape.sousEtat !== 'merger' ||
    etat.tete !== acteur.tete ||
    !shaValide(etat.go)
  )
    throw new AidHttpError(403, 'Mode, GO ou état de la boucle invalide');
  const reglages = await lireReglagesBoucle(sujet.worktree, etat.go);
  if (reglages.livraison !== 'preuves') throw new AidHttpError(403, 'Mode humain au GO');
  const preuve = etape.preuve;
  const pr = sujet.pr_number;
  if (!preuve || !('head' in preuve) || !pr || preuve.head !== acteur.tete)
    throw new AidHttpError(409, 'Preuve ou PR absente');
  const vue = JSON.parse(
    await gh(sujet.worktree, 'pr', 'view', String(pr), '--json', 'number,headRefOid,state'),
  ) as PrMerge;
  if (vue.number !== pr || vue.headRefOid !== acteur.tete || vue.state !== 'OPEN')
    throw new AidHttpError(409, 'Tête de la PR modifiée');
  return {
    topicId: boucle.sujetId,
    depot: preuve.repo,
    pr,
    tete: acteur.tete,
    strategie: reglages.strategieMerge,
    supprimerBranche: false,
    nettoyer: false,
    teteNettoyage: null,
    daemon: {
      boucleId: boucle.id,
      empreinte: createHash('sha256').update(JSON.stringify(preuve)).digest('hex'),
    },
  };
}

// 77.6.3a (D77.6-r) : textes fixes des refus de la relecture en mode vps.
const VERDICT_NON_VERT = 'Verdict de la tête non vert';
const VERDICT_ILLISIBLE = 'Verdict de la tête illisible';
const RULESET_INCOMPLET = 'Ruleset de la base incomplet';
const RULESET_ILLISIBLE = 'Ruleset de la base illisible';
// D77.6-ap : le maximum partagé, relu juste avant le merge, est plus récent que le verdict retenu.
const VERDICT_PLUS_RECENT = 'Verdict plus récent connu : merge refusé.';
const GARDE_AID_EXPIREE = 'Garde aid expirée';
const BASE_PR_MODIFIEE = 'Base de la PR modifiée';
const BASE_PR_ILLISIBLE = 'Base de la PR illisible';

/**
 * D77.6-t (a) : un merge à la fois par dépôt et par base, de la relecture de main à la réponse
 * de `gh pr merge`. Le verrou est en mémoire : un seul processus daemon. En mode vps seulement
 * (D77.6-ao).
 */
const verrousMerge = new Map<string, Promise<void>>();
async function avecVerrouMerge<T>(cle: string, travail: () => Promise<T>): Promise<T> {
  const precedent = verrousMerge.get(cle) ?? Promise.resolve();
  let liberer!: () => void;
  const tenu = precedent.then(() => new Promise<void>((resoudre) => (liberer = resoudre)));
  verrousMerge.set(cle, tenu);
  await precedent;
  try {
    return await travail();
  } finally {
    liberer();
    if (verrousMerge.get(cle) === tenu) verrousMerge.delete(cle);
  }
}

/**
 * D77.6-r : le verdict signé de la tête, vert, jugé sur la déclaration du main relu. Rend la
 * raison du refus, ou, sans refus, le `juge_le` du verdict retenu (D77.6-ap).
 */
async function refusVerdict(
  db: Db,
  boucleId: string,
  depot: string,
  tete: string,
  main: string,
  { id, signataires, empreinteCle }: { id: string; signataires: string; empreinteCle: string },
): Promise<{ refus: string } | { refus: null; jugeLe: string }> {
  // D77.6-w : le contrôle chronologique des conditions ; un verdict vérifié plus récent, même
  // rouge, est persisté avant la décision.
  const cle = `${id}/${tete}`;
  const { lecture, verdictsLus } = controlerRejeu(
    db,
    await lireVerdictVps(depot, tete, { id, signataires, empreinteCle }, (jugeLe) =>
      memoriserVerdictLu(db, cle, jugeLe),
    ),
    cle,
    lire(db, boucleId)?.etat.verdictsLus,
  );
  if (lecture.etat === 'lu')
    db.prepare(
      "UPDATE boucles SET donnees = json_set(donnees, '$.verdictsLus', json(?)) WHERE id = ?",
    ).run(JSON.stringify(verdictsLus), boucleId);
  if (lecture.etat !== 'lu' || lecture.verdict.tete !== tete) return { refus: VERDICT_ILLISIBLE };
  const empreinteMain = await empreinteDeclarationMain(depot, main);
  if (!shaValide(empreinteMain) || empreinteMain !== lecture.verdict.empreinte)
    return { refus: VERDICT_ILLISIBLE };
  return lecture.verdict.conclusion === 'success'
    ? { refus: null, jugeLe: lecture.verdict.juge_le }
    : { refus: VERDICT_NON_VERT };
}

export async function executerMergeDaemon(db: Db, params: ParametresActions['merge']) {
  if (params.strategie !== 'merge' && params.strategie !== 'squash')
    throw new AidHttpError(409, 'Stratégie de merge invalide');
  const daemon = params.daemon!;
  const relus = await preparerMergeDaemon(db, params.topicId, {
    type: 'daemon',
    boucleId: daemon.boucleId,
    tete: params.tete,
  });
  if (jsonCanonique(relus) !== jsonCanonique(params))
    throw new AidHttpError(409, 'Paramètres de merge modifiés');
  const sujet = db
    .prepare('SELECT worktree, base FROM topics WHERE id = ?')
    .get(params.topicId) as { worktree: string; base: string };
  const etat = lire(db, daemon.boucleId)!.etat;
  const preuve = etat.etapes.at(-1)!.preuve as PreuveMerge;
  if (!('go' in etat) || !shaValide(etat.go)) throw new AidHttpError(409, 'GO invalide');
  const { checksAttendus } = await lireReglagesBoucle(sujet.worktree, etat.go);
  // 77.6.3a (D77.6-r) : en mode vps, ni strict ni sources, mais le ruleset et le verdict signé.
  const modeCi = etat.etapes.at(-1)!.modeCi;
  const vps = modeCi?.ci === 'vps' ? modeCi : null;
  const garde = typeof vps?.garde === 'object' && vps.garde?.type === 'aid' ? vps.garde : null;
  let protection: Awaited<ReturnType<typeof lireProtection>> | null = null;
  if (!vps) {
    protection = await lireProtection(sujet.worktree, preuve.repo, sujet.base);
    if (!protection.strict) throw new AidHttpError(409, 'Protection stricte absente');
  }
  const corps = async () => {
    // D77.6-aa : en mode vps, les règles sont relues sous le verrou, avant main.
    if (vps && !garde) {
      const regles = await lireReglesBase(sujet.worktree, preuve.repo, sujet.base).catch(
        () => null,
      );
      if (!regles) throw new AidHttpError(409, RULESET_ILLISIBLE);
      if (!REGLES_TRANSITION.every((type) => regles.regles.includes(type)))
        throw new AidHttpError(409, RULESET_INCOMPLET);
    }
    // D77.6-z : la base effective de la PR, celle que `gh pr merge` vise.
    if (vps) {
      const vue = await gh(sujet.worktree, 'pr', 'view', String(params.pr), '--json', 'baseRefName')
        .then((sortie) => JSON.parse(sortie) as PrMerge)
        .catch(() => null);
      if (!vue) throw new AidHttpError(409, BASE_PR_ILLISIBLE);
      if (vue.baseRefName !== sujet.base) throw new AidHttpError(409, BASE_PR_MODIFIEE);
    }
    if ((await lireRefDistante(sujet.worktree, `refs/heads/${sujet.base}`)) !== preuve.base)
      throw new AidHttpError(409, 'La base a changé');
    const sources = vps
      ? null
      : await lireSourcesMerge(
          sujet.worktree,
          preuve.repo,
          sujet.base,
          params.tete,
          protection!.checksRequis,
        ).catch(() => null);
    const {
      issue,
      check,
      raison: raisonSources,
    } = vps ? { issue: true } : evaluerSources(sources, checksAttendus);
    const verdict = vps
      ? await refusVerdict(db, daemon.boucleId, sujet.worktree, params.tete, preuve.base, vps)
      : null;
    const actuelle = lire(db, daemon.boucleId)?.etat;
    if (actuelle?.phase !== 'merge_en_cours' || actuelle.tete !== params.tete)
      throw new AidHttpError(409, 'Boucle arrêtée ou tête modifiée');
    if (params.strategie !== 'merge' && params.strategie !== 'squash')
      throw new AidHttpError(409, 'Stratégie de merge invalide');
    try {
      if (verdict?.refus) throw new AidHttpError(409, verdict.refus);
      if (issue !== true) {
        const raison =
          raisonSources ??
          (issue === 'illisible'
            ? 'illisible'
            : issue === 'attendre'
              ? 'en attente'
              : 'non conforme');
        throw new AidHttpError(
          409,
          check ? `Check ${check} : source ou résultat ${raison}` : 'Sources des checks illisibles',
          { condition: 'sources' },
        );
      }
      // D77.6-y : la date de la garde aid, réévaluée juste avant le merge.
      if (garde && !gardeAidEnVigueur(garde.jusqu_au, Date.now()))
        throw new AidHttpError(409, GARDE_AID_EXPIREE);
      // D77.6-ap : après toutes les lectures asynchrones, le maximum partagé du couple (dépôt,
      // tête) est relu ; une autre boucle a pu y mémoriser un verdict plus récent entre-temps.
      // D77.6-av : le maximum en mémoire compte aussi ; une lecture de la base en erreur refuse.
      if (vps && verdict && verdict.refus === null) {
        let dernier: string | null;
        try {
          dernier = maximumVerdictLu(db, `${vps.id}/${params.tete}`);
        } catch {
          throw new AidHttpError(409, VERDICT_PLUS_RECENT);
        }
        if (dernier !== null && !(Date.parse(dernier) <= Date.parse(verdict.jugeLe)))
          throw new AidHttpError(409, VERDICT_PLUS_RECENT);
      }
      // D77.6-ad : la marque d'AID, persistée avant l'appel ; seule elle lui attribue le merge.
      // D77.6-al : elle porte la tentative courante et remplace la précédente.
      if (vps)
        db.prepare(
          "UPDATE boucles SET donnees = json_set(donnees, '$.mergeLance', json(?)) WHERE id = ?",
        ).run(
          JSON.stringify({ tete: params.tete, tentative: etat.etapes.at(-1)!.tentative }),
          daemon.boucleId,
        );
      await gh(
        sujet.worktree,
        'pr',
        'merge',
        String(params.pr),
        `--${params.strategie}`,
        '--match-head-commit',
        params.tete,
        '--body',
        '```aid-preuve/1\n' + JSON.stringify(preuve) + '\n```',
      );
    } catch (erreur) {
      // D77.6-at : en mode vps, seule la tentative exécutée reçoit son erreur.
      if (erreur instanceof Error && vps)
        db.prepare(
          `
        UPDATE boucle_etapes SET donnees = json_set(donnees, '$.erreurMerge', ?)
        WHERE boucle_id = ? AND type = 'merge' AND tentative = ?
      `,
        ).run(raisonFixe(erreur), daemon.boucleId, etat.etapes.at(-1)!.tentative);
      else if (erreur instanceof Error)
        db.prepare(
          `
        UPDATE boucle_etapes SET donnees = json_set(donnees, '$.erreurMerge', ?)
        WHERE boucle_id = ? AND type = 'merge'
      `,
        ).run(erreur.message, daemon.boucleId);
      throw erreur;
    }
  };
  return vps ? avecVerrouMerge(`${preuve.repo.toLowerCase()}\0${sujet.base}`, corps) : corps();
}
