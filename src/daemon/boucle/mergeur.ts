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
import { evaluerSources, type ConditionMerge, type SourcesMerge } from './conditions-merge.js';

const executer = promisify(execFile);

export const shaValide = (sha: unknown): sha is string =>
  typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);

export const depotValide = (depot: unknown): depot is string =>
  typeof depot === 'string' && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(depot);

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
    throw new AidHttpError(409, detail || 'Lecture ou commande GitHub impossible');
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

export async function lirePrMerge(depot: string, pr: number) {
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
  ];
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

export async function lireRefDistante(depot: string, ref: string) {
  const sortie = (await gitLivraison(depot, ['ls-remote', 'origin', ref])).trim();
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
  const protection = await lireProtection(sujet.worktree, preuve.repo, sujet.base);
  if (!protection.strict) throw new AidHttpError(409, 'Protection stricte absente');
  if ((await lireRefDistante(sujet.worktree, `refs/heads/${sujet.base}`)) !== preuve.base)
    throw new AidHttpError(409, 'La base a changé');
  const sources = await lireSourcesMerge(
    sujet.worktree,
    preuve.repo,
    sujet.base,
    params.tete,
    protection.checksRequis,
  ).catch(() => null);
  const { issue, check, raison: raisonSources } = evaluerSources(sources, checksAttendus);
  const actuelle = lire(db, daemon.boucleId)?.etat;
  if (actuelle?.phase !== 'merge_en_cours' || actuelle.tete !== params.tete)
    throw new AidHttpError(409, 'Boucle arrêtée ou tête modifiée');
  if (params.strategie !== 'merge' && params.strategie !== 'squash')
    throw new AidHttpError(409, 'Stratégie de merge invalide');
  try {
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
    if (erreur instanceof Error)
      db.prepare(
        `
        UPDATE boucle_etapes SET donnees = json_set(donnees, '$.erreurMerge', ?)
        WHERE boucle_id = ? AND type = 'merge'
      `,
      ).run(erreur.message, daemon.boucleId);
    throw erreur;
  }
}
