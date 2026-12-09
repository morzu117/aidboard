import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { blocHandoff } from '../helpers/handoff-boucle.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { lireDerniere } from '../../src/daemon/boucle/depot.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserTemoinGitBoucle } from './temoin-git.js';

const sujet = 'tp_1';
const pagePlan = 'aid/plan/s';
const planSansPerimetre = 'Ajouter une note.';
const planAvecPerimetre = planSansPerimetre + '\n\n```perimetre\n["note.md"]\n```';
let dossier: string;
let depot: string;
let db: ReturnType<typeof openDb>;
let memoire: MemoryService;
let boucle: ServiceBoucle;

async function terminerPlan(mode: 'preuves' | 'humain', plan: string, avecIsolation = true) {
  dossier = mkdtempSync(join(tmpdir(), 'aid-perimetre-service-'));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid-home'));
  ({ clone: depot } = makeOriginAndClone(dossier));
  commitFile(
    depot,
    'agent.yml',
    `project: { namespace: aid }
phases: [plan, dev, review]
gates: { gate: "exit 0" }
boucle: { livraison: ${mode} }
`,
  );
  // Le témoin répond au contrôle de la base distante sans contacter de serveur.
  sh(depot, 'push', '-q', 'origin', 'main');
  sh(depot, 'remote', 'set-url', 'origin', 'https://example.com/projet/depot.git');
  vi.stubEnv('PATH', poserTemoinGitBoucle(dossier, depot).chemin);
  db = openDb(join(dossier, 'state.db'));
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('UPDATE topics SET worktree = ? WHERE id = ?').run(depot, sujet);
  const miroir = new MemoryMirror(join(dossier, 'memory'));
  vi.spyOn(miroir, 'scheduleCommit').mockImplementation(() => {});
  memoire = new MemoryService({
    store: new MemoryStore(db),
    mirror: miroir,
    events: new EventStore(db),
    queue: new WorkspaceQueue(),
  });
  boucle = new ServiceBoucle({
    db,
    memory: memoire,
    ...(mode === 'preuves' &&
      avecIsolation && {
        isolationGate: () => ({
          bwrapBin: 'isolation-fictive',
          profil: {
            worktree: depot,
            gitCommun: join(depot, '.git'),
            home,
            aidHome: join(dossier, 'aid-home'),
            spool: join(dossier, 'spool'),
            piecesJointes: join(dossier, 'pieces'),
          },
        }),
      }),
    agents: {
      lancer: async ({ genre, role }) => ({ genre, modele: 'fictif', sessionId: role }),
      ecrire: async () => {},
      arreter: async () => {},
    },
    lancerGate: async ({ tete }) => ({
      tete,
      issue: 'pass',
      codeSortie: 0,
      dureeMs: 1,
      journal: '',
    }),
  });

  await boucle.lancer(sujet);
  db.prepare(
    "UPDATE boucles SET donnees = json_remove(donnees, '$.formatPlan') WHERE sujet_id = ?",
  ).run(sujet);
  await boucle.traiterEvenementAgent('plan', { type: 'turn_end', texteFinal: plan });
}

const etatPersistant = () => lireDerniere(db, sujet)?.etat;

afterEach(async () => {
  await boucle?.fermer();
  db?.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (dossier) rmSync(dossier, { recursive: true, force: true });
});

test.each([
  ['absent', planSansPerimetre, 'perimetre_absent'],
  ['invalide', planSansPerimetre + '\n\n```perimetre\n["**"]\n```', 'perimetre_trop_large'],
])(
  'en mode preuves, un périmètre %s fait escalader avant le GO et bloque le GO',
  async (_cas, plan, raison) => {
    await terminerPlan('preuves', plan);

    expect.soft(boucle.lire(sujet)).toMatchObject({ phase: 'escalade', escalade: { raison } });
    await expect(boucle.go(sujet)).rejects.toMatchObject({ status: 409 });
    expect(etatPersistant()).not.toHaveProperty('go');
  },
);

test('en mode humain, un plan sans périmètre atteint le dev après le GO', async () => {
  await terminerPlan('humain', planSansPerimetre);
  expect(boucle.lire(sujet).phase).toBe('attente_go');

  await boucle.go(sujet);

  expect(boucle.lire(sujet).phase).toBe('dev');
});

test('sans isolation, un plan sans périmètre passe le GO après le repli de preuves vers humain', async () => {
  await terminerPlan('preuves', planSansPerimetre, false);
  expect(boucle.lire(sujet)).toMatchObject({
    phase: 'attente_go',
    livraison: 'humain',
    livraisonRepli: 'isolation_inactive',
  });

  await boucle.go(sujet);

  expect(boucle.lire(sujet)).toMatchObject({
    phase: 'dev',
    livraison: 'humain',
    livraisonRepli: 'isolation_inactive',
  });
});

test.each(['preuves', 'humain'] as const)(
  'en mode %s, le GO persiste le périmètre avec le commit et l’empreinte du plan approuvé',
  async (mode) => {
    await terminerPlan(mode, planAvecPerimetre);
    expect(boucle.lire(sujet).phase).toBe('attente_go');
    expect(etatPersistant()).not.toHaveProperty('perimetre');

    await boucle.go(sujet);

    const page = memoire.get(pagePlan)!;
    const empreintePlan = createHash('sha256')
      .update(JSON.stringify([page.revision, page.title, page.frontmatter, page.body]))
      .digest('hex');
    expect(etatPersistant()).toMatchObject({
      phase: 'dev',
      go: sh(depot, 'rev-parse', 'HEAD'),
      perimetre: ['note.md'],
      empreintePlan,
    });
  },
);

test('en mode preuves, le GO relit le périmètre si le plan a changé dans l’attente', async () => {
  await terminerPlan('preuves', planAvecPerimetre);
  expect(boucle.lire(sujet).phase).toBe('attente_go');
  await modifierPlan(planSansPerimetre);

  await expect(boucle.go(sujet)).rejects.toMatchObject({ status: 409 });
  expect(etatPersistant()).not.toHaveProperty('go');
});

async function modifierPlan(texte: string) {
  await memoire.put(
    pagePlan,
    texte,
    { kind: 'replace', expectedRevision: memoire.get(pagePlan)!.revision },
    { author: 'test' },
  );
}

test('modifier le périmètre dans le plan après le GO impose un nouveau GO', async () => {
  await terminerPlan('preuves', planAvecPerimetre);
  await boucle.go(sujet);
  expect(boucle.lire(sujet).phase).toBe('dev');
  const planModifie = planAvecPerimetre.replace('note.md', 'autre.md');

  await modifierPlan(planModifie);
  await boucle.tic();

  expect(boucle.lire(sujet)).toMatchObject({
    phase: 'attente_go',
    plan: planModifie,
    historique: [
      { type: 'plan', issue: 'pass' },
      { type: 'dev', issue: 'skipped' },
    ],
  });
});

test.each(['note.md', 'autre.md'])(
  'en mode humain, le changement de %s suit les mêmes transitions jusqu’à la livraison',
  async (fichier) => {
    await terminerPlan('humain', planAvecPerimetre);
    expect(boucle.lire(sujet).phase).toBe('attente_go');
    await boucle.go(sujet);
    expect(boucle.lire(sujet).phase).toBe('dev');

    commitFile(depot, fichier, 'Note fictive.\n');
    const tete = sh(depot, 'rev-parse', 'HEAD');
    await memoire.put(
      'aid/dev-handoff/s',
      blocHandoff('Note ajoutée.'),
      { kind: 'create' },
      { author: 'dev' },
    );
    await boucle.traiterEvenementAgent('dev', { type: 'turn_end' });
    expect(boucle.lire(sujet).phase).toBe('revue');
    const verdict = {
      tete,
      verdicts: { fichiers: { [fichier]: 'pass' }, points: {} },
      findings: [],
    };
    await boucle.traiterEvenementAgent('review', {
      type: 'turn_end',
      texteFinal: '```json\n' + JSON.stringify(verdict) + '\n```',
    });

    expect(boucle.lire(sujet)).toMatchObject({
      phase: 'livraison_prete',
      escalade: null,
      historique: [
        { type: 'plan', issue: 'pass' },
        { type: 'dev', issue: 'pass' },
        { type: 'gate', issue: 'pass' },
        { type: 'revue', issue: 'pass' },
        { type: 'triage', issue: 'pass', route: 'livraison' },
      ],
    });
  },
  20_000,
);
