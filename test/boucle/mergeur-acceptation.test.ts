import { blocPlanAid } from './plan-aid.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { afterEach, expect, test, vi } from 'vitest';
import { actualiserHandoff, blocHandoff } from '../helpers/handoff-boucle.js';
import * as acceptation from '../../src/acceptation/verifier.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import * as conditionsMerge from '../../src/daemon/boucle/conditions-merge.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import type { RoleEtape } from '../../src/daemon/boucle/reglages.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { creerReglage } from '../../src/daemon/confirmations/reglage.js';
import { openDb } from '../../src/daemon/db.js';
import { AidHttpError } from '../../src/daemon/errors.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { FilePda } from '../../src/daemon/pda/file.js';
import type { ReponseRelais } from '../../src/daemon/pda/relais.js';
import { ensureHome, resolvePaths } from '../../src/daemon/paths.js';
import { registerTopicRoutes } from '../../src/daemon/routes/topics.js';
import { createAuthState, registerSecurity } from '../../src/daemon/security.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { Indexer } from '../../src/daemon/topics/index.js';
import { seedTopic, waitFor } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { assertionPda, preparerPda } from '../helpers/pda.js';

const sujet = 'tp_1';
const branche = 'feat/s';
const numero = 7;
const minute = 60_000;
const textePrive = 'Texte agent à exclure des preuves, servi par example.com';
const refusGh = 'checks requis absents : refus du service';
const titre = 'Ajouter la note';
const resume = 'Ajouter une note fictive au dépôt.';
const plan =
  `# ${titre}\n\n${resume}\n\n${textePrive}` + blocPlanAid(['note.md'], undefined, '71.4');
const conditions = [
  'livraison',
  'gate',
  'acceptation',
  'revue',
  'fournisseurs',
  'perimetre',
  'controles',
  'tetes',
  'base',
  'ci',
  'sources',
  'arret',
  'pr',
  'protection',
  'isolation',
];

type Journal = { outil: 'git' | 'gh'; args: string[] };
type EtatGh = {
  ci: 'attente' | 'verte' | 'rouge';
  protectionStricte: boolean;
  pr: boolean;
  tetePr?: string;
  refus?: string;
  avancerAvantMerge?: string;
  parentInattendu?: string;
};
type Options = {
  livraison?: 'humain' | 'preuves';
  strategie?: 'merge' | 'squash';
  prExistante?: boolean;
  arme?: boolean;
  revue?: 'independante' | 'unique' | 'bloquee';
  changementDev?: 'echelle' | 'quota';
};

const nettoyages: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function poserCommandes(dossier: string, origine: string, prExistante: boolean) {
  const bin = join(dossier, 'bin');
  mkdirSync(bin);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const journal = join(dossier, 'appels.jsonl');
  const fichierEtat = join(dossier, 'gh.json');
  const gh = join(bin, 'gh');
  writeFileSync(journal, '');
  const etat: EtatGh = { ci: 'attente', protectionStricte: true, pr: prExistante };
  writeFileSync(fichierEtat, JSON.stringify(etat));
  function configurer(modification: Partial<EtatGh>) {
    const courant = JSON.parse(readFileSync(fichierEtat, 'utf8')) as EtatGh;
    writeFileSync(fichierEtat, JSON.stringify({ ...courant, ...modification }));
  }
  const prelude = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const git = ${JSON.stringify(git)};
function noter(outil) {
  appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ outil, args }) + '\\n');
}
`;
  const journaliserGit = join(bin, 'journaliser-git');
  writeFileSync(
    journaliserGit,
    `${prelude}
noter('git');
const resultat = spawnSync(git, args, { stdio: 'inherit' });
process.exit(resultat.status ?? 1);
`,
    { mode: 0o755 },
  );
  const citerShell = (valeur: string) => "'" + valeur.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
for argument do
  case "$argument" in
    push|ls-remote) exec ${citerShell(journaliserGit)} "$@" ;;
  esac
done
exec ${citerShell(git)} "$@"
`,
    { mode: 0o755 },
  );
  // Même surface que le faux gh Livraison, complétée par la protection et le commit produit.
  writeFileSync(
    gh,
    `${prelude}
noter('gh');
const fichier = ${JSON.stringify(fichierEtat)};
const etat = JSON.parse(readFileSync(fichier, 'utf8'));
const origine = ${JSON.stringify(origine)};
const numero = ${numero};
const branche = ${JSON.stringify(branche)};
const ref = 'refs/heads/' + branche;
const base = 'refs/heads/main';
const depot = 'exemple/depot';
const url = 'https://example.com/' + depot + '/pull/' + numero;
const lire = (...commande) => execFileSync(git, [
  '-c', 'user.name=Service fictif', '-c', 'user.email=test@example.com',
  '--git-dir', origine, ...commande,
], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
function erreur(message) {
  process.stderr.write(message + '\\n');
  process.exit(1);
}
function json(valeur) { console.log(JSON.stringify(valeur)); }
function valeur(option) { return args[args.indexOf(option) + 1]; }
const [commande, action] = args;
if (commande === 'auth' && action === 'status') process.exit(0);
if (commande === 'api' && args.some(arg => arg.includes('/branches/main/protection'))) {
  json({ required_status_checks: { strict: etat.protectionStricte, contexts: ['gate'], checks: [{ context: 'gate', app_id: 3 }] } });
  process.exit(0);
}
if (commande === 'api') {
  const route = args.find(arg => arg.startsWith('repos/'))?.split('?')[0];
  const tete = etat.tetePr ?? lire('rev-parse', '--verify', ref);
  const reponses = {
    ['repos/' + depot + '/rules/branches/main']: [],
    ['repos/' + depot + '/commits/' + tete + '/check-runs']: { total_count: 1, check_runs: [{ name: 'gate', app: { id: 3 }, status: 'completed', conclusion: 'success' }] },
    ['repos/' + depot + '/commits/' + tete + '/statuses']: [],
  };
  if (!Object.hasOwn(reponses, route)) erreur('route API inattendue');
  json(args.includes('--slurp') ? [reponses[route]] : reponses[route]);
  process.exit(0);
}
if (commande !== 'pr') erreur('commande gh inattendue');
if (action === 'create') {
  if (etat.pr) erreur('PR déjà ouverte');
  lire('rev-parse', '--verify', ref);
  etat.pr = true;
  writeFileSync(fichier, JSON.stringify(etat));
  console.log(url);
  process.exit(0);
}
if (action === 'list') {
  json(etat.pr ? [{ number: numero, url, headRefName: branche, baseRefName: 'main' }] : []);
  process.exit(0);
}
if (!etat.pr) erreur('aucune PR');
const tete = etat.tetePr ?? lire('rev-parse', '--verify', ref);
const fusion = lire('for-each-ref', '--format=%(objectname)', 'refs/aid/fusion');
if (action === 'view') {
  json({
    number: numero, url, headRefOid: tete, baseRefName: 'main', headRefName: branche,
    isDraft: false, isCrossRepository: false, headRepository: { nameWithOwner: depot },
    mergeable: 'MERGEABLE', state: fusion ? 'MERGED' : 'OPEN',
    title: ${JSON.stringify(titre)}, body: ${JSON.stringify(resume)}, reviews: [],
    statusCheckRollup: [{
      __typename: 'CheckRun', name: 'gate',
      status: etat.ci === 'attente' ? 'IN_PROGRESS' : 'COMPLETED',
      conclusion: etat.ci === 'attente' ? '' : etat.ci === 'verte' ? 'SUCCESS' : 'FAILURE',
    }],
    mergeCommit: fusion ? { oid: fusion } : null,
  });
  process.exit(0);
}
if (action !== 'merge') erreur('action PR inattendue');
if (args[2] !== String(numero)) erreur('mauvaise PR');
if (etat.refus) erreur(etat.refus);
if (args.includes('--match-head-commit') && valeur('--match-head-commit') !== tete)
  erreur('tête de PR modifiée');
if (etat.avancerAvantMerge) lire('update-ref', base, etat.avancerAvantMerge);
const baseCourante = lire('rev-parse', base);
if (etat.protectionStricte &&
    spawnSync(git, ['--git-dir', origine, 'merge-base', '--is-ancestor', baseCourante, tete]).status !== 0)
  erreur('base avancée : la branche doit être à jour');
const parents = ['-p', etat.parentInattendu ?? baseCourante];
if (args.includes('--merge')) parents.push('-p', tete);
const corps = args.includes('--body') ? ['-m', valeur('--body')] : [];
const commit = lire('commit-tree', tete + '^{tree}', ...parents, '-m', 'Fusion fictive', ...corps);
lire('update-ref', base, commit);
lire('update-ref', 'refs/aid/fusion', commit);
`,
    { mode: 0o755 },
  );
  vi.stubEnv('AID_GH_BIN', gh);
  vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
  const lireJournal = (): Journal[] =>
    readFileSync(journal, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as Journal);
  const appelsGh = (action: string) =>
    lireJournal()
      .filter(({ outil, args }) => outil === 'gh' && args[0] === 'pr' && args[1] === action)
      .map(({ args }) => args);
  return { configurer, lireJournal, appelsGh };
}

async function preparer(options: Options = {}) {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-mergeur-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  mkdirSync(join(dossier, 'exemple'));
  const { origin: origine, clone } = makeOriginAndClone(join(dossier, 'exemple'), {
    name: 'depot',
    setHead: false,
  });
  const distant = join(dossier, 'exemple', 'depot.git');
  // Le nom du dépôt de l'URL est celui renvoyé par le faux gh.
  sh(clone, 'remote', 'set-url', 'origin', pathToFileURL(distant).href);
  const reglagesEchelle = options.changementDev
    ? '  echelle: [{ fournisseur: claude, modele: sonnet }, { fournisseur: codex, modele: modele-choisi-fictif }]\n'
    : '';
  const manifeste = (livraison: 'humain' | 'preuves') => `project: { namespace: aid }
phases: [plan, acceptation, dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
gates: { gate: "exit 0" }
${options.changementDev ? 'guardrails: { redev_cap: 1 }\n' : ''}acceptation: { chemins: ["test/"], lancer: { "test/": "node {fichiers}" } }
boucle:
${reglagesEchelle}  livraison: ${livraison}
  strategie_merge: ${options.strategie ?? 'squash'}
  delais: { merge: 2, ci: 5 }
`;
  // Deux commits de GO possibles, conservés dans l'historique du sujet.
  renameSync(origine, distant);
  commitFile(clone, 'agent.yml', manifeste('humain'));
  const goHumain = sh(clone, 'rev-parse', 'HEAD');
  if (options.livraison !== 'humain') commitFile(clone, 'agent.yml', manifeste('preuves'));
  const base = sh(clone, 'rev-parse', 'HEAD');
  sh(clone, 'push', '-q', 'origin', 'main');
  const depot = join(dossier, 'sujet');
  sh(clone, 'worktree', 'add', '-qb', branche, depot, 'main');
  // Une tête distante divergente oblige la mise à jour à employer un bail.
  sh(clone, 'commit', '--allow-empty', '-qm', 'Ancienne tête publiée');
  const ancienneTete = sh(clone, 'rev-parse', 'HEAD');
  sh(clone, 'push', '-q', 'origin', `HEAD:refs/heads/${branche}`);
  sh(clone, 'reset', '--hard', base);
  // Le contrôle préexistant au lancement réserve son ls-remote aux URL réseau.
  // Le mergeur doit lire la vraie base file:// sans s'appuyer sur cette ref de suivi.
  sh(clone, 'update-ref', '-d', 'refs/remotes/origin/main');

  const commandes = poserCommandes(dossier, distant, options.prExistante ?? false);
  const pda = preparerPda();
  nettoyages.push(pda.nettoyer);
  let db = pda.db;
  const fichierDb = db.name;
  const paths = resolvePaths(join(dossier, 'aid'));
  ensureHome(paths);
  const config = structuredClone(DEFAULT_CONFIG);
  const engine = new StructuralService({ engine: 'off' });
  let heure = Date.now();
  let service: ServiceBoucle;
  let porte: ReturnType<typeof creerPorte>;
  let actions: { store: EventStore; paths: typeof paths; queue: WorkspaceQueue };
  let memoire: MemoryService;
  let file: FilePda | undefined;
  let reponses: ReponseRelais[] = [];
  const appareil = options.arme ? await pda.appareil() : undefined;
  let codexInstalle = options.revue === undefined || options.revue === 'independante';
  const sessionRevue = 'session-review';
  let sessionDev = 'session-dev';
  let lancementsDev = 0;
  let gatesRouges = options.changementDev === 'echelle' ? 2 : 0;
  let fournisseurRevue: 'claude' | 'codex';

  function ouvrir() {
    actions = { store: new EventStore(db), paths, queue: new WorkspaceQueue() };
    const mirror = new MemoryMirror(join(dossier, 'memoire'));
    vi.spyOn(mirror, 'scheduleCommit').mockImplementation(() => {});
    memoire = new MemoryService({
      store: new MemoryStore(db),
      mirror,
      events: actions.store,
      queue: actions.queue,
    });
    porte = creerPorte({
      db,
      config,
      file: () => file ?? null,
      actions: creerActionsConfirmation({ db, config, actions, engine }),
    });
    if (appareil) {
      file = new FilePda({
        ...pda,
        db,
        actif: () => true,
        maintenant: () => heure,
        contexte: () => ({ origine: 'https://aid-e2e.ts.net', rpId: 'aid-e2e.ts.net' }),
        signaler: () => {},
        relais: {
          publierAutorises: async () => true,
          publierResultat: async () => true,
          deposer: async () => true,
          retirer: async () => {},
          tirer: async () => reponses,
        },
        executer: (ligne) => porte.executerConfirmee(ligne),
        preparerConsommation: (ligne) => porte.preparerConsommation(ligne),
      });
    }
    const dependances = {
      db,
      memory: memoire,
      porte,
      maintenant: () => heure,
      agents: {
        lancer: async ({ role, genre }: { role: RoleEtape; genre: 'claude' | 'codex' }) => {
          if (role === 'review') fournisseurRevue = genre;
          if (role === 'dev') sessionDev = `session-dev-${++lancementsDev}`;
          return {
            sessionId:
              role === 'review' ? sessionRevue : role === 'dev' ? sessionDev : `session-${role}`,
            role,
            genre,
            modele: 'modele-fictif',
          };
        },
        ecrire: async () => {},
        arreter: async () => {},
        disponible: (genre: 'claude' | 'codex') => genre === 'claude' || codexInstalle,
      },
      isolationGate: () => ({
        bwrapBin: 'isolation-fictive',
        profil: {
          worktree: depot,
          gitCommun: join(clone, '.git'),
          home,
          aidHome: paths.home,
          spool: join(dossier, 'spool'),
          piecesJointes: join(dossier, 'pieces'),
        },
      }),
      lancerGate: async ({ tete }: { tete: string }) => ({
        tete,
        ...(gatesRouges-- > 0
          ? { issue: 'fail' as const, codeSortie: 1 }
          : { issue: 'pass' as const, codeSortie: 0 }),
        dureeMs: 1,
        journal: `${textePrive} ${join(dossier, 'rapport-prive')}`,
        fichiersAcceptation: ['test/note.cjs'],
      }),
    };
    service = new ServiceBoucle(dependances);
  }
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('DELETE FROM runs').run();
  db.prepare("UPDATE workspaces SET root = ?, worktrees_dir = ?, remote = 'origin'").run(
    clone,
    dossier,
  );
  db.prepare('UPDATE topics SET worktree = ?, pr_number = ? WHERE id = ?').run(
    depot,
    options.prExistante ? numero : null,
    sujet,
  );
  if (appareil) {
    const reglage = creerReglage(db);
    reglage.rallumer('merge');
    reglage.armer();
  }
  ouvrir();
  nettoyages.push(async () => {
    await service.fermer();
    await file?.arreter();
    if (db !== pda.db) db.close();
  });

  async function avantTriage() {
    await service.lancer(sujet);
    await service.traiterEvenementAgent('session-plan', { type: 'turn_end', texteFinal: plan });
    expect(service.lire(sujet)).toMatchObject({ phase: 'attente_go' });
    await service.go(sujet);
    expect(service.lire(sujet)).toMatchObject({ phase: 'acceptation' });
    mkdirSync(join(depot, 'test'));
    commitFile(
      depot,
      'test/note.cjs',
      'require("node:fs").accessSync("note.md");',
      'Recette\n\nAcceptation: 71.4',
    );
    await memoire.put(
      'aid/acceptation-handoff/s',
      blocHandoff('Recette fictive.', '71.4'),
      { kind: 'create' },
      { author: 'test' },
    );
    await service.traiterEvenementAgent('session-acceptation', { type: 'turn_end' });
    expect(service.lire(sujet)).toMatchObject({ phase: 'dev' });
    if (options.changementDev === 'quota') {
      await service.traiterEvenementAgent(sessionDev, {
        type: 'quota',
        statut: 'rejected',
        kind: 'five_hour',
        resetsAt: null,
      });
      await service.traiterEvenementAgent(sessionDev, { type: 'exit', code: 1, signal: null });
    }
    const essaisRouges = gatesRouges;
    for (let essai = 0; essai < essaisRouges; essai++) {
      commitFile(depot, 'note.md', `Note intermédiaire ${essai}.`);
      await actualiserHandoff(memoire, 'aid/dev-handoff/s', textePrive);
      await service.traiterEvenementAgent(sessionDev, { type: 'turn_end' });
      expect(service.lire(sujet)).toMatchObject({ phase: 'dev' });
    }
    await service.traiterEvenementAgent(sessionDev, {
      type: 'session',
      sessionId: sessionDev,
      modele: options.changementDev ? 'codex-dev-servi-fictif' : 'claude-modele-fictif',
    });
    commitFile(depot, 'note.md', 'Une note.');
    await actualiserHandoff(memoire, 'aid/dev-handoff/s', textePrive);
    await service.traiterEvenementAgent(sessionDev, { type: 'turn_end' });
    expect(service.lire(sujet)).toMatchObject({ phase: 'revue' });
    if (options.revue === 'bloquee') {
      expect(service.lire(sujet).etapeCourante?.acteur?.genre).toBe('claude');
      await service.traiterEvenementAgent(sessionRevue, {
        type: 'quota',
        statut: 'rejected',
        kind: 'five_hour',
        resetsAt: null,
      });
      codexInstalle = true;
      await service.traiterEvenementAgent(sessionRevue, { type: 'exit', code: 1, signal: null });
      return sh(depot, 'rev-parse', 'HEAD');
    }
    await service.traiterEvenementAgent(sessionRevue, {
      type: 'session',
      sessionId: sessionRevue,
      modele: fournisseurRevue === 'codex' ? 'codex-modele-fictif' : 'claude-revue-fictive',
    });
    return sh(depot, 'rev-parse', 'HEAD');
  }

  async function livrer() {
    const tete = await avantTriage();
    const revue = {
      tete,
      findings: [],
      verdicts: {
        fichiers: { 'test/note.cjs': 'pass', 'note.md': 'pass' },
        points: { '71.4': 'pass' },
      },
    };
    await service.traiterEvenementAgent(sessionRevue, {
      type: 'turn_end',
      texteFinal: textePrive + '\n\n```json\n' + JSON.stringify(revue) + '\n```',
    });
    return tete;
  }

  async function tic(ms = 0) {
    heure += ms;
    await service.tic();
  }
  async function reprendre() {
    await service.fermer();
    await file?.arreter();
    db.close();
    db = openDb(fichierDb);
    ouvrir();
    await service.reprendre();
  }

  function fabriquerBaseConcurrente() {
    sh(clone, 'commit', '--allow-empty', '-qm', 'Base concurrente');
    const sha = sh(clone, 'rev-parse', 'HEAD');
    sh(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/concurrente');
    return sha;
  }

  async function confirmer(id: string) {
    if (!appareil || !file) throw new Error('Téléphone fictif absent');
    const ligne = db.prepare('SELECT numero_mac FROM pda_demandes WHERE id = ?').get(id) as {
      numero_mac: string | null;
    };
    if (ligne.numero_mac !== null)
      db.prepare("UPDATE pda_demandes SET numero = '0000' WHERE id = ?").run(id);
    const assertion = await assertionPda(db, id, appareil);
    if (ligne.numero_mac !== null)
      db.prepare("UPDATE pda_demandes SET numero = '' WHERE id = ?").run(id);
    reponses = [
      {
        id,
        appareil: appareil.id,
        curseur: 1,
        corps: Buffer.from(JSON.stringify(assertion)).toString('base64url'),
      },
    ];
    await file.tour();
  }

  async function requeteMerge(payload: Record<string, unknown>) {
    const app = Fastify();
    nettoyages.push(() => app.close());
    await app.register(cookie);
    const auth = createAuthState();
    registerSecurity(app, auth, { getPort: () => 12345 });
    app.setErrorHandler((erreur, _req, reply) => {
      if (erreur instanceof AidHttpError)
        return reply.code(erreur.status).send({ error: erreur.message, ...erreur.extra });
      throw erreur;
    });
    registerTopicRoutes(app, {
      db,
      config,
      actions,
      engine,
      porte,
      indexer: new Indexer({ store: actions.store, paths, engine }),
    });
    const reponse = await app.inject({
      method: 'POST',
      url: `/api/topics/${sujet}/actions/topic.merge`,
      headers: { host: '127.0.0.1:12345', authorization: `Bearer ${auth.adminToken}` },
      payload,
    });
    // Si la route accepte par erreur, attendre la fin du script avant le nettoyage.
    if (reponse.statusCode === 202) {
      const { actionId } = reponse.json<{ actionId?: string }>();
      if (actionId)
        await waitFor(() =>
          actions.store
            .since(null)
            .find(
              (evenement) =>
                evenement.type === 'action.finished' && evenement.data.actionId === actionId,
            ),
        );
    }
    return reponse;
  }

  return {
    ...commandes,
    dossier,
    depot,
    distant,
    base,
    ancienneTete,
    goHumain,
    get db() {
      return db;
    },
    get porte() {
      return porte;
    },
    lire: () => service.lire(sujet),
    arreter: () => service.arreter(sujet),
    tic,
    reprendre,
    avantTriage,
    livrer,
    fabriquerBaseConcurrente,
    confirmer,
    requeteMerge,
  };
}

type Montage = Awaited<ReturnType<typeof preparer>>;

function etapeEnCours(montage: Montage, sousEtat: 'ci' | 'attente') {
  expect(montage.lire()).toMatchObject({
    phase: 'merge_en_cours',
    etapeCourante: { type: 'merge', sousEtat },
  });
}

function estRelectureCi(args: string[]) {
  return (
    args[0] === 'pr' &&
    args[1] === 'view' &&
    args.some((argument) => argument.split(',').includes('statusCheckRollup'))
  );
}

function nombreRelecturesCi(montage: Montage) {
  return montage.appelsGh('view').filter(estRelectureCi).length;
}

function estLectureRef({ outil, args }: Journal, ref: string) {
  return outil === 'git' && args.includes('ls-remote') && args.includes(ref);
}

async function entrerEnCi(montage: Montage) {
  const tete = await montage.livrer();
  await montage.tic();
  etapeEnCours(montage, 'ci');
  return tete;
}

async function entrerEnAttente(montage: Montage) {
  const tete = await entrerEnCi(montage);
  montage.configurer({ ci: 'verte' });
  await montage.tic(minute);
  etapeEnCours(montage, 'attente');
  expect(montage.appelsGh('merge')).toEqual([]);
  return tete;
}

function verifierRefus(montage: Montage, condition: string) {
  expect(montage.lire()).toMatchObject({
    phase: 'escalade',
    escalade: {
      raison: 'merge_refuse',
      conditions: expect.arrayContaining([
        expect.objectContaining({ nom: condition, vraie: false }),
      ]),
    },
  });
  expect(sh(montage.distant, 'for-each-ref', 'refs/aid/fusion')).toBe('');
}

function verifierMerge(montage: Montage, strategie: 'squash' | 'merge', tete: string) {
  expect(montage.lire()).toMatchObject({ phase: 'mergee' });
  const appels = montage.appelsGh('merge');
  expect(appels).toHaveLength(1);
  const appel = appels[0]!;
  expect(appel.slice(0, 3)).toEqual(['pr', 'merge', String(numero)]);
  expect(appel).toContain(`--${strategie}`);
  expect(appel).not.toContain(strategie === 'merge' ? '--squash' : '--merge');
  const positionTete = appel.indexOf('--match-head-commit');
  expect(positionTete).toBeGreaterThan(2);
  expect(appel[positionTete + 1]).toBe(tete);
  for (const interdit of ['--admin', '--auto', '--delete-branch'])
    expect(appel).not.toContain(interdit);
  expect(sh(montage.distant, 'rev-parse', `refs/heads/${branche}`)).toBe(tete);
  return appel;
}

function verifierPreuve(montage: Montage, appel: string[], tete: string) {
  const positionCorps = appel.indexOf('--body');
  expect(positionCorps).toBeGreaterThan(2);
  const corps = appel[positionCorps + 1];
  const bloc = corps?.match(/^```aid-preuve\/1\r?\n([\s\S]*?)\r?\n```$/m)?.[1];
  expect(bloc, 'Le corps porte un bloc Markdown aid-preuve/1 contenant du JSON').toBeDefined();
  expect(sh(montage.distant, 'show', '-s', '--format=%B', 'refs/aid/fusion')).toContain(bloc);
  const preuve = JSON.parse(bloc!) as {
    rows: unknown[];
    outcomes: unknown[];
    closers: unknown;
    aid: unknown;
  };
  const diff = execFileSync('git', ['diff', `${montage.base}..${tete}`], { cwd: montage.depot });
  const [patchId] = execFileSync('git', ['patch-id', '--stable'], { input: diff, encoding: 'utf8' })
    .trim()
    .split(/\s+/);
  expect(Object.keys(preuve).sort()).toEqual([
    'aid',
    'base',
    'closers',
    'head',
    'outcomes',
    'patch_id',
    'relationship',
    'repo',
    'rows',
  ]);
  expect(preuve).toMatchObject({
    repo: 'exemple/depot',
    head: tete,
    base: montage.base,
    patch_id: patchId,
    relationship: 'not-author',
  });
  expect(preuve.rows).toEqual(conditions);
  expect(preuve.outcomes).toEqual(conditions.map(() => true));
  expect(Object.values(preuve.closers as Record<string, unknown>)).not.toHaveLength(0);
  expect(JSON.stringify(preuve.aid)).toContain('71.4');
  expect(JSON.stringify(preuve.aid)).toContain(montage.base);
  expect(preuve.aid).toMatchObject({
    dev: { fournisseur: 'claude', modele: 'claude-modele-fictif' },
    revue: { fournisseur: 'codex', modele: 'codex-modele-fictif' },
    changements: [],
  });
  for (const interdit of [textePrive, montage.dossier, 'example.com', 'aid-e2e.ts.net'])
    expect(bloc).not.toContain(interdit);
  expect(bloc).not.toMatch(/"\/(?!")|[a-z]:\\\\|https?:\/\//i);
  expect(montage.lire().historique).toContainEqual(
    expect.objectContaining({ type: 'merge', preuve }),
  );
  const etape = montage.db
    .prepare("SELECT donnees FROM boucle_etapes WHERE type = 'merge'")
    .get() as { donnees: string } | undefined;
  expect(etape).toBeDefined();
  expect(JSON.parse(etape!.donnees)).toMatchObject({ preuve });
}

test('ouvre la PR après une poussée avec bail, cadence les lectures et merge sur la tête revue', async () => {
  const montage = await preparer();
  const controle = vi.spyOn(acceptation, 'verifierAcceptation');
  const demander = vi.spyOn(montage.porte, 'demander');
  const tete = await entrerEnCi(montage);

  const ref = `refs/heads/${branche}`;
  const journal = montage.lireJournal();
  const creations = montage.appelsGh('create');
  expect(creations).toHaveLength(1);
  const creation = creations[0]!;
  expect(creation).toContain(`--title=${titre}`);
  expect(creation.find((argument) => argument.startsWith('--body='))).toContain(resume);
  const indexCreation = journal.findIndex(
    ({ outil, args }) => outil === 'gh' && args[0] === 'pr' && args[1] === 'create',
  );
  const poussees = journal
    .slice(0, indexCreation)
    .filter(({ outil, args }) => outil === 'git' && args.includes('push'));
  expect(poussees).toHaveLength(1);
  const poussee = poussees[0]!;
  expect(poussee.args).not.toContain('--force');
  expect(poussee.args).toContain(`--force-with-lease=${ref}:${montage.ancienneTete}`);
  expect(poussee.args).toContain(`${tete}:${ref}`);
  const indexPoussee = journal.indexOf(poussee);
  const derniereLecture = journal.slice(0, indexPoussee).at(-1);
  expect(derniereLecture && estLectureRef(derniereLecture, ref)).toBe(true);
  expect(sh(montage.distant, 'rev-parse', ref)).toBe(tete);

  const lectures = nombreRelecturesCi(montage);
  expect(lectures).toBeGreaterThan(0);
  montage.configurer({ ci: 'verte' });
  await montage.tic(1);
  await montage.tic(minute - 2);
  expect(nombreRelecturesCi(montage)).toBe(lectures);
  etapeEnCours(montage, 'ci');
  await montage.tic(1);
  expect(nombreRelecturesCi(montage)).toBe(lectures + 1);
  etapeEnCours(montage, 'attente');
  await montage.tic(2 * minute - 1);
  expect(montage.appelsGh('merge')).toEqual([]);
  const controlesAvantEcheance = controle.mock.calls.length;
  await montage.tic(1);
  const appel = verifierMerge(montage, 'squash', tete);
  expect(demander).toHaveBeenCalledOnce();
  expect(demander.mock.calls[0]?.[0]).toBe('merge');
  expect(controle.mock.calls.length).toBeGreaterThan(controlesAvantEcheance);
  expect(controle).toHaveBeenLastCalledWith(
    expect.objectContaining({
      depot: montage.depot,
      base: montage.base,
    }),
  );
  expect(montage.db.prepare("SELECT id FROM pda_demandes WHERE action = 'merge'").all()).toEqual(
    [],
  );
  verifierPreuve(montage, appel, tete);
}, 20_000);

test('réutilise la PR du sujet et emploie la stratégie merge configurée', async () => {
  const montage = await preparer({ prExistante: true, strategie: 'merge' });
  const tete = await entrerEnAttente(montage);
  await montage.tic(2 * minute);
  expect(montage.appelsGh('create')).toEqual([]);
  verifierMerge(montage, 'merge', tete);
  expect(sh(montage.distant, 'rev-parse', 'refs/heads/main^1')).toBe(montage.base);
  expect(sh(montage.distant, 'rev-parse', 'refs/heads/main^2')).toBe(tete);
}, 20_000);

test.each([
  { revue: 'unique', fournisseur: 'claude', modele: 'claude-revue-fictive', drapeau: true },
  { revue: 'independante', fournisseur: 'codex', modele: 'codex-modele-fictif', drapeau: false },
] as const)(
  '73.8 : aid-preuve/1 publie revueFournisseurUnique=$drapeau pour la revue $revue',
  async ({ revue, fournisseur, modele, drapeau }) => {
    if (revue === 'unique') {
      // Le contrôle de merge exige encore des fournisseurs différents.
      const evaluer = conditionsMerge.conditionsMerge;
      vi.spyOn(conditionsMerge, 'conditionsMerge').mockImplementation((faits) =>
        evaluer(faits).map((condition) =>
          condition.nom === 'fournisseurs' ? { ...condition, vraie: true } : condition,
        ),
      );
    }
    const montage = await preparer({ revue });
    const tete = await entrerEnAttente(montage);
    await montage.tic(2 * minute);
    verifierMerge(montage, 'squash', tete);

    const corps = sh(montage.distant, 'show', '-s', '--format=%B', 'refs/aid/fusion');
    const bloc = corps.match(/^```aid-preuve\/1\r?\n([\s\S]*?)\r?\n```$/m)?.[1];
    expect(bloc).toBeDefined();
    const preuve = JSON.parse(bloc!) as { aid: { revueFournisseurUnique?: boolean } };
    expect(preuve.aid).toMatchObject({
      dev: { fournisseur: 'claude', modele: 'claude-modele-fictif' },
      revue: { fournisseur, modele },
      changements: [
        ...(revue === 'independante'
          ? []
          : [{ etape: 'revue', raison: 'fournisseur_unique', fournisseur: 'claude' }]),
      ],
    });
    expect(preuve.aid.revueFournisseurUnique).toBe(drapeau);
  },
  20_000,
);

test('73.10 : une revue unique bloquée par le quota escalade si Codex apparaît après le GO', async () => {
  const montage = await preparer({ revue: 'bloquee' });
  await montage.avantTriage();
  await montage.tic(2 * minute);

  const etat = montage.lire();
  expect(etat).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    etapeCourante: null,
    changements: [{ etape: 'revue', raison: 'fournisseur_unique', fournisseur: 'claude' }],
  });
  expect(etat.historique.filter(({ type }) => type === 'revue')).toMatchObject([
    { tentative: 1, revueFournisseurUnique: true, acteur: { genre: 'claude' } },
  ]);
  expect(montage.appelsGh('merge')).toEqual([]);
  expect(sh(montage.distant, 'for-each-ref', 'refs/aid/fusion')).toBe('');
}, 20_000);

test('revérifie les tests d’acceptation et refuse leur altération à l’expiration du délai', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  const controle = vi.spyOn(acceptation, 'verifierAcceptation').mockResolvedValue({
    ok: false,
    points: {},
    fautes: [],
  });
  await montage.tic(2 * minute);
  expect(controle).toHaveBeenCalledWith(expect.objectContaining({ base: montage.base }));
  verifierRefus(montage, 'acceptation');
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('escalade une CI rouge avec la condition ci', async () => {
  const montage = await preparer();
  await entrerEnCi(montage);
  montage.configurer({ ci: 'rouge' });
  await montage.tic(minute);
  verifierRefus(montage, 'ci');
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('escalade en ci_delai à l’échéance de la CI', async () => {
  const montage = await preparer();
  await entrerEnCi(montage);
  await montage.tic(5 * minute - 1);
  etapeEnCours(montage, 'ci');
  await montage.tic(1);
  expect(montage.lire()).toMatchObject({ phase: 'escalade', escalade: { raison: 'ci_delai' } });
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('refuse une tête de PR qui a bougé pendant le délai', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  montage.configurer({ tetePr: montage.ancienneTete });
  await montage.tic(2 * minute);
  verifierRefus(montage, 'tetes');
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('refuse si la protection de base devient non stricte pendant le délai', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  montage.configurer({ protectionStricte: false });
  await montage.tic(2 * minute);
  verifierRefus(montage, 'protection');
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('refuse une base avancée avant la relecture finale', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  const avance = montage.fabriquerBaseConcurrente();
  sh(montage.distant, 'update-ref', 'refs/heads/main', avance);
  await montage.tic(2 * minute);
  verifierRefus(montage, 'base');
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('escalade le refus strict quand la base avance entre la relecture et le merge', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  const avance = montage.fabriquerBaseConcurrente();
  montage.configurer({ avancerAvantMerge: avance });
  const debut = montage.lireJournal().length;
  await montage.tic(2 * minute);
  const journal = montage.lireJournal().slice(debut);
  const fusion = journal.findIndex(({ outil, args }) => outil === 'gh' && args[1] === 'merge');
  expect(fusion).toBeGreaterThan(0);
  expect(journal.slice(0, fusion).some((appel) => estLectureRef(appel, 'refs/heads/main'))).toBe(
    true,
  );
  expect(sh(montage.distant, 'rev-parse', 'refs/heads/main')).toBe(avance);
  verifierRefus(montage, 'base');
  expect(JSON.stringify(montage.lire().escalade)).toContain(
    'base avancée : la branche doit être à jour',
  );
}, 20_000);

test('rend le refus de GitHub textuellement et conserve le sujet', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  montage.configurer({ refus: refusGh });
  await montage.tic(2 * minute);
  expect(montage.appelsGh('merge')).toHaveLength(1);
  verifierRefus(montage, 'github');
  expect(montage.lire().escalade?.constats).toContain(refusGh);
}, 20_000);

test('relit le commit produit et conserve base_ecart dans une boucle mergée', async () => {
  const montage = await preparer();
  const tete = await entrerEnAttente(montage);
  const autreParent = montage.fabriquerBaseConcurrente();
  montage.configurer({ parentInattendu: autreParent });
  await montage.tic(2 * minute);
  expect(sh(montage.distant, 'rev-parse', 'refs/heads/main^1')).toBe(autreParent);
  verifierMerge(montage, 'squash', tete);
  expect(montage.lire()).toMatchObject({ ecart: 'base_ecart' });
}, 20_000);

test('la porte armée retient le merge jusqu’à une confirmation signée', async () => {
  const montage = await preparer({ arme: true });
  const tete = await entrerEnAttente(montage);
  await montage.tic(2 * minute);
  const demandes = montage.db
    .prepare("SELECT id, params FROM pda_demandes WHERE action = 'merge' AND etat = 'ouverte'")
    .all() as Array<{ id: string; params: string }>;
  expect(demandes).toHaveLength(1);
  expect(JSON.parse(demandes[0]!.params)).toMatchObject({ tete, pr: numero, strategie: 'squash' });
  expect(montage.appelsGh('merge')).toEqual([]);
  await montage.confirmer(demandes[0]!.id);
  await montage.tic();
  verifierPreuve(montage, verifierMerge(montage, 'squash', tete), tete);
}, 20_000);

test('la porte relit la tête de PR avant d’exécuter la confirmation signée', async () => {
  const montage = await preparer({ arme: true });
  await entrerEnAttente(montage);
  await montage.tic(2 * minute);
  const demande = montage.db
    .prepare("SELECT id FROM pda_demandes WHERE action = 'merge' AND etat = 'ouverte'")
    .get() as { id: string } | undefined;
  expect(demande).toBeDefined();
  montage.configurer({ tetePr: montage.ancienneTete });
  const debut = montage.lireJournal().length;
  await montage.confirmer(demande!.id);
  expect(
    montage
      .lireJournal()
      .slice(debut)
      .some(
        ({ outil, args }) =>
          outil === 'gh' && args[0] === 'pr' && args[1] === 'view' && args.includes(String(numero)),
      ),
  ).toBe(true);
  expect(
    montage.db.prepare('SELECT resultat FROM pda_demandes WHERE id = ?').get(demande!.id),
  ).toMatchObject({ resultat: 'perimee' });
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('la route HTTP refuse une revendication de l’acteur daemon même avec un principal admin', async () => {
  const montage = await preparer({ prExistante: true });
  const tete = sh(montage.depot, 'rev-parse', 'HEAD');
  montage.configurer({ refus: 'Refus fictif de la PR' });
  const reponse = await montage.requeteMerge({
    strategy: 'merge',
    head: tete,
    acteur: { type: 'daemon', boucleId: 'boucle-fictive', tete },
  });
  expect(reponse.statusCode).toBe(403);
  expect(montage.appelsGh('merge')).toEqual([]);
});

test('la porte interne relit le mode humain au commit du GO malgré le mode effectif preuves', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  const boucle = montage.db.prepare('SELECT id FROM boucles WHERE sujet_id = ?').get(sujet) as {
    id: string;
  };
  expect(sh(montage.depot, 'show', `${montage.goHumain}:agent.yml`)).toContain('livraison: humain');
  expect(montage.lire()).toMatchObject({ livraison: 'preuves' });
  const demander = montage.porte.demander.bind(montage.porte);
  const appel = vi.spyOn(montage.porte, 'demander').mockImplementationOnce(async (...args) => {
    // Met la divergence uniquement à l’entrée de la porte, après les vérifications du mergeur.
    montage.db
      .prepare("UPDATE boucles SET donnees = json_set(donnees, '$.go', ?) WHERE id = ?")
      .run(montage.goHumain, boucle.id);
    return demander(...args);
  });
  await montage.tic(2 * minute);
  expect(appel).toHaveBeenCalledOnce();
  await expect(appel.mock.results[0]?.value).rejects.toMatchObject({
    status: 403,
    message: expect.stringMatching(/humain|mode|GO/i),
  });
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('Arrêter pendant le délai annule le merge même après l’échéance', async () => {
  const montage = await preparer();
  await entrerEnAttente(montage);
  await montage.arreter();
  await montage.tic(3 * minute);
  expect(montage.lire()).toMatchObject({ phase: 'arretee' });
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test('après redémarrage en attente CI, relit tête, base et CI avant de poursuivre', async () => {
  const montage = await preparer();
  await entrerEnCi(montage);
  const debut = montage.lireJournal().length;
  await montage.reprendre();
  await montage.tic(minute);
  etapeEnCours(montage, 'ci');
  const lectures = montage.lireJournal().slice(debut);
  expect(lectures.some((appel) => estLectureRef(appel, `refs/heads/${branche}`))).toBe(true);
  expect(lectures.some((appel) => estLectureRef(appel, 'refs/heads/main'))).toBe(true);
  expect(lectures.some(({ outil, args }) => outil === 'gh' && estRelectureCi(args))).toBe(true);
  expect(lectures.some(({ outil, args }) => outil === 'git' && args.includes('push'))).toBe(false);
  expect(montage.appelsGh('create')).toHaveLength(1);
  expect(montage.appelsGh('merge')).toEqual([]);
  montage.configurer({ ci: 'verte' });
  await montage.tic(minute);
  etapeEnCours(montage, 'attente');
}, 20_000);

test('en mode humain la boucle livrée ne pousse, n’ouvre et ne merge rien', async () => {
  const montage = await preparer({ livraison: 'humain' });
  await montage.livrer();
  await montage.tic(10 * minute);
  expect(montage.lire()).toMatchObject({ phase: 'livraison_prete', etapeCourante: null });
  expect(sh(montage.distant, 'rev-parse', `refs/heads/${branche}`)).toBe(montage.ancienneTete);
  expect(
    montage.lireJournal().some(({ outil, args }) => outil === 'git' && args.includes('push')),
  ).toBe(false);
  expect(montage.appelsGh('create')).toEqual([]);
  expect(montage.appelsGh('merge')).toEqual([]);
}, 20_000);

test.each([
  { raison: 'echelle', detail: { rang: 2, modele: 'modele-choisi-fictif' } },
  { raison: 'quota', detail: {} },
] as const)(
  '73.9 : la boucle livre une preuve aid-preuve/1 après un changement de dev ($raison)',
  async ({ raison, detail }) => {
    const montage = await preparer({ changementDev: raison });
    const tete = await entrerEnAttente(montage);
    await montage.tic(2 * minute);
    verifierMerge(montage, 'squash', tete);

    const corps = sh(montage.distant, 'show', '-s', '--format=%B', 'refs/aid/fusion');
    const bloc = corps.match(/^```aid-preuve\/1\r?\n([\s\S]*?)\r?\n```$/m)?.[1];
    expect(bloc).toBeDefined();
    expect(JSON.parse(bloc!)).toMatchObject({
      head: tete,
      aid: {
        version: 1,
        dev: { fournisseur: 'codex', modele: 'codex-dev-servi-fictif' },
        revue: { fournisseur: 'claude', modele: 'claude-revue-fictive' },
        revueFournisseurUnique: false,
        changements: [
          { etape: 'dev', raison, fournisseur: 'codex', ...detail },
          { etape: 'revue', raison: 'revue_independante', fournisseur: 'claude' },
        ],
      },
    });
  },
  20_000,
);
