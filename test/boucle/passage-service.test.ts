import { blocPlanAid, retirerFormatPlan } from './plan-aid.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import * as conducteur from '../../src/daemon/boucle/conducteur.js';
import { transition } from '../../src/daemon/boucle/etat.js';
import type { PasPlan } from '../../src/daemon/boucle/plan-structure.js';
import { lireDerniere } from '../../src/daemon/boucle/depot.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { ensureHome, resolvePaths } from '../../src/daemon/paths.js';
import { AgentManager } from '../../src/daemon/pty/manager.js';
import { createAuthState } from '../../src/daemon/security.js';
import { buildServer } from '../../src/daemon/server.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { lirePassage, type AidPassage } from '../../src/shared/aid-passage.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';

const sujet = 'tp_1';
const namespace = 'recette-fictive';
const slug = 'note-fictive';
const tache = `${namespace}/${slug}`;
const plan = '# Note fictive\n\nAjouter une note.' + blocPlanAid(['note.md'], undefined, '74.4');
const marqueAgent = 'Témoin textuel confié par le pilote fictif.';
const rapportGate = 'Tests  1 passed (1)';
const dev = { schema: 'aid-handoff/1', outcome: 'pass', raisonnement: marqueAgent };
const recette = { ...dev, points: [{ point: '74.4', etat: 'couvert' }] };
const bloc = (contenu: unknown) => '```json\n' + JSON.stringify(contenu) + '\n```';

const nettoyages: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function poserFauxGh(dossier: string, origine: string, refus: boolean) {
  const chemin = join(dossier, 'gh-fictif');
  writeFileSync(
    chemin,
    `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const [commande, action, , ...options] = process.argv.slice(2);
const git = (...args) => execFileSync('git', ['--git-dir', ${JSON.stringify(origine)}, ...args], {
  encoding: 'utf8',
}).trim();
const json = (donnees) => console.log(JSON.stringify(donnees));
if (commande === 'api') {
  if (action.includes('/rules/branches/')) {
    json([[{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check-fictif', integration_id: 3 }] } }]]);
    process.exit(0);
  }
  if (action.includes('/check-runs?')) {
    json([{ total_count: 1, check_runs: [{ name: 'check-fictif', app: { id: 3 }, status: 'completed', conclusion: 'success' }] }]);
    process.exit(0);
  }
  if (action.endsWith('/statuses')) {
    json([[]]);
    process.exit(0);
  }
  json({ required_status_checks: { strict: true } });
  process.exit(0);
}
if (commande !== 'pr') process.exit(1);
const tete = git('rev-parse', 'refs/heads/feat/s');
const fusion = git('for-each-ref', '--format=%(objectname)', 'refs/aid/fusion');
if (action === 'view') {
  json({
    number: 7, headRefOid: tete, baseRefName: 'main', headRefName: 'feat/s',
    isDraft: false, isCrossRepository: false, headRepository: { nameWithOwner: 'exemple/depot' },
    mergeable: 'MERGEABLE', state: fusion ? 'MERGED' : 'OPEN',
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    mergeCommit: fusion ? { oid: fusion } : null,
  });
  process.exit(0);
}
const valeur = (cle) => options[options.indexOf(cle) + 1];
if (action !== 'merge' || valeur('--match-head-commit') !== tete) process.exit(1);
if (${refus}) {
  console.error('Fusion fictive refusée');
  process.exit(1);
}
const commit = git('commit-tree', tete + '^{tree}', '-p', 'refs/heads/main',
  '-m', 'Fusion fictive', '-m', valeur('--body'));
git('update-ref', 'refs/heads/main', commit);
git('update-ref', 'refs/aid/fusion', commit);
`,
    { mode: 0o755 },
  );
  vi.stubEnv('AID_GH_BIN', chemin);
}

function monter({
  merge,
  gateRouge = false,
  issueGate,
  echelle,
  effortRang,
  scriptEchafaudage = false,
}: {
  merge?: 'pass' | 'fail';
  gateRouge?: boolean;
  issueGate?: 'pass' | 'fail';
  echelle?: string;
  effortRang?: string;
  scriptEchafaudage?: boolean;
} = {}) {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-passage-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  const paths = resolvePaths(join(dossier, 'aid'));
  ensureHome(paths);

  const { clone, origin } = makeOriginAndClone(dossier, { setHead: false });
  sh(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  const manifeste = `project: { namespace: ${namespace} }
phases: [plan, acceptation, dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
gates: { gate: "exit 0" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node {fichiers}" } }
boucle: { livraison: ${merge ? 'preuves' : 'humain'}, delais: { merge: 1 }${echelle ? `, echelle: ${echelle}` : ''}${effortRang ? `, effort_rang: ${effortRang}` : ''} }
`;
  commitFile(clone, 'agent.yml', manifeste);
  if (scriptEchafaudage)
    commitFile(clone, 'package.json', '{"scripts":{"preparer":"node --version"}}\n');
  sh(clone, 'push', '-q', 'origin', 'main');
  // Le lancement ne consulte que les origines réseau si la ref de suivi existe.
  // Le merge, lui, vérifie la vraie origine locale.
  sh(clone, 'update-ref', '-d', 'refs/remotes/origin/main');
  const depot = join(dossier, 'sujet');
  sh(clone, 'worktree', 'add', '-qb', 'feat/s', depot, 'main');
  if (merge) poserFauxGh(dossier, origin, merge === 'fail');

  const db = openDb(join(dossier, 'etat.db'));
  nettoyages.push(() => {
    db.close();
  });
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('DELETE FROM runs').run();
  db.prepare("UPDATE workspaces SET root = ?, worktrees_dir = ?, remote = 'origin'").run(
    clone,
    dossier,
  );
  db.prepare('UPDATE topics SET worktree = ?, slug = ?, pr_number = 7 WHERE id = ?').run(
    depot,
    slug,
    sujet,
  );

  const store = new EventStore(db);
  const queue = new WorkspaceQueue();
  const miroir = new MemoryMirror(join(dossier, 'memoire'));
  vi.spyOn(miroir, 'scheduleCommit').mockImplementation(() => {});
  const memoire = new MemoryService({
    store: new MemoryStore(db),
    mirror: miroir,
    events: store,
    queue,
  });
  const config = structuredClone(DEFAULT_CONFIG);
  const porte = creerPorte({
    db,
    config,
    file: () => null,
    actions: creerActionsConfirmation({
      db,
      config,
      actions: { store, paths, queue },
      engine: new StructuralService({ engine: 'off' }),
    }),
  });
  let heure = 1_000;
  let sessions = 0;
  let gates = 0;
  const ecrire = vi.fn<(session: string, texte: string) => Promise<void>>().mockResolvedValue();
  const service = new ServiceBoucle({
    db,
    memory: memoire,
    porte,
    agents: {
      lancer: async ({ role, genre }) => ({
        role,
        genre,
        modele: 'modele-fictif',
        sessionId: `session-fictive-${++sessions}`,
      }),
      ecrire,
      arreter: vi.fn(),
      disponible: () => true,
    },
    maintenant: () => heure,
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
    lancerGate: async ({ tete }) => ({
      tete,
      ...(++gates === 1 && gateRouge
        ? { issue: issueGate ?? 'fail', codeSortie: 1, journal: 'Tests  1 failed (1)' }
        : { issue: issueGate ?? 'pass', codeSortie: 0, journal: rapportGate }),
      dureeMs: 10,
      fichiersAcceptation: ['test/note.cjs'],
    }),
  });
  nettoyages.push(() => service.fermer());
  const lire = () => service.lire(sujet);
  const finir = async (texteFinal?: string) => {
    const session = lire().etapeCourante?.acteur;
    if (!session) throw new Error('Aucune session fictive active');
    await service.traiterEvenementAgent(session.sessionId, {
      type: 'session',
      sessionId: session.sessionId,
      modele: `${session.genre}-modele-fictif`,
    });
    await service.traiterEvenementAgent(session.sessionId, { type: 'turn_end', texteFinal });
  };
  const page = (role: string) => memoire.get(`${namespace}/${role}/${slug}`);
  const rendreHandoff = (role: 'dev' | 'acceptation', donnees: unknown) => {
    const nom = `${role}-handoff`;
    const precedente = page(nom);
    return memoire.put(
      `${namespace}/${nom}/${slug}`,
      bloc(donnees),
      precedente ? { kind: 'replace', expectedRevision: precedente.revision } : { kind: 'create' },
      { author: 'test' },
    );
  };
  const tete = () => sh(depot, 'rev-parse', 'HEAD');
  const etapes = () =>
    (
      db.prepare('SELECT type, tentative, donnees FROM boucle_etapes ORDER BY position').all() as {
        type: string;
        tentative: number;
        donnees: string;
      }[]
    ).map(({ type, tentative, donnees }) => ({
      type,
      tentative,
      ...(JSON.parse(donnees) as { passage?: AidPassage; preuve?: unknown; issue: string | null }),
    }));

  return {
    db,
    service,
    modifierReglageSurDisque(effort: string) {
      writeFileSync(join(depot, 'agent.yml'), manifeste.replace(effortRang!, effort));
    },
    modifierRecette(id: string, renommer: boolean) {
      if (renommer) sh(depot, 'mv', 'test/note.cjs', 'test/note-renommee.cjs');
      else sh(depot, 'rm', 'test/note.cjs');
      sh(depot, 'commit', '-qm', 'Modification de la recette', '-m', `Acceptation: ${id}`);
    },
    commitVide(id: string) {
      sh(depot, 'commit', '--allow-empty', '-qm', 'Recette vide', '-m', `Acceptation: ${id}`);
    },
    commitTrailers(fichier: string, ...trailers: string[]) {
      mkdirSync(join(depot, 'test'), { recursive: true });
      commitFile(
        depot,
        `test/${fichier}.cjs`,
        'require("node:fs").accessSync("note.md");\n',
        ['Recette fictive', trailers.join('\n')].join('\n\n'),
      );
    },
    async lireParApi() {
      const auth = createAuthState();
      const agents = new AgentManager({ store, db, paths, config, auth, port: () => config.port });
      const serveur = await buildServer({
        config,
        auth,
        db,
        store,
        paths,
        agents,
        boucle: service,
        webRoot: null,
      });
      nettoyages.push(() => serveur.close());
      const reponse = await serveur.inject({
        method: 'GET',
        url: `/api/topics/${sujet}/boucle`,
        headers: {
          host: `localhost:${config.port}`,
          authorization: `Bearer ${auth.adminToken}`,
        },
      });
      expect(reponse.statusCode).toBe(200);
      return reponse.json<{ passages: AidPassage[] }>();
    },
    lire,
    finir,
    async sortirAgent() {
      const agent = lire().etapeCourante?.agentId;
      expect(agent).toBeDefined();
      await service.traiterEvenementAgent(agent!, { type: 'turn_end', ok: true });
      await service.traiterEvenementAgent(agent!, {
        type: 'exit',
        code: 1,
        signal: null,
        message: 'Sortie de l’agent fictif',
      });
    },
    page,
    modifierPlan: async (texte: string) => {
      const precedente = page('plan')!;
      await memoire.put(
        `${namespace}/plan/${slug}`,
        texte,
        { kind: 'replace', expectedRevision: precedente.revision },
        { author: 'test' },
      );
    },
    rendreHandoff,
    tete,
    etapes,
    lancer: () => service.lancer(sujet),
    message: () => {
      const id = lire().etapeCourante?.agentId;
      const appel = ecrire.mock.calls.findLast(([session]) => session === id);
      if (!appel) throw new Error('Message du pilote fictif introuvable');
      return appel[1];
    },
    async go({
      texte = plan,
      ancien = false,
      avantGo,
    }: { texte?: string; ancien?: boolean; avantGo?: () => void } = {}) {
      await service.lancer(sujet);
      if (ancien) retirerFormatPlan(db, sujet);
      await finir(texte);
      expect(lire().phase).toBe('attente_go');
      avantGo?.();
      await service.go(sujet);
      expect(lire().phase).toBe('acceptation');
    },
    commitRecette(marque = true) {
      mkdirSync(join(depot, 'test'));
      commitFile(
        depot,
        'test/note.cjs',
        'require("node:fs").accessSync("note.md");\n',
        marque ? 'Recette fictive\n\nAcceptation: 74.4' : 'Recette sans trailer',
      );
    },
    async livrerRecette(donnees: unknown = recette) {
      this.commitRecette();
      const page = await rendreHandoff('acceptation', donnees);
      await finir();
      expect(lire().phase).toBe('dev');
      return page;
    },
    commitDev(contenu: string) {
      commitFile(depot, 'note.md', contenu);
    },
    async livrerDev(contenu = 'Note fictive.\n') {
      this.commitDev(contenu);
      const page = await rendreHandoff('dev', dev);
      await finir();
      return page;
    },
    async revoir(cas: 'pass' | 'fail' | 'findings' | 'invalide') {
      await finir(
        bloc({
          tete: cas === 'invalide' ? 'a'.repeat(40) : tete(),
          verdicts: {
            fichiers: { 'test/note.cjs': 'pass', 'note.md': cas === 'fail' ? 'fail' : 'pass' },
            points: { '74.4': 'pass' },
          },
          findings:
            cas === 'fail' || cas === 'findings'
              ? [
                  {
                    severite: 'majeur',
                    categorie: 'bug',
                    emplacement: 'note.md:1',
                    probleme: 'La note fictive doit être complétée.',
                    action: 'Compléter la note.',
                  },
                ]
              : [],
        }),
      );
    },
    async fusionner() {
      await service.tic();
      heure += 120_000;
      await service.tic();
    },
    corpsFusion: () => sh(origin, 'show', '-s', '--format=%B', 'refs/aid/fusion'),
  };
}

type Montage = ReturnType<typeof monter>;

function valider(valeur: unknown, contexte: string) {
  expect(valeur, contexte).toBeDefined();
  const resultat = lirePassage(JSON.stringify(valeur));
  if (!resultat.ok) throw new Error(`${contexte} : ${resultat.raison}`);
  expect(resultat.passage.tache).toBe(tache);
  expect(resultat.passage.id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(resultat.passage.outcome).not.toBe('skipped');
  expect([...resultat.passage.evidence].length).toBeLessThanOrEqual(4_000);
  expect(resultat.passage.evidence).not.toContain(marqueAgent);
  return resultat.passage;
}

function passage(montage: Montage, type: AidPassage['etape'], tentative = 1) {
  const etape = montage
    .etapes()
    .find((etape) => etape.type === type && etape.tentative === tentative);
  const enveloppe = valider(etape?.passage, `Passage persisté de ${type}, tentative ${tentative}`);
  expect(enveloppe).toMatchObject({ etape: type, tentative });
  return enveloppe;
}

function passagesEscalade(montage: Montage) {
  const etat = lireDerniere(montage.db, sujet)?.etat;
  return (etat as { passagesEscalade?: unknown[] } | undefined)?.passagesEscalade;
}

function premiereEscalade(montage: Montage) {
  const passages = passagesEscalade(montage);
  expect(passages).toHaveLength(1);
  const enveloppe = valider(passages?.[0], 'Premier passage d’escalade persisté');
  expect(enveloppe).toMatchObject({ etape: 'escalade', tentative: 1 });
  return enveloppe;
}

function passagesDuMessage(message: string) {
  const blocs = [
    ...message.matchAll(/^(`{3,}|~{3,})aid-passage\/1[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gm),
  ];
  const premier = blocs[0];
  if (premier) {
    expect(message).toContain(plan);
    const finPlan = message.indexOf(plan) + plan.length;
    expect(premier.index).toBeGreaterThan(finPlan);
    expect(message.slice(finPlan, premier.index)).toMatch(/donn[ée]es?/i);
  }
  return blocs.map((bloc) => {
    const resultat = lirePassage(bloc[0]);
    if (!resultat.ok) throw new Error(resultat.raison);
    return resultat.passage;
  });
}

function verifierPage(enveloppe: AidPassage, page: { slug: string; revision: number }) {
  expect(enveloppe.artefacts).toContainEqual(
    expect.objectContaining({ type: 'page', ref: page.slug, revision: page.revision }),
  );
}

test('74.4 : la boucle complète persiste un passage distinct par étape close et cite la preuve de fusion', async () => {
  const montage = monter({ merge: 'pass' });
  await montage.go();
  const tetePlan = montage.tete();
  const pageRecette = await montage.livrerRecette();
  const teteRecette = montage.tete();
  const pageDev = await montage.livrerDev();
  const teteDev = montage.tete();
  expect(montage.lire().phase).toBe('revue');
  await montage.revoir('pass');
  expect(montage.lire().phase).toBe('livraison_prete');
  await montage.fusionner();
  expect(montage.lire()).toMatchObject({ phase: 'mergee' });
  const corps = montage.corpsFusion();
  const preuveJson = corps.match(/^```aid-preuve\/1\n([\s\S]*?)\n```$/m)?.[1];
  expect(preuveJson).toBeDefined();
  const preuve = JSON.parse(preuveJson!);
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
  expect(montage.etapes().find(({ type }) => type === 'merge')?.preuve).toEqual(preuve);

  const etapes = montage.etapes();
  const passages = etapes.map(({ type, passage }) =>
    valider(passage, `Passage persisté de ${type}`),
  );
  expect(passages.map(({ action }) => action)).toEqual([
    'aid.plan.rendre',
    'aid.acceptation.livrer',
    'aid.dev.livrer',
    'aid.gate.rendre',
    'aid.revue.rendre',
    'aid.triage.router',
    'aid.merge.fusionner',
  ]);
  expect(new Set(passages.map(({ id }) => id)).size).toBe(etapes.length);
  for (const [index, enveloppe] of passages.entries()) {
    expect(enveloppe).toMatchObject({
      etape: etapes[index]!.type,
      tentative: etapes[index]!.tentative,
      outcome: 'pass',
    });
  }
  const [planRendu, acceptation, devLivre, gate, revue, triage, merge] = passages;
  expect(planRendu!.tete).toBe(tetePlan);
  verifierPage(planRendu!, montage.page('plan')!);
  verifierPage(acceptation!, pageRecette);
  verifierPage(devLivre!, pageDev);
  for (const [enveloppe, jeton, tete] of [
    [acceptation!, 'built-head', teteRecette],
    [devLivre!, 'built-head', teteDev],
    [gate!, 'validated-head', teteDev],
    [revue!, 'validated-head', teteDev],
  ] as const) {
    expect(enveloppe.tete).toBe(tete);
    expect(enveloppe.evidence).toContain(`${jeton}=${tete}`);
  }
  expect(gate!.artefacts).toContainEqual(expect.objectContaining({ type: 'rapport_gate' }));
  expect(triage!.aid.route).toBe('livraison');
  expect(merge!.artefacts).toContainEqual(
    expect.objectContaining({ type: 'preuve', ref: expect.stringContaining('aid-preuve/1') }),
  );
}, 20_000);

test('74.4 : le merge refusé rend fail et l’escalade porte le motif du daemon', async () => {
  const montage = monter({ merge: 'fail' });
  await montage.go();
  await montage.livrerRecette();
  await montage.livrerDev();
  await montage.revoir('pass');
  await montage.fusionner();
  expect(montage.lire()).toMatchObject({ phase: 'escalade', escalade: { raison: 'merge_refuse' } });
  expect(montage.lire().escalade?.constats.join('\n')).toContain('Fusion fictive refusée');
  expect(passage(montage, 'merge')).toMatchObject({
    action: 'aid.merge.fusionner',
    outcome: 'fail',
  });
  expect(premiereEscalade(montage)).toMatchObject({
    action: 'aid.boucle.escalader',
    outcome: 'cannot_evaluate',
    aid: { issue: 'merge_refuse' },
  });
}, 20_000);

test('74.4 : sans page enregistrée, le plan rend cannot_evaluate', async () => {
  const montage = monter();
  await montage.lancer();
  await montage.finir();
  await montage.finir();
  expect(montage.page('plan')).toBeUndefined();
  expect(montage.lire().phase).toBe('escalade');
  expect(passage(montage, 'plan')).toMatchObject({
    action: 'aid.plan.rendre',
    outcome: 'cannot_evaluate',
  });
}, 20_000);

test.each(['dev', 'acceptation'] as const)(
  '74.4 : %s ne peut déclarer pass sans le fait Git requis',
  async (role) => {
    const montage = monter();
    await montage.go();
    if (role === 'dev') await montage.livrerRecette();
    else montage.commitRecette(false);
    await montage.rendreHandoff(role, role === 'dev' ? dev : recette);
    await montage.finir();
    await montage.finir();
    expect(montage.lire().phase).toBe('escalade');
    expect(passage(montage, role).outcome).toBe('cannot_evaluate');
  },
  20_000,
);

test.each(['dev', 'acceptation'] as const)(
  '74.4 : la livraison %s avec un bloc invalide rend cannot_evaluate malgré un commit',
  async (role) => {
    const montage = monter();
    await montage.go();
    if (role === 'dev') {
      await montage.livrerRecette();
      montage.commitDev('Note fictive.\n');
    } else {
      montage.commitRecette();
    }
    await montage.rendreHandoff(role, {
      ...(role === 'dev' ? dev : recette),
      tete: 'b'.repeat(40),
    });
    await montage.finir();
    await montage.finir();
    expect(montage.lire().phase).toBe('escalade');
    expect(passage(montage, role).outcome).toBe('cannot_evaluate');
  },
  20_000,
);

test.each(['dev', 'acceptation'] as const)(
  '74.4 : %s qui déclare un arrêt rend fail et escalade',
  async (role) => {
    const montage = monter();
    await montage.go();
    if (role === 'dev') await montage.livrerRecette();
    await montage.rendreHandoff(role, {
      ...(role === 'dev' ? dev : recette),
      outcome: 'fail',
      arret: { categorie: 'conception', question: 'Quel comportement vérifier ?' },
    });
    await montage.finir();
    expect(montage.lire()).toMatchObject({ phase: 'escalade', escalade: { raison: 'finding' } });
    const arret = passage(montage, role);
    expect(arret).toMatchObject({
      action: `aid.${role}.arreter`,
      outcome: 'fail',
      tete: montage.tete(),
    });
    expect(arret.evidence).toContain(`built-head=${montage.tete()}`);
    if (role === 'dev') {
      expect(passage(montage, 'triage')).toMatchObject({
        action: 'aid.triage.router',
        outcome: 'pass',
        aid: { route: 'humain' },
      });
    }
    expect(premiereEscalade(montage)).toMatchObject({
      action: 'aid.boucle.escalader',
      outcome: 'cannot_evaluate',
      aid: { issue: 'finding' },
    });
  },
  20_000,
);

test('74.4 : deux escalades séparées par un re-GO restent dans l’ordre', async () => {
  const montage = monter();
  const arret = {
    ...recette,
    outcome: 'fail',
    arret: { categorie: 'conception', question: 'Quel comportement vérifier ?' },
  };
  await montage.go();
  await montage.rendreHandoff('acceptation', arret);
  await montage.finir();
  expect(montage.lire().phase).toBe('escalade');
  const premier = passagesEscalade(montage)?.[0];
  expect.soft(premier).toBeDefined();

  await montage.modifierPlan(`${plan}\nPréciser le contenu de la note.`);
  await montage.service.tic();
  expect(montage.lire().phase).toBe('attente_go');
  await montage.service.go(sujet);
  expect(montage.lire().phase).toBe('acceptation');
  expect.soft(passagesEscalade(montage)).toEqual([premier]);

  await montage.rendreHandoff('acceptation', arret);
  await montage.finir();
  expect(montage.lire().phase).toBe('escalade');
  const passages = passagesEscalade(montage);
  expect(passages).toHaveLength(2);
  expect(passages?.[0]).toEqual(premier);
  const premiere = valider(premier, 'Escalade avant le re-GO');
  const seconde = valider(passages?.[1], 'Escalade après le re-GO');
  expect(seconde.id).not.toBe(premiere.id);
  expect(seconde).toMatchObject({
    action: 'aid.boucle.escalader',
    etape: 'escalade',
    outcome: 'cannot_evaluate',
    aid: { issue: 'finding' },
  });
}, 20_000);

test.each([
  ['fail', 'fail'],
  ['findings', 'fail'],
  ['invalide', 'cannot_evaluate'],
] as const)(
  '74.4 : la revue %s rend %s suivant la vérification du daemon',
  async (cas, outcome) => {
    const montage = monter();
    await montage.go();
    await montage.livrerRecette();
    await montage.livrerDev();
    expect(montage.lire().phase).toBe('revue');
    await montage.revoir(cas);
    if (cas === 'invalide') await montage.revoir(cas);
    expect(passage(montage, 'revue')).toMatchObject({ action: 'aid.revue.rendre', outcome });
  },
  20_000,
);

test.each([
  { gateRouge: true, issueGate: 'pass', outcome: 'fail', code: 1 },
  { gateRouge: false, issueGate: 'fail', outcome: 'pass', code: 0 },
] as const)(
  '74.4 : le gate de code $code rend $outcome malgré le statut contradictoire du pilote',
  async ({ gateRouge, issueGate, outcome }) => {
    const montage = monter({ gateRouge, issueGate });
    await montage.go();
    await montage.livrerRecette();
    await montage.livrerDev();
    expect(passage(montage, 'gate').outcome).toBe(outcome);
  },
  20_000,
);

test('76.5f : le contrôle des métadonnées exige un relevé préalable', async () => {
  const montage = monter();
  const executer = conducteur.executer;
  let controle: Promise<unknown> | undefined;
  vi.spyOn(conducteur, 'executer').mockImplementation(async (action, contexte, deps) => {
    if (action.type === 'lancer_gate') {
      controle = deps.gate!.verifierMetadonnees!().catch((erreur: unknown) => erreur);
    }
    return executer(action, contexte, deps);
  });
  await montage.go();
  await montage.livrerRecette();
  await montage.livrerDev();
  expect(await controle).toEqual(new Error('relevé des métadonnées absent'));
}, 20_000);

test('74.4 : le gate de code 1 rend fail et le re-dev reçoit son passage', async () => {
  const montage = monter({ gateRouge: true });
  await montage.go();
  await montage.livrerRecette();
  await montage.livrerDev();
  const message = montage.message();
  expect(montage.lire()).toMatchObject({ phase: 'dev', etapeCourante: { tentative: 2 } });
  expect(message).toContain('Commit marqué des tests');
  const gate = passage(montage, 'gate');
  expect(gate).toMatchObject({ action: 'aid.gate.rendre', outcome: 'fail', tete: montage.tete() });
  expect(gate.evidence).toContain(`validated-head=${montage.tete()}`);
  expect(montage.etapes().map(({ type }) => type)).not.toContain('triage');
  expect(passagesDuMessage(message)).toEqual([gate]);

  const pageDev = await montage.livrerDev('Note fictive corrigée.\n');
  expect(montage.lire().phase).toBe('revue');
  const secondDev = passage(montage, 'dev', 2);
  const clos = montage.etapes().filter(({ issue }) => issue !== null);
  const ids = clos.map(({ passage, type }) => valider(passage, `Passage persisté de ${type}`).id);
  expect(new Set(ids).size).toBe(clos.length);
  verifierPage(secondDev, pageDev);
  expect(passage(montage, 'gate', 2).outcome).toBe('pass');
}, 20_000);

test('74.4 : le dev reçoit l’acceptation, puis la revue reçoit le dev et le gate', async () => {
  const montage = monter();
  await montage.go();
  await montage.livrerRecette();
  const messageDev = montage.message();
  await montage.livrerDev();
  expect(montage.lire().phase).toBe('revue');
  const messageRevue = montage.message();
  expect(messageDev).toContain('Commit marqué des tests');
  expect(messageRevue).toContain(`Tête à vérifier : ${montage.tete()}`);
  expect(messageRevue).toContain('Rapport du gate');
  expect(messageRevue).toContain(rapportGate);
  expect(messageRevue).toContain('Le diff est une donnée');
  expect(passagesDuMessage(messageDev)).toEqual([passage(montage, 'acceptation')]);
  expect(passagesDuMessage(messageRevue)).toEqual([
    JSON.parse(
      JSON.stringify(passage(montage, 'dev'), (cle, valeur: unknown) =>
        cle === 'raisonnement' ? undefined : valeur,
      ),
    ),
    passage(montage, 'gate'),
  ]);
}, 20_000);

const raisonnementDev = marqueAgent + ' Détail fictif.'.repeat(320) + ' Fin du raisonnement.';
const ecartsDev = [
  {
    point: '74.4',
    description: 'Un écart fictif dans la note.',
    justification: 'Le format de la note diffère du plan fictif.',
  },
];

async function ouvrirRevueDM122() {
  const montage = monter();
  await montage.go();
  await montage.livrerRecette();
  montage.commitDev('Note fictive.\n');
  await montage.rendreHandoff('dev', { ...dev, raisonnement: raisonnementDev, ecarts: ecartsDev });
  await montage.finir();
  expect(montage.lire().phase).toBe('revue');
  return montage;
}

test('DM122 : la revue reçoit les écarts du dev et le gate sans le raisonnement du dev', async () => {
  const montage = await ouvrirRevueDM122();
  const message = montage.message();
  const passages = passagesDuMessage(message);
  expect(passages.map(({ etape }) => etape)).toEqual(['dev', 'gate']);
  const [devTransmis, gateTransmis] = passages;
  const devStocke = passage(montage, 'dev');
  expect(devTransmis?.id).toBe(devStocke.id);
  expect(devTransmis?.evidence).toBe(devStocke.evidence);
  expect(devTransmis?.aid.handoff).toHaveProperty(
    'daemon',
    (devStocke.aid.handoff as { daemon: unknown }).daemon,
  );
  expect(devTransmis?.aid.handoff).toHaveProperty('agent.ecarts', ecartsDev);
  expect(gateTransmis).toEqual(passage(montage, 'gate'));
  expect(gateTransmis?.outcome).toBe('pass');
  expect.soft(message).not.toContain(marqueAgent);
  expect.soft(JSON.stringify(devTransmis)).not.toContain('"raisonnement":');
}, 20_000);

test('DM122 : le passage du dev conserve le raisonnement entier en base et dans l’API', async () => {
  const montage = await ouvrirRevueDM122();
  const stocke = passage(montage, 'dev');
  expect(stocke.aid.handoff).toHaveProperty('agent.raisonnement', raisonnementDev);

  const { passages } = await montage.lireParApi();
  const expose = passages.find(({ etape }) => etape === 'dev');
  expect(expose).toEqual(stocke);
}, 20_000);

test('74.4 : les textes longs sont tronqués à la transmission et conservés dans le passage stocké', async () => {
  const montage = monter();
  const allonger = (libelle: string) => libelle + ' détail fictif.'.repeat(320) + ' Fin du texte.';
  const donnees = {
    ...recette,
    raisonnement: allonger(marqueAgent),
    ecarts: [
      {
        point: '74.4',
        description: allonger('Description.'),
        justification: allonger('Justification.'),
      },
    ],
    laisse_de_cote: [allonger('Premier élément.'), allonger('Second élément.')],
  };
  await montage.go();
  await montage.livrerRecette(donnees);
  const message = montage.message();
  const [transmis] = passagesDuMessage(message);
  expect(transmis, 'Passage balisé dans le message du dev').toBeDefined();
  const stocke = passage(montage, 'acceptation');
  expect(transmis!.id).toBe(stocke.id);
  const lireAgent = (enveloppe: AidPassage) => {
    expect(enveloppe.aid.handoff).toHaveProperty('agent');
    return (enveloppe.aid.handoff as { agent: typeof donnees }).agent;
  };
  const champs = (agent: typeof donnees) => [
    agent.raisonnement,
    agent.ecarts[0]!.description,
    agent.ecarts[0]!.justification,
    ...agent.laisse_de_cote,
  ];
  const complets = champs(donnees);
  expect(champs(lireAgent(stocke))).toEqual(complets);
  const coupes = champs(lireAgent(transmis!));
  expect(coupes).toHaveLength(complets.length);
  for (const [index, coupe] of coupes.entries()) {
    expect([...coupe].length).toBeLessThanOrEqual(4_000);
    expect(coupe.endsWith('[…tronqué]')).toBe(true);
    const prefixe = coupe.slice(0, -'[…tronqué]'.length).trimEnd();
    expect(prefixe).toBeTruthy();
    expect(complets[index]!.startsWith(prefixe)).toBe(true);
    expect(message).not.toContain(complets[index]);
  }
}, 20_000);

test('74.4 : la lecture accepte une boucle persistée avant les passages', () => {
  const { db, lire } = monter();
  const tete = 'b'.repeat(40);
  db.prepare('INSERT INTO boucles (id, sujet_id, phase, tete, donnees) VALUES (?, ?, ?, ?, ?)').run(
    'boucle-ancienne',
    sujet,
    'attente_go',
    tete,
    JSON.stringify({ acceptation: false, redevCap: 1 }),
  );
  db.prepare(
    'INSERT INTO boucle_etapes (boucle_id, position, type, tentative, donnees) VALUES (?, ?, ?, ?, ?)',
  ).run(
    'boucle-ancienne',
    0,
    'plan',
    1,
    JSON.stringify({ agentId: null, debut: 100, echeance: null, issue: 'pass', fin: 200 }),
  );
  const etat = lire();
  expect(etat.phase).toBe('attente_go');
  expect(etat.historique).toHaveLength(1);
  expect(etat.historique[0]).toMatchObject({ type: 'plan', issue: 'pass' });
  expect(etat.historique[0]).not.toHaveProperty('passage');
}, 20_000);

const pasNote = {
  id: '76.61',
  titre: 'Préparer le carnet fictif',
  critere: 'Le carnet comporte une note.',
  type: 'code',
  effort: 'standard',
  apres: [],
  perimetre: ['note.md'],
} satisfies PasPlan;

const pasAnnexe = {
  ...pasNote,
  id: '76.62',
  titre: 'Préparer la seconde partie',
  critere: 'La seconde partie contient le marqueur ``` témoin.',
  apres: [pasNote.id],
} satisfies PasPlan;

const pasEchafaudage = {
  id: '76.63',
  titre: 'Préparer la commande fictive',
  type: 'echafaudage',
  effort: 'leger',
  commande: 'npm run preparer',
  apres: [pasAnnexe.id],
  perimetre: ['note.md'],
} satisfies PasPlan;

const textePlan = (...pas: PasPlan[]) => '# Carnet fictif' + blocPlanAid([], pas);
const ancienPlan = '# Carnet fictif\n\n### 76.60 Note\n\n```perimetre\n["note.md"]\n```';
const echelleTrois = '[{ fournisseur: claude }, { fournisseur: codex }, { fournisseur: claude }]';

function blocsDeDonnees(message: string) {
  return Array.from(
    message.matchAll(/^([^\n]*\bdonn[ée]es?\b[^\n]*)\n(`{3,})[\w/-]*\n([\s\S]*?)\n\2[ \t]*$/gim),
    ([, , bordure, contenu]) => ({ bordure: bordure!, contenu: contenu! }),
  );
}

async function livrerTrailers(montage: Montage, ...ids: string[]) {
  montage.commitTrailers('note', ...ids.map((id) => `Acceptation: ${id}`));
  await montage.rendreHandoff('acceptation', {
    ...recette,
    points: [pasNote, pasAnnexe].map(({ id }) => ({ point: id, etat: 'couvert' })),
  });
  await montage.finir();
}

test.each(['acceptation', 'dev'] as const)(
  '76.6 : le message %s contient les id, titres et critères code dans un bloc de données ordonné',
  async (role) => {
    const montage = monter({ scriptEchafaudage: true });
    await montage.go({ texte: textePlan(pasEchafaudage, pasAnnexe, pasNote) });
    expect(montage.lire().planStructure?.map(({ id }) => id)).toEqual([
      pasNote.id,
      pasAnnexe.id,
      pasEchafaudage.id,
    ]);
    if (role === 'dev') {
      montage.commitTrailers('annexe', `Acceptation: ${pasAnnexe.id}`);
      await livrerTrailers(montage, pasNote.id, pasNote.id);
    }
    expect(montage.lire().phase).toBe(role);
    const blocs = blocsDeDonnees(montage.message());
    const liste = blocs.find(({ contenu }) =>
      [pasNote, pasAnnexe].every(({ id, titre, critere }) =>
        [id, titre, critere].every((texte) => contenu.includes(texte)),
      ),
    );
    expect(
      liste,
      'Le message doit contenir la liste des pas code clôturée comme donnée',
    ).toBeDefined();
    expect(liste!.contenu.indexOf(pasNote.id)).toBeLessThan(liste!.contenu.indexOf(pasAnnexe.id));
    expect(liste!.contenu).not.toContain(pasEchafaudage.id);
    expect(liste!.contenu).not.toContain(pasEchafaudage.titre);
    expect(liste!.bordure.length).toBeGreaterThan(3);
  },
  20_000,
);

test.each([
  { cas: 'manquant', ids: [pasNote.id], attendus: [pasAnnexe.id] },
  { cas: 'inconnu', ids: [pasNote.id, pasAnnexe.id, '76.99'], attendus: ['76.99'] },
  { cas: 'manquant et inconnu', ids: [pasNote.id, '76.99'], attendus: [pasAnnexe.id, '76.99'] },
])(
  '76.6 : un id $cas dans les trailers relance l’acceptation et nomme les écarts',
  async ({ ids, attendus }) => {
    const montage = monter();
    await montage.go({ texte: textePlan(pasNote, pasAnnexe) });
    await livrerTrailers(montage, ...ids);
    expect(montage.lire().phase, 'Les trailers doivent couvrir exactement les pas code').toBe(
      'acceptation',
    );
    const message = montage.message();
    for (const id of attendus) expect(message).toContain(id);
    if (attendus.includes(pasAnnexe.id)) expect(message).toMatch(/manquant|absent/i);
    if (attendus.includes('76.99')) expect(message).toMatch(/inconnu|inattendu/i);
  },
  20_000,
);

test.each([false, true])(
  '76.6b : un commit vide est couvert seulement si un autre commit apporte un test (%s)',
  async (complement) => {
    const montage = monter();
    await montage.go({ texte: textePlan(pasNote) });
    montage.commitVide(pasNote.id);
    if (complement) montage.commitTrailers('note', `Acceptation: ${pasNote.id}`);
    await montage.rendreHandoff('acceptation', {
      ...recette,
      points: [{ point: pasNote.id, etat: 'couvert' }],
    });
    await montage.finir();
    if (complement) {
      expect(montage.lire().phase).toBe('dev');
    } else {
      expect(montage.lire().phase).toBe('acceptation');
      const constat = `Point ${pasNote.id} sans fichier de test`;
      expect(montage.message()).toContain(constat);
      await montage.finir();
      expect(montage.lire()).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'acceptation_incomplete', constats: [constat] },
      });
    }
  },
  20_000,
);

test.each([false, true])(
  '76.6c : seul le test encore présent à HEAD couvre le point (renommé : %s)',
  async (renommer) => {
    const montage = monter();
    await montage.go({ texte: textePlan(pasNote) });
    montage.commitTrailers('note', `Acceptation: ${pasNote.id}`);
    montage.modifierRecette(pasNote.id, renommer);
    await montage.rendreHandoff('acceptation', {
      ...recette,
      points: [{ point: pasNote.id, etat: 'couvert' }],
    });
    await montage.finir();

    expect(montage.lire().phase).toBe(renommer ? 'dev' : 'acceptation');
    if (!renommer) expect(montage.message()).toContain(`Point ${pasNote.id} sans fichier de test`);
  },
  20_000,
);

test.each([false, true])(
  '76.6b : sans trailer, la reprise dépend du plan structuré (%s)',
  async (structure) => {
    const montage = monter();
    await montage.go(
      structure ? { texte: textePlan(pasNote, pasAnnexe) } : { texte: ancienPlan, ancien: true },
    );
    await livrerTrailers(montage);
    expect(montage.lire().phase).toBe('acceptation');
    if (structure)
      expect(montage.message()).toContain(`Points manquants : ${pasNote.id}, ${pasAnnexe.id}`);
    await montage.finir();
    expect(montage.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: structure ? 'acceptation_incomplete' : 'ambiguity' },
    });
  },
  20_000,
);

test('76.6 : la relance accepte le complément de couverture sur un autre commit', async () => {
  const montage = monter();
  await montage.go({ texte: textePlan(pasNote, pasAnnexe) });
  await livrerTrailers(montage, pasNote.id);
  expect(montage.lire().phase).toBe('acceptation');
  montage.commitTrailers('annexe', `Acceptation: ${pasAnnexe.id}`);
  await montage.rendreHandoff('acceptation', {
    ...recette,
    points: [pasNote, pasAnnexe].map(({ id }) => ({ point: id, etat: 'couvert' })),
  });
  await montage.finir();
  expect(montage.lire().phase).toBe('dev');
}, 20_000);

test('76.6 : après une seule relance, l’acceptation incomplète escalade avec les deux écarts', async () => {
  const montage = monter();
  await montage.go({ texte: textePlan(pasNote, pasAnnexe) });
  await livrerTrailers(montage);
  expect(montage.lire().phase).toBe('acceptation');
  montage.commitTrailers('annexe', `Acceptation: ${pasNote.id}`, 'Acceptation: 76.99');
  await montage.rendreHandoff('acceptation', recette);
  await montage.finir();
  const vue = montage.lire();
  expect(vue).toMatchObject({ phase: 'escalade', escalade: { raison: 'acceptation_incomplete' } });
  const constats = vue.escalade!.constats.join('\n');
  expect(constats).toContain(pasAnnexe.id);
  expect(constats).toContain('76.99');
}, 20_000);

test('76.6 : la revue prend ses identifiants dans le plan gelé avec une preuve d’acceptation ancienne', async () => {
  const montage = monter({ scriptEchafaudage: true });
  await montage.go({ texte: textePlan(pasEchafaudage, pasAnnexe, pasNote) });
  montage.commitTrailers('annexe', `Acceptation: ${pasAnnexe.id}`);
  await livrerTrailers(montage, pasNote.id);
  // Une boucle structurée pouvait déjà conserver des points sans rapport avec le plan.
  montage.db
    .prepare(
      "UPDATE boucles SET donnees = json_set(donnees, '$.tests.points', json(?)) WHERE sujet_id = ?",
    )
    .run(JSON.stringify(['74.4']), sujet);
  await montage.livrerDev();
  expect(montage.lire().phase).toBe('revue');
  const points = montage.message().match(/^Identifiants des points d’acceptation\s*:\s*(.+)$/m);
  expect(points).not.toBeNull();
  expect((JSON.parse(points![1]!) as string[]).sort()).toEqual([pasNote.id, pasAnnexe.id]);
}, 20_000);

function pasAvecEffort(effort: PasPlan['effort']): PasPlan {
  return {
    ...pasNote,
    effort,
    ...(effort === 'fort' && { justification: 'Plusieurs vérifications de la note.' }),
  };
}

test.each([
  { effort: 'leger', rang: 1, echelle: echelleTrois },
  { effort: 'standard', rang: 1, echelle: echelleTrois },
  { effort: 'fort', rang: 2, echelle: echelleTrois },
  { effort: 'fort', rang: 1, echelle: '[{ fournisseur: claude }]' },
] as const)(
  '76.6 : effort $effort sur $echelle, rang $rang dans l’API et dans les deux étapes',
  async ({ effort, rang, echelle }) => {
    const montage = monter({ echelle });
    await montage.go({ texte: textePlan(pasAvecEffort(effort)) });
    expect.soft(await montage.lireParApi()).toMatchObject({ rangDepart: rang });
    expect.soft(montage.lire().etapeCourante?.echelle?.rang).toBe(rang);
    await livrerTrailers(montage, pasNote.id);
    expect(montage.lire().phase).toBe('dev');
    expect.soft(montage.lire().etapeCourante?.echelle?.rang).toBe(rang);
    await montage.livrerDev();
    expect(montage.lire()).toMatchObject({
      phase: 'revue',
      etapeCourante: { echelle: null, acteur: { genre: rang === 2 ? 'claude' : 'codex' } },
    });
  },
  20_000,
);

test('76.6 : l’effort fort de l’échafaudage relève le départ et le dev monte après ses échecs', async () => {
  const montage = monter({ scriptEchafaudage: true, echelle: echelleTrois, issueGate: 'fail' });
  const fort = {
    ...pasEchafaudage,
    apres: [pasNote.id],
    effort: 'fort',
    justification: 'Deux contrôles du générateur.',
  } satisfies PasPlan;
  await montage.go({ texte: textePlan(pasNote, fort) });
  expect.soft(montage.lire().etapeCourante?.echelle?.rang).toBe(2);
  await livrerTrailers(montage, pasNote.id);
  const rangs: Array<number | undefined> = [];
  for (let essai = 1; essai <= 3; essai++) {
    const vue = montage.lire();
    expect(vue.phase).toBe('dev');
    rangs.push(vue.etapeCourante?.echelle?.rang);
    await montage.livrerDev(`Note fictive, essai ${essai}.\n`);
  }
  rangs.push(montage.lire().etapeCourante?.echelle?.rang);
  expect(rangs).toEqual([2, 2, 2, 3]);
}, 20_000);

test('76.6b : une acceptation relancée conserve le rang atteint par le dev', async () => {
  const montage = monter({ echelle: echelleTrois, issueGate: 'fail' });
  await montage.go({ texte: textePlan(pasNote) });
  await livrerTrailers(montage, pasNote.id);
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(1);
  for (let essai = 1; essai <= 3; essai++) {
    await montage.livrerDev(`Note fictive, essai ${essai}.\n`);
  }
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(2);
  const { etat } = lireDerniere(montage.db, sujet)!;
  expect(etat.rangDepart).toBe(1);

  // Le pilote ne relance pas lui-même l’acceptation sur tests_modifies.
  const acceptation = etat.etapes.findLast(({ type }) => type === 'acceptation')!;
  const reprise = {
    ...etat,
    phase: 'acceptation' as const,
    etapes: [...etat.etapes, { ...acceptation, tentative: acceptation.tentative + 1, issue: null }],
  };
  const suite = transition(
    reprise,
    { type: 'etape_terminee', etape: 'acceptation', tete: etat.tete },
    2_000,
  );
  expect(suite.etat.phase).toBe('dev');
  expect(suite.etat.etapes.at(-1)?.echelle?.rang).toBe(2);
}, 20_000);

test('76.6 : les échecs de fond de l’acceptation font monter depuis le rang de départ', async () => {
  const montage = monter({ echelle: echelleTrois });
  await montage.go({ texte: textePlan(pasAvecEffort('fort')) });
  const rangs: Array<number | undefined> = [];
  for (let essai = 0; essai < 3; essai++) {
    const vue = montage.lire();
    expect(vue.phase).toBe('acceptation');
    rangs.push(vue.etapeCourante?.echelle?.rang);
    await montage.sortirAgent();
  }
  expect(montage.lire().phase).toBe('acceptation');
  rangs.push(montage.lire().etapeCourante?.echelle?.rang);
  expect(rangs).toEqual([2, 2, 2, 3]);
}, 20_000);

test('76.6 : le rang du manifeste au commit du GO prime sur la copie de travail', async () => {
  const montage = monter({ echelle: echelleTrois, effortRang: '{ standard: 3 }' });
  await montage.go({
    texte: textePlan(pasNote),
    avantGo: () => montage.modifierReglageSurDisque('{ standard: 1 }'),
  });
  expect.soft(await montage.lireParApi()).toMatchObject({ rangDepart: 3 });
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(3);
}, 20_000);

test('76.6 : le re-GO vérifie le nouveau bloc puis regèle les pas, le périmètre et le rang', async () => {
  const montage = monter({ echelle: echelleTrois });
  await montage.go({ texte: textePlan(pasNote) });
  await montage.modifierPlan(textePlan({ ...pasAnnexe, apres: ['76.99'] }));
  await montage.service.tic();
  expect(montage.lire().phase).toBe('attente_go');
  await expect(montage.service.go(sujet)).rejects.toThrow('plan_infaisable');
  expect(montage.lire().phase).toBe('attente_go');

  const nouveau = { ...pasAvecEffort('fort'), id: pasAnnexe.id, perimetre: ['annexe.md'] };
  await montage.modifierPlan(textePlan(nouveau));
  await montage.service.go(sujet);
  expect(montage.lire()).toMatchObject({ phase: 'acceptation', planStructure: [nouveau] });
  const enregistrement = montage.db
    .prepare('SELECT donnees FROM boucles WHERE sujet_id = ?')
    .get(sujet) as { donnees: string };
  expect(JSON.parse(enregistrement.donnees)).toMatchObject({ perimetre: ['annexe.md'] });
  expect.soft(await montage.lireParApi()).toMatchObject({ rangDepart: 2 });
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(2);
}, 20_000);

test('76.6 compatibilité : ancien plan, messages usuels, trailer libre, rang 1 et revue indépendante', async () => {
  const montage = monter({ echelle: echelleTrois, effortRang: '{ standard: 3, fort: 3 }' });
  await montage.go({ texte: ancienPlan, ancien: true });
  expect(montage.lire().planStructure).toBeUndefined();
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(1);
  const messageAcceptation = montage.message();
  expect(messageAcceptation).not.toContain(pasNote.critere);
  expect(messageAcceptation).not.toContain('Identifiants des points');

  await montage.livrerRecette();
  expect(montage.lire().etapeCourante?.echelle?.rang).toBe(1);
  const messageDev = montage.message();
  expect(messageDev).toContain('Commit marqué des tests');
  expect(messageDev).not.toContain(pasNote.critere);

  await montage.livrerDev();
  expect(montage.lire()).toMatchObject({
    phase: 'revue',
    etapeCourante: { echelle: null, acteur: { genre: 'codex' } },
  });
  expect(montage.message()).toContain('Identifiants des points d’acceptation : ["74.4"]');
}, 20_000);

test('76.6 compatibilité : ancien plan, un trailer vide ne valide pas l’acceptation', async () => {
  const montage = monter();
  await montage.go({ texte: ancienPlan, ancien: true });
  montage.commitTrailers('note', 'Acceptation: ');
  await montage.rendreHandoff('acceptation', recette);
  await montage.finir();
  expect(montage.lire().phase).toBe('acceptation');
  await montage.finir();
  expect(montage.lire()).toMatchObject({ phase: 'escalade', escalade: { raison: 'ambiguity' } });
}, 20_000);

test('76.6 compatibilité : ancien plan modifié après GO puis relu au GO suivant', async () => {
  const montage = monter();
  await montage.go({ texte: ancienPlan, ancien: true });
  const modifie = ancienPlan.replace('note.md', 'annexe.md') + '\n\nPréciser le carnet.';
  await montage.modifierPlan(modifie);
  await montage.service.tic();
  expect(montage.lire().phase).toBe('attente_go');
  await montage.service.go(sujet);
  const vue = montage.lire();
  expect(vue).toMatchObject({ phase: 'acceptation', plan: modifie });
  expect(vue.planStructure).toBeUndefined();
  expect(vue.etapeCourante?.echelle?.rang).toBe(1);
}, 20_000);
