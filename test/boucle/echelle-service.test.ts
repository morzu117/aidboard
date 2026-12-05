import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import type { ResultatGate } from '../../src/daemon/boucle/gate.js';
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
type Fournisseur = 'claude' | 'codex';
type Agents = NonNullable<ConstructorParameters<typeof ServiceBoucle>[0]['agents']>;
type Evenement = Parameters<ServiceBoucle['traiterEvenementAgent']>[1];
let dossier: string;
let db: ReturnType<typeof openDb> | undefined;

afterEach(() => {
  db?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dossier, { recursive: true, force: true });
});

function monter({
  echelle = '[{ fournisseur: claude, modele: sonnet }, { fournisseur: codex }]',
  presents = ['claude', 'codex'] as Fournisseur[],
  acceptation = false,
} = {}) {
  dossier = mkdtempSync(join(tmpdir(), 'aid-echelle-service-'));
  const { clone } = makeOriginAndClone(dossier);
  commitFile(
    clone,
    'agent.yml',
    `project: { namespace: aid }
phases: [plan, ${acceptation ? 'acceptation, ' : ''}dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
guardrails: { redev_cap: 1, env_cap: 1 }
gates: { gate: "exit 0" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle: { echelle: ${echelle}, delais: { plan: 1, acceptation: 1, dev: 1, revue: 1 } }
`,
  );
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
  const mirror = new MemoryMirror(join(dossier, 'memoire'));
  vi.spyOn(mirror, 'scheduleCommit').mockImplementation(() => {});
  const memoire = new MemoryService({
    store: new MemoryStore(base),
    mirror,
    events: new EventStore(base),
    queue: new WorkspaceQueue(),
  });
  const installes = new Set(presents);
  let sessions = 0;
  const lancer = vi.fn<Agents['lancer']>(async ({ role, genre }) => {
    if (!installes.has(genre)) throw new Error('Agent fictif absent');
    return {
      role,
      genre,
      modele: 'modele-annonce',
      sessionId: `agent-${++sessions}`,
    };
  });
  let heure = 1_000;
  let issueGate: ResultatGate['issue'] = 'pass';
  const service = new ServiceBoucle({
    db: base,
    memory: memoire,
    agents: {
      lancer,
      ecrire: vi.fn(),
      arreter: vi.fn(),
      disponible: (genre) => installes.has(genre),
    },
    maintenant: () => heure,
    lancerGate: async ({ tete }) => ({
      tete,
      issue: issueGate,
      codeSortie: issueGate === 'pass' ? 0 : issueGate === 'fail' ? 1 : null,
      dureeMs: 10,
      journal: '',
    }),
  });
  const lire = () => service.lire(sujet);
  const envoyer = (evenement: Evenement) => {
    const vue = lire();
    expect(vue, `Une étape agent doit recevoir ${evenement.type}`).toMatchObject({
      etapeCourante: { agentId: expect.any(String) },
    });
    return service.traiterEvenementAgent(vue.etapeCourante!.agentId!, evenement);
  };
  const page = (type: 'plan' | 'dev-handoff', texte: string) =>
    memoire.put(`aid/${type}/s`, texte, { kind: 'append' }, { author: 'test' });
  let commits = 0;

  return {
    service,
    lire,
    envoyer,
    installes,
    appels: () => lancer.mock.calls.map(([appel]) => appel),
    async go() {
      await expect(service.lancer(sujet), 'La boucle doit lancer le plan').resolves.toBeUndefined();
      await page('plan', '## 73.4 — Note fictive\nModifier la note.');
      await envoyer({ type: 'turn_end' });
      expect(lire()).toMatchObject({ phase: 'attente_go' });
      await service.go(sujet);
    },
    async finirAcceptation() {
      mkdirSync(join(depot, 'test'), { recursive: true });
      commitFile(
        depot,
        'test/note.test.cjs',
        "const { readFileSync } = require('node:fs');\n" +
          "require('node:assert/strict').match(readFileSync('note.md', 'utf8'), /^Une note/);\n",
        'Recette fictive\n\nAcceptation: 73.4',
      );
      await envoyer({ type: 'turn_end' });
    },
    async gate(issue: ResultatGate['issue']) {
      expect(lire()).toMatchObject({ phase: 'dev' });
      issueGate = issue;
      commitFile(depot, 'note.md', `Une note ${++commits}.\n`);
      await page('dev-handoff', 'Note ajoutée.');
      await envoyer({ type: 'turn_end' });
    },
    async signalerBug() {
      await envoyer({
        type: 'turn_end',
        texteFinal:
          '```json\n' +
          JSON.stringify({
            tete: sh(depot, 'rev-parse', 'HEAD'),
            verdicts: { fichiers: { 'note.md': 'fail' }, points: {} },
            findings: [
              {
                severite: 'mineure',
                categorie: 'bug',
                emplacement: 'note.md:1',
                probleme: 'La note est incomplète.',
                action: 'Compléter la note.',
              },
            ],
          }) +
          '\n```',
      });
    },
    async delai() {
      heure += 60_001;
      await service.tic();
    },
  };
}

test('un gate rouge utilise deux essais par échelon avec redev_cap=1, puis épuise l’échelle', async () => {
  const boucle = monter();
  await boucle.go();
  for (const rang of [1, 2]) {
    for (let essai = 0; essai < 2; essai++) {
      expect(boucle.lire()).toMatchObject({
        phase: 'dev',
        etapeCourante: { echelle: { rang }, echecsFond: essai },
      });
      await boucle.gate('fail');
    }
  }
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'echelle_epuisee' },
  });
  expect(boucle.appels().map(({ role, genre }) => [role, genre])).toEqual([
    ['plan', 'claude'],
    ['dev', 'claude'],
    ['dev', 'claude'],
    ['dev', 'codex'],
    ['dev', 'codex'],
  ]);
}, 20_000);

test('une sortie de fond en acceptation monte malgré le texte de l’agent', async () => {
  const boucle = monter({ acceptation: true });
  await boucle.go();
  expect(boucle.lire().phase).toBe('acceptation');
  for (let essai = 0; essai < 2; essai++) {
    const sortie = {
      type: 'exit',
      code: 1,
      signal: null,
      message: "erreur d'environnement",
    } as const;
    await boucle.envoyer(sortie);
  }
  expect(boucle.lire()).toMatchObject({
    phase: 'acceptation',
    etapeCourante: {
      echelle: { rang: 2 },
      echecsFond: 0,
      echecsEnvironnement: 0,
      acteur: { genre: 'codex' },
    },
    changements: [{ etape: 'acceptation', raison: 'echelle', rang: 2 }],
  });
}, 20_000);

test.each([
  ['délai', 'delai_depasse'],
  ['agent perdu', 'cannot_evaluate'],
  ['contrôle impossible', 'controle_impossible'],
] as const)(
  'le daemon escalade immédiatement après %s sans montée',
  async (incident, raison) => {
    const boucle = monter();
    await boucle.go();
    await boucle.gate('fail');
    const tentative = {
      type: 'dev',
      echelle: { rang: 1, fournisseur: 'claude', modele: 'sonnet' },
      echecsFond: 1,
      echecsEnvironnement: 0,
    };
    const avant = boucle.lire();
    const appels = boucle.appels();
    if (incident === 'délai') await boucle.delai();
    if (incident === 'agent perdu') await boucle.service.reprendre();
    if (incident === 'contrôle impossible') await boucle.gate('cannot_evaluate');
    const vue = boucle.lire();
    expect(vue).toMatchObject({
      phase: 'escalade',
      escalade: { raison },
      etapeCourante: null,
      changements: [],
    });
    expect(vue.historique.findLast(({ type }) => type === 'dev')).toMatchObject(tentative);
    expect(avant).toMatchObject({ phase: 'dev', etapeCourante: tentative });
    expect(boucle.appels()).toEqual(appels);
  },
  20_000,
);

test('une sortie par signal relance le dev au même échelon, puis escalade avec env_cap=1', async () => {
  const boucle = monter();
  await boucle.go();
  await boucle.gate('fail');
  const sortie = { type: 'exit', code: null, signal: 'SIGTERM' } as const;
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { echelle: { rang: 1 }, echecsFond: 1, echecsEnvironnement: 1 },
    changements: [],
  });
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'environnement_repete' },
    changements: [],
  });
  expect(boucle.appels().map(({ genre }) => genre)).toEqual([
    'claude',
    'claude',
    'claude',
    'claude',
  ]);
}, 20_000);

test('la revue change de fournisseur après la montée et le modèle servi reste distinct du choix', async () => {
  const boucle = monter();
  await boucle.go();
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'revue',
    etapeCourante: { acteur: { genre: 'codex' } },
  });
  await boucle.signalerBug();
  await boucle.gate('fail');
  const session = {
    type: 'session',
    sessionId: 'session-dev-fictive',
    modele: 'codex-modele-servi',
  } as const;
  await boucle.envoyer(session);
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'revue',
    etapeCourante: { acteur: { genre: 'claude' }, echelle: null },
    historique: expect.arrayContaining([
      expect.objectContaining({
        type: 'plan',
        echelle: null,
        acteur: { genre: 'claude', modele: 'modele-annonce', role: 'plan', sessionId: 'agent-1' },
      }),
      expect.objectContaining({
        type: 'dev',
        issue: 'pass',
        echelle: { rang: 2, fournisseur: 'codex', modele: null },
        modeleServi: 'codex-modele-servi',
        acteur: expect.objectContaining({ genre: 'codex', modele: 'codex-modele-servi' }),
      }),
    ]),
    changements: [
      { etape: 'dev', raison: 'echelle', rang: 2, fournisseur: 'codex', modele: null },
      { etape: 'revue', raison: 'revue_independante', fournisseur: 'claude' },
    ],
  });
  expect(
    boucle
      .appels()
      .filter(({ role }) => role === 'review')
      .map(({ genre }) => genre),
  ).toEqual(['codex', 'claude']);
}, 20_000);

test('saute un échelon absent et signale le repli de revue quand seul Claude est installé', async () => {
  const boucle = monter({
    echelle: '[{ fournisseur: codex }, { fournisseur: claude, modele: opus }]',
    presents: ['claude'],
  });
  await boucle.go();
  expect(boucle.lire()).toMatchObject({
    etapeCourante: { echelle: { rang: 2, fournisseur: 'claude', modele: 'opus' } },
    changements: [
      { etape: 'dev', raison: 'agent_absent', rang: 1, fournisseur: 'codex' },
      { etape: 'dev', raison: 'echelle', rang: 2, fournisseur: 'claude', modele: 'opus' },
    ],
  });
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'revue',
    etapeCourante: { acteur: { genre: 'claude' }, echelle: null },
    revueFournisseurUnique: true,
  });
  expect(boucle.appels().map(({ genre }) => genre)).toEqual(['claude', 'claude', 'claude']);
}, 20_000);

test('refuse dès le lancement une échelle sans aucun agent installé', async () => {
  const boucle = monter({ echelle: '[{ fournisseur: codex }]', presents: ['claude'] });
  await expect(boucle.service.lancer(sujet)).rejects.toMatchObject({
    status: 422,
    message: expect.stringMatching(/échelle.*installé/i),
  });
  expect(boucle.appels()).toEqual([]);
  expect(boucle.lire().phase).toBeNull();
}, 20_000);

test('vérifie les fournisseurs disponibles au lancement de la revue', async () => {
  const boucle = monter();
  await boucle.go();
  boucle.installes.clear();
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'revue_sans_fournisseur' },
  });
  expect(boucle.appels().filter(({ role }) => role === 'review')).toEqual([]);
}, 20_000);

test.each(['plan', 'revue'] as const)(
  'une sortie par signal en %s relance sans montée, puis escalade avec env_cap=1',
  async (etape) => {
    const boucle = monter({ echelle: '[{ fournisseur: codex, modele: modele-fictif }]' });
    if (etape === 'plan') {
      await boucle.service.lancer(sujet);
    } else {
      await boucle.go();
      await boucle.gate('pass');
    }
    // Après un dev effectif chez Codex, Claude doit conduire la revue comme le plan.
    const verifier = (echecsEnvironnement: number) =>
      expect(boucle.lire()).toMatchObject({
        phase: etape,
        etapeCourante: {
          echelle: null,
          echecsFond: 0,
          echecsEnvironnement,
          acteur: { genre: 'claude' },
        },
      });
    const sortie = { type: 'exit', code: null, signal: 'SIGTERM' } as const;
    verifier(0);
    await boucle.envoyer(sortie);
    verifier(1);
    await boucle.envoyer(sortie);
    expect(boucle.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'environnement_repete' },
    });
    expect(
      boucle
        .appels()
        .filter(({ role }) => role === (etape === 'plan' ? 'plan' : 'review'))
        .map(({ genre }) => genre),
    ).toEqual(['claude', 'claude']);
  },
  20_000,
);

test('le compteur d’environnement de l’acceptation reste indépendant de celui du dev', async () => {
  const boucle = monter({ acceptation: true });
  await boucle.go();
  const sortie = { type: 'exit', code: null, signal: 'SIGTERM' } as const;
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'acceptation',
    etapeCourante: { echelle: { rang: 1 }, echecsEnvironnement: 1 },
  });
  await boucle.finirAcceptation();
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { echelle: { rang: 1 }, echecsFond: 0, echecsEnvironnement: 1 },
  });
}, 20_000);

test('saute aussi un échelon absent rencontré après des échecs de fond', async () => {
  const boucle = monter({
    echelle:
      '[{ fournisseur: claude, modele: sonnet }, { fournisseur: codex }, { fournisseur: claude, modele: opus }]',
    presents: ['claude'],
  });
  await boucle.go();
  await boucle.gate('fail');
  await boucle.gate('fail');
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      echelle: { rang: 3, fournisseur: 'claude', modele: 'opus' },
      echecsFond: 0,
    },
    changements: [
      { etape: 'dev', raison: 'agent_absent', rang: 2, fournisseur: 'codex' },
      { etape: 'dev', raison: 'echelle', rang: 3, fournisseur: 'claude', modele: 'opus' },
    ],
  });
  expect(boucle.appels().map(({ genre }) => genre)).toEqual([
    'claude',
    'claude',
    'claude',
    'claude',
  ]);
}, 20_000);

test.each(['plan', 'revue'] as const)(
  'les sorties en échec de fond en %s ne démarrent jamais un échelon',
  async (etape) => {
    const boucle = monter();
    if (etape === 'plan') {
      await boucle.service.lancer(sujet);
    } else {
      await boucle.go();
      await boucle.gate('pass');
    }
    const roleAttendu = etape === 'plan' ? 'plan' : 'review';
    const fournisseurAttendu = etape === 'plan' ? 'claude' : 'codex';
    const sortie = { type: 'exit', code: 1, signal: null } as const;
    for (let essai = 0; essai < 2 && boucle.lire().phase === etape; essai++) {
      await boucle.envoyer(sortie);
    }
    expect(boucle.lire()).toMatchObject({ changements: [] });
    const appels = boucle.appels().filter(({ role }) => role === roleAttendu);
    expect(appels.length).toBeGreaterThan(0);
    expect(appels.every(({ genre }) => genre === fournisseurAttendu)).toBe(true);
  },
  20_000,
);
