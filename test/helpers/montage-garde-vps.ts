import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { vi } from 'vitest';
import { empreinteDepot, empreinteMetadonnees } from '../../src/daemon/boucle/controles.js';
import { creer } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle } from '../../src/daemon/boucle/etat.js';
import { construirePreuve } from '../../src/daemon/boucle/mergeur.js';
import { oublierMaximaEnMemoire } from '../../src/daemon/boucle/verdict-vps.js';
import { openDb, type Db } from '../../src/daemon/db.js';
import { seedTopic } from './daemon.js';
import { commitFile, makeOriginAndClone, sh } from './git.js';
import { creerCle, ecrireSignataires, publierVerdictSigne, type CleSsh } from './verdict-signe.js';
import { verdictValide, type ConclusionVerdictTest } from './verdict-vps.js';

/*
 * 77.6.3a : un dépôt GitHub simulé pour la garde du merge en mode vps sans Actions.
 * `origin` est un dépôt nu local (réécrit par `insteadOf`), qui porte main, les branches des
 * sujets et `refs/aid-ci/<tête>` ; un faux `gh` (AID_GH_BIN) sert les PR, les règles de
 * `rules/branches/main`, et exécute `gh pr merge` dans `origin`. Tous ses appels sont
 * journalisés dans `gh.jsonl`.
 */

export const REPO = 'exemple/depot';
export const ID = 'mon-depot';
export const URL_GITHUB = `https://github.com/${REPO}.git`;
export const DECLARATION = JSON.stringify({
  schema: 'aid-ci-declaration/1',
  jobs: [{ nom: 'gate-24', image: 'node22', etapes: ['npm ci'], delaiMinutes: 15 }],
});

/** La garde d'un dépôt en mode vps (choix du testeur, D77.6-u). */
export type Garde = 'ruleset' | { type: 'aid'; jusqu_au: string };
/**
 * Le mode figé à `merge_demarre` (D77.6-f), étendu par le 77.6.3a (choix du testeur).
 * D77.6-bd : `empreinteCle`, l'empreinte de la clé lue au chargement de la configuration.
 */
export type ModeCiGarde =
  | { ci: 'gh' }
  | { ci: 'vps'; id: string; signataires: string; empreinteCle?: string; garde?: Garde };

export interface Regle {
  type: string;
  parameters?: Record<string, unknown>;
}

/** Les trois règles du ruleset de transition (D77.6-o), comme `rules/branches` les rend. */
export function reglesTransition(approbations = 0, sans?: string): Regle[] {
  const regles: Regle[] = [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: approbations,
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
      },
    },
  ];
  return regles
    .filter(({ type }) => type !== sans)
    .map((regle, rang) => ({
      ...regle,
      ruleset_source_type: 'Repository',
      ruleset_source: REPO,
      ruleset_id: 100 + rang,
    }));
}

export interface EtatGh {
  /** Réponse de `rules/branches/main`, ou 'erreur' (gh sort en 1). */
  regles: Regle[] | 'erreur';
  /** PR → branche du sujet. */
  prs: Record<string, string>;
  /** PR → commit produit par `gh pr merge`. */
  fusions: Record<string, string>;
  /** Parents du commit produit : 'main' (main courant), 'tete', ou un SHA. */
  parents?: string[];
  /** Pause de `gh pr merge` avant d'écrire main, en millisecondes. */
  delaiMergeMs?: number;
  /**
   * 77.6.3a, passe 2 (retours de Codex) : `gh pr merge` sort en 1, 'avant' d'écrire main
   * (refus, main intact), ou 'apres' l'avoir écrit (merge effectif, réponse perdue).
   */
  echecMerge?: 'avant' | 'apres';
  /** Les règles que `gh pr merge` installe en entrant, avant sa pause (ruleset changé pendant). */
  reglesPendantMerge?: Regle[] | 'erreur';
  /** PR → branche de base rendue par `gh pr view` ('main' sinon) : une PR redirigée. */
  bases?: Record<string, string>;
  /** Refuse (sortie 1) toute requête dont un argument contient `statusCheckRollup`. */
  refuserRollup?: boolean;
  /** `gh pr view` sort en 1 pour une PR déjà mergée (relecture impossible après le merge). */
  echecVueApresMerge?: boolean;
  /**
   * 77.6.3a, passe 3 (retours de Codex, passe 2) : une fois `gh pr merge` appelé (qu'il ait
   * mergé ou non), `gh pr view` rend ce JSON tel quel, avec le code 0 (relecture incomplète).
   */
  vueApresMerge?: unknown;
  /** Une fois `gh pr merge` appelé, mergée ou non, `gh pr view` sort en 1 (avec `stderrVue`). */
  echecVueApresTentative?: boolean;
  /** Le stderr de `gh pr merge` en échec (`echecMerge`), à la place du texte par défaut. */
  stderrMerge?: string;
  /** `gh pr view --json <champs>`, pour ces champs exactement, sort en 1 (avec `stderrVue`). */
  echecVueChamps?: string;
  /**
   * Le stderr de `gh pr view` en échec (`echecVueApresTentative`, `echecVueChamps`), à la place
   * de `HTTP 502`.
   */
  stderrVue?: string;
  /** Posé par le faux gh à l'entrée de `gh pr merge` : la commande a été lancée. */
  mergeAppele?: boolean;
  /**
   * D77.6-az : la réponse de `repos/<owner>/<repo>/compare/<base>...<tête>`, rendue telle quelle,
   * ou 'erreur' (gh sort en 1). Absente : calculée dans `origin` (`behind_by`, `ahead_by`,
   * `merge_base_commit.sha`), comme GitHub la rendrait.
   */
  compare?: unknown;
}

export type AppelGh = string[];

const nettoyages: Array<() => void | Promise<void>> = [];

/**
 * À appeler dans le afterEach du fichier de test. Le daemon du montage disparaît en entier : sa
 * base, et la carte en mémoire de D77.6-av, qui vit sinon le temps du fichier de test.
 */
export async function nettoyerMontages() {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  } finally {
    oublierMaximaEnMemoire();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}

function poserGh(dossier: string, origin: string, etat: EtatGh) {
  const journal = join(dossier, 'gh.jsonl');
  const fichierEtat = join(dossier, 'gh-etat.json');
  const gh = join(dossier, 'gh.cjs');
  writeFileSync(journal, '');
  writeFileSync(fichierEtat, JSON.stringify(etat));
  writeFileSync(
    gh,
    `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(journal)}, JSON.stringify(args) + '\\n');
const fichier = ${JSON.stringify(fichierEtat)};
const etat = JSON.parse(readFileSync(fichier, 'utf8'));
const depot = ${JSON.stringify(REPO)};
const git = (...commande) => execFileSync('git', [
  '-c', 'user.name=Service fictif', '-c', 'user.email=test@example.com',
  '--git-dir', ${JSON.stringify(origin)}, ...commande,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const json = (valeur) => console.log(JSON.stringify(valeur));
const valeur = (option) => args[args.indexOf(option) + 1];
function erreur(message) { process.stderr.write(message + '\\n'); process.exit(1); }
const [commande, action] = args;
if (etat.refuserRollup && args.some((arg) => arg.includes('statusCheckRollup')))
  erreur('statusCheckRollup refusé');
if (commande === 'api') {
  const route = args.find((arg) => arg.startsWith('repos/'))?.split('?')[0] ?? '';
  let reponse;
  if (route === 'repos/' + depot + '/rules/branches/main') {
    if (etat.regles === 'erreur') erreur('HTTP 502');
    reponse = etat.regles;
  } else if (route === 'repos/' + depot + '/branches/main/protection') {
    reponse = { required_status_checks: { strict: true, checks: [{ context: 'gate-24', app_id: 3 }] } };
  } else if (/^repos\\/[^/]+\\/[^/]+\\/commits\\/[0-9a-f]{40}\\/check-runs$/.test(route)) {
    reponse = { total_count: 1, check_runs: [{ name: 'gate-24', app: { id: 3 }, status: 'completed', conclusion: 'success' }] };
  } else if (/^repos\\/[^/]+\\/[^/]+\\/commits\\/[0-9a-f]{40}\\/statuses$/.test(route)) {
    reponse = [];
  } else if (route.startsWith('repos/' + depot + '/compare/')) {
    if (etat.compare === 'erreur') erreur('HTTP 502');
    if ('compare' in etat) reponse = etat.compare;
    else {
      const [base, tete] = route.slice(('repos/' + depot + '/compare/').length).split('...');
      try {
        const ahead_by = Number(git('rev-list', '--count', base + '..' + tete));
        const behind_by = Number(git('rev-list', '--count', tete + '..' + base));
        reponse = {
          status: ahead_by && behind_by ? 'diverged' : behind_by ? 'behind' : ahead_by ? 'ahead' : 'identical',
          ahead_by, behind_by,
          base_commit: { sha: git('rev-parse', '--verify', base + '^{commit}') },
          merge_base_commit: { sha: git('merge-base', base, tete) },
        };
      } catch { erreur('HTTP 404'); }
    }
  } else erreur('route API inattendue');
  json(args.includes('--slurp') ? [reponse] : reponse);
  process.exit(0);
}
if (commande !== 'pr') erreur('commande gh inattendue');
const numero = args[2];
const branche = etat.prs[numero];
if (!branche) erreur('aucune PR');
const tete = git('rev-parse', '--verify', 'refs/heads/' + branche);
const fusion = etat.fusions[numero];
if (action === 'view') {
  if (etat.echecVueChamps && valeur('--json') === etat.echecVueChamps) erreur(etat.stderrVue || 'HTTP 502');
  if (etat.mergeAppele && etat.echecVueApresTentative) erreur(etat.stderrVue || 'HTTP 502');
  if (etat.mergeAppele && 'vueApresMerge' in etat) {
    json(etat.vueApresMerge);
    process.exit(0);
  }
  if (fusion && etat.echecVueApresMerge) erreur('HTTP 502');
  json({
    number: Number(numero), headRefOid: tete, baseRefName: (etat.bases && etat.bases[numero]) || 'main', headRefName: branche,
    isDraft: false, isCrossRepository: false, headRepository: { nameWithOwner: depot },
    headRepositoryOwner: { login: 'exemple' },
    mergeable: 'MERGEABLE', state: fusion ? 'MERGED' : 'OPEN',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate-24', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    mergeCommit: fusion ? { oid: fusion } : null,
  });
  process.exit(0);
}
if (action !== 'merge') erreur('action PR inattendue');
{
  const entree = JSON.parse(readFileSync(fichier, 'utf8'));
  entree.mergeAppele = true;
  writeFileSync(fichier, JSON.stringify(entree));
}
if (fusion) erreur('PR déjà mergée');
if (valeur('--match-head-commit') !== tete) erreur('tête de PR modifiée');
if (etat.reglesPendantMerge) {
  const pendant = JSON.parse(readFileSync(fichier, 'utf8'));
  pendant.regles = etat.reglesPendantMerge;
  writeFileSync(fichier, JSON.stringify(pendant));
}
if (etat.delaiMergeMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, etat.delaiMergeMs);
if (etat.echecMerge === 'avant') erreur(etat.stderrMerge || 'fusion refusée');
const main = git('rev-parse', 'refs/heads/main');
const jetons = etat.parents ?? (args.includes('--merge') ? ['main', 'tete'] : ['main']);
const parents = jetons.flatMap((jeton) => ['-p', jeton === 'main' ? main : jeton === 'tete' ? tete : jeton]);
const corps = args.includes('--body') ? ['-m', valeur('--body')] : [];
const commit = git('commit-tree', tete + '^{tree}', ...parents, '-m', 'Fusion fictive', ...corps);
git('update-ref', 'refs/heads/main', commit);
const apres = JSON.parse(readFileSync(fichier, 'utf8'));
apres.fusions[numero] = commit;
writeFileSync(fichier, JSON.stringify(apres));
if (etat.echecMerge === 'apres') erreur(etat.stderrMerge || 'délai de réponse dépassé');
`,
    { mode: 0o700 },
  );
  vi.stubEnv('AID_GH_BIN', gh);
  return {
    configurer(modification: Partial<EtatGh>) {
      const courant = JSON.parse(readFileSync(fichierEtat, 'utf8')) as EtatGh;
      writeFileSync(fichierEtat, JSON.stringify({ ...courant, ...modification }));
    },
    appels(): AppelGh[] {
      return readFileSync(journal, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((ligne) => JSON.parse(ligne) as AppelGh);
    },
  };
}

/** Le vrai git, résolu dans le PATH du test avant qu'il ne soit remplacé. */
function vraiGit() {
  for (const dossier of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dossier)) continue;
    try {
      accessSync(join(dossier, 'git'), constants.X_OK);
      return join(dossier, 'git');
    } catch {
      // Dossier suivant.
    }
  }
  throw new Error('git introuvable');
}

/**
 * 77.6.3a, passe 3 (D77.6-ah) : un faux `git` en tête du PATH du processus. Chaque entrée de
 * `cas` est une branche de `case " $* " in … esac` (sh) ; tout le reste est délégué au vrai git.
 */
export function poserFauxGit(dossier: string, cas: string[]) {
  const bin = mkdtempSync(join(dossier, 'bin-git-'));
  writeFileSync(
    join(bin, 'git'),
    ['#!/bin/sh', 'case " $* " in', ...cas, 'esac', `exec ${vraiGit()} "$@"`, ''].join('\n'),
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  return bin;
}

/** Les appels `gh api` dont la route contient `fragment`. */
export function appelsApi(appels: AppelGh[], fragment: string) {
  return appels.filter((args) => args[0] === 'api' && args.some((arg) => arg.includes(fragment)));
}
export const appelsMerge = (appels: AppelGh[]) =>
  appels.filter((args) => args[0] === 'pr' && args[1] === 'merge');

export interface OptionsMontage {
  strategie?: 'merge' | 'squash';
  checksAttendus?: string[];
  /** Un commit poussé directement sur main après le GO, sous la tête (garde aid). */
  commitHorsAid?: boolean;
  regles?: Regle[] | 'erreur';
}

export interface Sujet {
  id: string;
  numero: number;
  branche: string;
  worktree: string;
  tete: string;
}

/**
 * Le dépôt, ses clés, le faux gh et la base SQLite avec le sujet tp_1 (PR 7, feat/s).
 * Main vaut `base` : le GO, ou le commit hors AID qui le suit.
 */
export async function preparerMontage(options: OptionsMontage = {}) {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-garde-vps-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  const { origin, clone } = makeOriginAndClone(dossier);

  const cles = join(dossier, 'cles');
  mkdirSync(cles);
  const vps = creerCle(cles, 'vps');
  const autre = creerCle(cles, 'autre');
  const signataires = ecrireSignataires(join(cles, 'allowed_signers'), vps);

  mkdirSync(join(clone, '.aid'));
  writeFileSync(join(clone, '.aid', 'ci.json'), DECLARATION);
  const checks = options.checksAttendus
    ? `, checks_attendus: [${options.checksAttendus.join(', ')}]`
    : '';
  writeFileSync(
    join(clone, 'agent.yml'),
    `boucle: { livraison: preuves, strategie_merge: ${options.strategie ?? 'squash'}${checks} }`,
  );
  sh(clone, 'add', '.aid/ci.json', 'agent.yml');
  sh(clone, 'commit', '-qm', 'GO');
  const go = sh(clone, 'rev-parse', 'HEAD');
  let base = go;
  if (options.commitHorsAid) {
    commitFile(clone, 'direct.md', 'Poussé sans PR.\n', 'Correction poussée directement');
    base = sh(clone, 'rev-parse', 'HEAD');
  }
  sh(clone, 'push', '-q', 'origin', `${base}:main`);
  const empreinte = sh(clone, 'rev-parse', `${base}:.aid/ci.json`);

  const db: Db = openDb(join(dossier, 'test.sqlite'));
  nettoyages.push(() => {
    db.close();
  });
  seedTopic(db);
  const gh = poserGh(dossier, origin, {
    regles: options.regles ?? reglesTransition(),
    prs: {},
    fusions: {},
  });

  const sujets: Sujet[] = [];
  /** Un sujet sur `base` : sa branche, sa tête poussée, sa PR ouverte, son topic. */
  function ajouterSujet(): Sujet {
    const rang = sujets.length;
    const id = rang === 0 ? 'tp_1' : `tp_${rang + 1}`;
    const branche = rang === 0 ? 'feat/s' : `feat/s${rang + 1}`;
    const numero = 7 + rang;
    const worktree = rang === 0 ? clone : join(dossier, `sujet-${rang + 1}`);
    if (rang === 0) sh(clone, 'switch', '-qc', branche);
    else sh(clone, 'worktree', 'add', '-qb', branche, worktree, base);
    commitFile(worktree, `note-${rang + 1}.md`, `Note ${rang + 1}.\n`);
    const tete = sh(worktree, 'rev-parse', 'HEAD');
    sh(worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${branche}`);
    if (rang > 0)
      db.prepare(
        "INSERT INTO topics VALUES (?,'ws_1',?,'T','feat',?,'main','/definitely/missing','active',NULL,'disabled','t0','t0',NULL,NULL,NULL)",
      ).run(id, `s${rang + 1}`, branche);
    db.prepare('UPDATE topics SET worktree = ?, pr_number = ? WHERE id = ?').run(
      worktree,
      numero,
      id,
    );
    const etat = JSON.parse(readFileSync(join(dossier, 'gh-etat.json'), 'utf8')) as EtatGh;
    gh.configurer({ prs: { ...etat.prs, [numero]: branche } });
    const sujet = { id, numero, branche, worktree, tete };
    sujets.push(sujet);
    return sujet;
  }
  const premier = ajouterSujet();
  // origin pointe sur GitHub ; git le réécrit vers le dépôt nu local.
  sh(clone, 'remote', 'set-url', 'origin', URL_GITHUB);
  sh(clone, 'config', `url.${origin}.insteadOf`, URL_GITHUB);

  /** Publie un verdict signé (par la clé du VPS, sauf `cle`) pour la tête d'un sujet. */
  function publier(
    conclusion: ConclusionVerdictTest,
    juge_le = '2026-12-18T10:05:00.000Z',
    { sujet = premier, cle = vps }: { sujet?: Sujet; cle?: CleSsh } = {},
  ) {
    const verdict = {
      ...verdictValide({ depot: ID, tete: sujet.tete, main: base, empreinte, conclusion }),
      juge_le,
    };
    const commit = publierVerdictSigne(origin, verdict, cle);
    return { verdict, commit };
  }

  // D77.6-bd : l'empreinte figée est celle de la clé du VPS, lue au démarrage.
  const modeVps = (garde?: Garde, empreinteCle: string = vps.empreinte): ModeCiGarde => ({
    ci: 'vps',
    id: ID,
    signataires,
    empreinteCle,
    ...(garde && { garde }),
  });

  return {
    dossier,
    origin,
    clone,
    go,
    base,
    empreinte,
    db,
    vps,
    autre,
    signataires,
    sujets,
    premier,
    ajouterSujet,
    publier,
    modeVps,
    ...gh,
  };
}

export type Montage = Awaited<ReturnType<typeof preparerMontage>>;

/** Champs que le service attend d'un état prêt à livrer (construirePreuve les exige). */
const communs = (montage: Montage, sujet: Sujet) => ({
  livraison: 'preuves' as const,
  tete: sujet.tete,
  go: montage.go,
  empreintePlan: null,
  acceptation: true,
  gate: null,
  revue: null,
  redevCap: 1,
  redevs: 0,
  heureGo: 0,
  resultatGate: { issue: 'pass', tete: sujet.tete, codeSortie: 0, dureeMs: 1, journal: '' },
});

/** La boucle du sujet en `livraison_prete`, comme après le GO (le service fera merge_demarre). */
export async function bouclePrete(
  montage: Montage,
  sujet = montage.premier,
  boucleId = 'boucle-vps',
) {
  const etat = {
    ...communs(montage, sujet),
    phase: 'livraison_prete',
    metadonneesGit: await empreinteMetadonnees(sujet.worktree),
    empreinteGo: await empreinteDepot(sujet.worktree, montage.go),
    etapes: [],
  } as unknown as EtatBoucle;
  creer(montage.db, { id: boucleId, sujetId: sujet.id, etat });
  return boucleId;
}

/**
 * La boucle du sujet arrivée à `merger`, sa preuve construite sur main = `montage.base`,
 * le mode figé dans l'étape : ce que `preparerMergeDaemon` et `executerMergeDaemon` relisent.
 */
export function boucleAuMerge(
  montage: Montage,
  modeCi: ModeCiGarde,
  sujet = montage.premier,
  boucleId = `boucle-${sujet.id}`,
) {
  const etat = {
    ...communs(montage, sujet),
    phase: 'merge_en_cours',
    etapes: [
      {
        type: 'merge',
        tentative: 1,
        sousEtat: 'merger',
        debut: 0,
        echeance: null,
        agentId: null,
        issue: null,
        tentativeMerge: true,
        modeCi,
        preuve: construirePreuve(
          REPO,
          sujet.tete,
          montage.base,
          sujet.tete,
          [],
          montage.go,
          0,
          ['77.6'],
          0,
          0,
        ),
      },
    ],
  } as unknown as EtatBoucle;
  creer(montage.db, { id: boucleId, sujetId: sujet.id, etat });
  return boucleId;
}
