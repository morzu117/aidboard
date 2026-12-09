import { blocPlanAid } from './plan-aid.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from './temoin-git.js';

const sujet = 'tp_1';
const prose = 'La note fictive est prête.';
const dev = { schema: 'aid-handoff/1', outcome: 'pass', raisonnement: prose } as const;
const testeur = { ...dev, points: [{ point: '74.3', etat: 'couvert' }] };
const bloc = (donnees: unknown) => '```json\n' + JSON.stringify(donnees) + '\n```';
const trailer = 'Recette fictive\n\nAcceptation: 74.3';

let dossier: string;
let db: ReturnType<typeof openDb> | undefined;

afterEach(() => {
  db?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dossier, { recursive: true, force: true });
});

function monter(acceptation = false) {
  dossier = mkdtempSync(join(tmpdir(), 'aid-handoff-boucle-'));
  const { clone } = makeOriginAndClone(dossier);
  commitFile(
    clone,
    'agent.yml',
    `project: { namespace: aid }
phases: [plan, ${acceptation ? 'acceptation, ' : ''}dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
gates: { gate: "exit 0" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle: { echelle: [{ fournisseur: claude, modele: sonnet }] }
`,
  );
  commitFile(clone, 'ancienne-note.md', 'Texte fictif conservé.\n');
  sh(clone, 'push', '-q', 'origin', 'main');
  const depot = join(dossier, 'sujet-fictif');
  sh(clone, 'worktree', 'add', '-qb', 'feat/s', depot, 'main');
  poserOrigineBoucle(depot);
  vi.stubEnv('PATH', poserTemoinGitBoucle(dossier, depot).chemin);

  const base = openDb(join(dossier, 'etat.db'));
  db = base;
  seedTopic(base);
  base.prepare('DELETE FROM agents').run();
  base.prepare('DELETE FROM runs').run();
  base.prepare('UPDATE workspaces SET root = ?, worktrees_dir = ?').run(clone, dossier);
  base.prepare('UPDATE topics SET worktree = ? WHERE id = ?').run(depot, sujet);
  const miroir = new MemoryMirror(join(dossier, 'memoire'));
  vi.spyOn(miroir, 'scheduleCommit').mockImplementation(() => {});
  const memoire = new MemoryService({
    store: new MemoryStore(base),
    mirror: miroir,
    events: new EventStore(base),
    queue: new WorkspaceQueue(),
  });

  let monotone = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => monotone);
  const ecrire = vi.fn();
  const lancerGate = vi.fn(async ({ tete }: { tete: string }) => ({
    tete,
    issue: 'pass' as const,
    codeSortie: 0,
    dureeMs: 10,
    journal: 'Test Files  1 passed (1)\n     Tests  7 passed (7)\n',
  }));
  let sessions = 0;
  const service = new ServiceBoucle({
    db: base,
    memory: memoire,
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
    maintenant: () => 1_000,
    lancerGate,
  });
  const lire = () => service.lire(sujet);
  const finir = async () => {
    const id = lire().etapeCourante?.agentId;
    expect(id).toEqual(expect.any(String));
    await service.traiterEvenementAgent(id!, { type: 'turn_end' });
  };
  const page = (role: 'plan' | 'dev-handoff' | 'acceptation-handoff', texte: string) =>
    memoire.put(`aid/${role}/s`, texte, { kind: 'create' }, { author: 'test' });
  return {
    depot,
    lire,
    finir,
    page,
    ecrire,
    lancerGate,
    avancer: (ms: number) => {
      monotone += ms;
    },
    tete: () => sh(depot, 'rev-parse', 'HEAD'),
    async go() {
      await service.lancer(sujet);
      await page(
        'plan',
        '## 74.3 — Note fictive\nÉcrire la note et vérifier son contenu.' +
          blocPlanAid(['README.md', 'note.md'], undefined, '74.3'),
      );
      await finir();
      expect(lire().phase).toBe('attente_go');
      await service.go(sujet);
      expect(lire().phase).toBe(acceptation ? 'acceptation' : 'dev');
    },
    commitRecette(message = trailer) {
      mkdirSync(join(depot, 'test'));
      commitFile(
        depot,
        'test/note.test.cjs',
        "const { readFileSync } = require('node:fs');\n" +
          "require('node:assert/strict').equal(readFileSync('note.md', 'utf8'), 'Note fictive.\\n');\n",
        message,
      );
    },
  };
}

type Boucle = ReturnType<typeof monter>;

function verifierRelance(
  boucle: Boucle,
  phase: 'dev' | 'acceptation',
  session: string,
  message = 'artefact attendu manque',
) {
  expect(boucle.lire()).toMatchObject({
    phase,
    etapeCourante: { agentId: session, relance: true, issue: null },
  });
  expect(boucle.ecrire).toHaveBeenLastCalledWith(session, expect.stringContaining(message));
  expect(boucle.lancerGate).not.toHaveBeenCalled();
}

function verifierEvaluationImpossible(
  boucle: Boucle,
  type: 'dev' | 'acceptation',
  raison = 'ambiguity',
) {
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison },
    historique: expect.arrayContaining([
      expect.objectContaining({ type, issue: 'cannot_evaluate' }),
    ]),
  });
}

const acteur = {
  genre: 'claude',
  modele: 'modele-fictif',
  echelon: { rang: 1, fournisseur: 'claude', modele: 'sonnet' },
};

test('74.3 : un dev avec handoff valide et commit passe au gate et conserve les faits mesurés', async () => {
  const boucle = monter();
  await boucle.go();
  const depart = boucle.tete();
  sh(boucle.depot, 'mv', 'ancienne-note.md', 'note-renommee.md');
  commitFile(boucle.depot, 'README.md', 'Note modifiée.\n');
  commitFile(boucle.depot, 'note.md', 'Note fictive.\n');
  const tete = boucle.tete();
  expect(tete).not.toBe(depart);
  await boucle.page('dev-handoff', bloc(dev));
  boucle.avancer(375);
  await boucle.finir();

  expect(boucle.lire().phase).toBe('revue');
  expect(boucle.lancerGate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tete }));
  expect(boucle.lire().historique.find(({ type }) => type === 'dev')).toMatchObject({
    issue: 'pass',
    handoff: {
      agent: dev,
      daemon: {
        tete,
        fichiers: ['M\tREADME.md', 'D\tancienne-note.md', 'A\tnote-renommee.md', 'A\tnote.md'],
        dureeMs: 375,
        agent: acteur,
        gate: { codeSortie: 0, tests: 7 },
      },
    },
  });
}, 20_000);

test.each([
  ['une page en prose', prose],
  ['un bloc invalide', bloc({ ...dev, outcome: 'fail' })],
  ['un fait réservé au daemon', bloc({ ...dev, tete: 'b'.repeat(40) })],
])(
  '74.3 : le dev est relancé puis escaladé avec %s malgré un commit',
  async (_cas, texte) => {
    const boucle = monter();
    await boucle.go();
    const session = boucle.lire().etapeCourante!.agentId!;
    commitFile(boucle.depot, 'note.md', 'Note fictive.\n');
    await boucle.page('dev-handoff', texte);
    await boucle.finir();
    verifierRelance(boucle, 'dev', session);
    await boucle.finir();
    verifierEvaluationImpossible(boucle, 'dev');
  },
  20_000,
);

test('74.3 : le testeur livre une page avec points et le daemon conserve les commits marqués', async () => {
  const boucle = monter(true);
  await boucle.go();
  boucle.commitRecette();
  const commitAcceptation = boucle.tete();
  sh(boucle.depot, 'commit', '--allow-empty', '-qm', 'Repère fictif sans trailer');
  const tete = boucle.tete();
  await boucle.page('acceptation-handoff', bloc(testeur));
  boucle.avancer(245);
  await boucle.finir();

  expect(boucle.lire().phase).toBe('dev');
  expect(boucle.lire().historique.find(({ type }) => type === 'acceptation')).toMatchObject({
    issue: 'pass',
    handoff: {
      agent: testeur,
      daemon: {
        tete,
        fichiers: ['A\ttest/note.test.cjs'],
        dureeMs: 245,
        agent: acteur,
        commitsAcceptation: [commitAcceptation],
      },
    },
  });
}, 20_000);

test.each([
  ['aucune page', undefined],
  ['une page en prose', prose],
  [
    'un bloc avec un point non testable sans raison',
    bloc({ ...testeur, points: [{ point: '74.3', etat: 'non_testable' }] }),
  ],
  ['un bloc sans points', bloc(dev)],
])(
  '74.3 : le testeur est relancé puis escaladé avec %s malgré le commit marqué',
  async (_cas, texte) => {
    const boucle = monter(true);
    await boucle.go();
    const session = boucle.lire().etapeCourante!.agentId!;
    boucle.commitRecette();
    if (texte !== undefined) await boucle.page('acceptation-handoff', texte);
    await boucle.finir();
    verifierRelance(boucle, 'acceptation', session);
    await boucle.finir();
    verifierEvaluationImpossible(boucle, 'acceptation');
  },
  20_000,
);

test.each(['dev', 'acceptation'] as const)(
  '74.3 : le pass déclaré en %s ne suffit pas sans le fait Git exigé',
  async (phase) => {
    const boucle = monter(phase === 'acceptation');
    await boucle.go();
    const depart = boucle.tete();
    const session = boucle.lire().etapeCourante!.agentId!;
    if (phase === 'acceptation') {
      boucle.commitRecette('Recette ordinaire');
      expect(boucle.tete()).not.toBe(depart);
      await boucle.page('acceptation-handoff', bloc(testeur));
    } else {
      expect(boucle.tete()).toBe(depart);
      await boucle.page('dev-handoff', bloc(dev));
    }
    await boucle.finir();
    verifierRelance(
      boucle,
      phase,
      session,
      phase === 'acceptation' ? 'Points manquants : 74.3' : undefined,
    );
    await boucle.finir();
    verifierEvaluationImpossible(
      boucle,
      phase,
      phase === 'acceptation' ? 'acceptation_incomplete' : undefined,
    );
  },
  20_000,
);

test.each(['test_faux', 'conception'] as const)(
  '74.3 : le fail sans commit reste fail et le triage route %s vers un humain',
  async (categorie) => {
    const boucle = monter();
    await boucle.go();
    const agent = {
      ...dev,
      outcome: 'fail',
      arret: { categorie, question: 'Faut-il revoir la note fictive ?' },
    };
    await boucle.page('dev-handoff', bloc(agent));
    await boucle.finir();

    expect(boucle.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'finding' },
    });
    expect(boucle.lire().historique.find(({ type }) => type === 'dev')).toMatchObject({
      issue: 'fail',
      handoff: { agent },
    });
    expect(boucle.lire().historique.find(({ type }) => type === 'triage')).toMatchObject({
      categories: [categorie],
      route: 'humain',
      issue: 'pass',
    });
    expect(boucle.lancerGate).not.toHaveBeenCalled();
  },
  20_000,
);

test('74.3 : le fail du testeur avec arrêt reste fail sans commit marqué', async () => {
  const boucle = monter(true);
  await boucle.go();
  const agent = {
    ...testeur,
    outcome: 'fail',
    points: [{ point: '74.3', etat: 'non_testable', raison: 'Contrat fictif incomplet.' }],
    arret: { categorie: 'conception', question: 'Quel résultat faut-il vérifier ?' },
  };
  await boucle.page('acceptation-handoff', bloc(agent));
  await boucle.finir();

  expect(boucle.lire().historique.find(({ type }) => type === 'acceptation')).toMatchObject({
    issue: 'fail',
    handoff: { agent },
  });
  expect(boucle.lire().phase).not.toBe('dev');
}, 20_000);
