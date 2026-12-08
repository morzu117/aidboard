import { blocPlanAid } from './plan-aid.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { actualiserHandoff } from '../helpers/handoff-boucle.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import type { ResultatGate } from '../../src/daemon/boucle/gate.js';
import * as moduleService from '../../src/daemon/boucle/service.js';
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
type QuotaSansFenetre = Omit<Extract<Evenement, { type: 'quota' }>, 'kind'>;
type ReleveCodex = { type: 'quota_compte'; usedPercent: number };
type FinEnErreur = { type: 'turn_end'; ok: false; error?: string };
let dossier: string;
let db: ReturnType<typeof openDb> | undefined;
let service: ServiceBoucle | undefined;

afterEach(async () => {
  await service?.fermer();
  db?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dossier, { recursive: true, force: true });
});

function monter({
  echelle = '[{ fournisseur: claude, modele: sonnet }, { fournisseur: codex }]',
  presents = ['claude', 'codex'] as Fournisseur[],
  acceptation = false,
  plan = 'claude' as Fournisseur,
  envCap = 3,
  maintenant = (): number => 1_000,
  delaiDev = 1,
} = {}) {
  dossier = mkdtempSync(join(tmpdir(), 'aid-quota-service-'));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  const { clone } = makeOriginAndClone(dossier);
  commitFile(
    clone,
    'agent.yml',
    `project: { namespace: aid }
phases: [plan, ${acceptation ? 'acceptation, ' : ''}dev, review]
capabilities: { dev_agent: ${plan}, review_agent: codex }
guardrails: { redev_cap: 1, env_cap: ${envCap} }
gates: { gate: "exit 0" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle: { echelle: ${echelle}, delais: { plan: 1, acceptation: 1, dev: ${delaiDev}, revue: 1 } }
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
  let issueGate: ResultatGate['issue'] = 'pass';
  const ecrire = vi.fn<Agents['ecrire']>();
  const boucle = new ServiceBoucle({
    db: base,
    memory: memoire,
    agents: {
      lancer,
      ecrire,
      arreter: vi.fn(),
      disponible: (genre) => installes.has(genre),
    },
    maintenant,
    lancerGate: async ({ tete }) => ({
      tete,
      issue: issueGate,
      codeSortie: issueGate === 'pass' ? 0 : issueGate === 'fail' ? 1 : null,
      dureeMs: 10,
      journal: '',
    }),
  });
  service = boucle;
  const lire = () => boucle.lire(sujet);
  const envoyer = (evenement: Evenement | ReleveCodex | FinEnErreur | QuotaSansFenetre) => {
    const vue = lire();
    expect(vue, `Une étape agent doit recevoir ${evenement.type}`).toMatchObject({
      etapeCourante: { agentId: expect.any(String) },
    });
    // Le relevé par fenêtre est le seul nouveau message d’entrée.
    return Reflect.apply(boucle.traiterEvenementAgent, boucle, [
      vue.etapeCourante!.agentId!,
      evenement,
    ]) as Promise<void>;
  };
  const page = (type: 'plan' | 'dev-handoff', texte: string) =>
    memoire.put(`aid/${type}/s`, texte, { kind: 'append' }, { author: 'test' });
  const finirPlan = async () => {
    await page('plan', '## 73.5 — Note fictive\nModifier la note.' + blocPlanAid(['note.md']));
    await envoyer({ type: 'turn_end' });
    expect(lire()).toMatchObject({ phase: 'attente_go' });
  };
  let commits = 0;

  return {
    service: boucle,
    consignes: () => ecrire.mock.calls.map(([, texte]) => texte),
    lire,
    envoyer,
    installes,
    appels: () => lancer.mock.calls.map(([appel]) => appel),
    async go() {
      await boucle.lancer(sujet);
      await finirPlan();
      await boucle.go(sujet);
    },
    finirPlan,
    page,
    async gate(issue: ResultatGate['issue']) {
      expect(lire()).toMatchObject({ phase: 'dev' });
      issueGate = issue;
      commitFile(depot, 'note.md', `Une note ${++commits}.\n`);
      await actualiserHandoff(memoire, 'aid/dev-handoff/s', 'Note ajoutée.');
      await envoyer({ type: 'turn_end' });
    },
  };
}

const rejet = {
  type: 'quota',
  statut: 'rejected',
  kind: 'five_hour',
  resetsAt: null,
} as const;
const sortie = { type: 'exit', code: 1, signal: null } as const;
const signal = { type: 'exit', code: null, signal: 'SIGTERM' } as const;
const finErreur = { type: 'turn_end', ok: false } as const;
const report = { etape: 'dev', raison: 'quota', fournisseur: 'codex' };

async function bloquerClaude(boucle: ReturnType<typeof monter>) {
  await boucle.envoyer(rejet);
  await boucle.envoyer(sortie);
}

test.each(['plan', 'acceptation', 'dev'] as const)(
  'le quota Claude relance %s une fois chez Codex avec la même consigne et le même dépôt',
  async (etape) => {
    const boucle = monter({ acceptation: etape === 'acceptation' });
    if (etape === 'plan') await boucle.service.lancer(sujet);
    else await boucle.go();
    const avant = boucle.lire();
    const appel = boucle.appels().at(-1);
    const consigne = boucle.consignes().at(-1);
    expect(avant).toMatchObject({ phase: etape, etapeCourante: { acteur: { genre: 'claude' } } });

    await boucle.envoyer(rejet);
    expect(boucle.lire().etapeCourante?.agentId).toBe(avant.etapeCourante?.agentId);
    expect(boucle.appels().at(-1)).toBe(appel);
    await boucle.envoyer(sortie);

    expect(boucle.lire()).toMatchObject({
      phase: etape,
      etapeCourante: {
        type: etape,
        tentative: 2,
        acteur: { genre: 'codex' },
        echelle: avant.etapeCourante?.echelle,
        echecsFond: 0,
        echecsEnvironnement: 1,
      },
      changements: [{ etape, raison: 'quota', fournisseur: 'codex' }],
    });
    expect(boucle.lire().etapeCourante?.agentId).not.toBe(avant.etapeCourante?.agentId);
    expect(boucle.appels()).toHaveLength(etape === 'plan' ? 2 : 3);
    expect(boucle.appels().at(-1)).toMatchObject({ depot: appel?.depot, role: etape });
    expect(boucle.appels().at(-1)?.modele).toBeUndefined();
    expect(boucle.consignes().at(-1)).toBe(consigne);
  },
  20_000,
);

test.each([
  ['une fenêtre Codex à 100 % et la sortie', { type: 'quota_compte', usedPercent: 100 }, sortie],
  [
    'une fenêtre Codex à 100 % et un tour en erreur',
    { type: 'quota_compte', usedPercent: 100 },
    finErreur,
  ],
  [
    'un refus structuré de Codex et un tour en erreur',
    { ...rejet, kind: 'usageLimitExceeded' },
    finErreur,
  ],
] as const)(
  '%s permettent le report Codex vers Claude',
  async (_cas, mesure, fin) => {
    const boucle = monter({ echelle: '[{ fournisseur: codex }, { fournisseur: claude }]' });
    await boucle.go();
    await boucle.envoyer(mesure);
    expect(boucle.lire()).toMatchObject({ phase: 'dev', etapeCourante: { tentative: 1 } });
    await boucle.envoyer(fin);
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: {
        tentative: 2,
        acteur: { genre: 'claude' },
        echecsFond: 0,
        echecsEnvironnement: 1,
      },
      changements: [{ ...report, fournisseur: 'claude' }],
    });
  },
  20_000,
);

test('un résultat Claude en erreur après rejected suffit sans attendre la sortie du processus', async () => {
  const boucle = monter();
  await boucle.go();
  await boucle.envoyer(rejet);
  await boucle.envoyer(finErreur);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 2, acteur: { genre: 'codex' } },
    changements: [report],
  });
}, 20_000);

test.each([
  ['claude', undefined],
  ['claude', { ...rejet, statut: 'allowed_warning' }],
  ['codex', { type: 'quota_compte', usedPercent: 99 }],
] as const)(
  'une sortie %s après un tour réussi et sans refus reste un échec de fond (%j)',
  async (genre, mesure) => {
    const boucle = monter({ echelle: `[{ fournisseur: ${genre} }]` });
    await boucle.go();
    await boucle.envoyer({ type: 'turn_end', ok: true });
    if (mesure) await boucle.envoyer(mesure);
    await boucle.envoyer({
      ...sortie,
      message: 'Quota épuisé, usageLimitExceeded, rejected, 100 %.',
    });
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { tentative: 2, acteur: { genre }, echecsFond: 1, echecsEnvironnement: 0 },
      changements: [],
    });
  },
  20_000,
);

test.each(['claude', 'codex'] as const)(
  'un tour %s en erreur avec un motif en texte libre ne suffit pas',
  async (genre) => {
    const boucle = monter({ echelle: `[{ fournisseur: ${genre} }]`, plan: genre });
    await boucle.service.lancer(sujet);
    const agent = boucle.lire().etapeCourante?.agentId;
    expect(agent).toEqual(expect.any(String));
    await boucle.envoyer({ ...finErreur, error: 'usageLimitExceeded : quota à 100 %' });
    expect(boucle.lire()).toMatchObject({
      phase: 'plan',
      etapeCourante: { agentId: agent, acteur: { genre } },
      changements: [],
    });
    expect(boucle.appels()).toHaveLength(1);
  },
  20_000,
);

test('un rejet de la session précédente ne qualifie pas la sortie du nouvel agent', async () => {
  const boucle = monter();
  await boucle.service.lancer(sujet);
  const plan = boucle.lire().etapeCourante!.agentId!;
  await boucle.envoyer(rejet);
  // Le plan est bien terminé, via son artefact de mémoire, malgré le relevé.
  await boucle.finirPlan();
  await boucle.service.go(sujet);
  await boucle.envoyer({ type: 'turn_end', ok: true });
  await boucle.service.traiterEvenementAgent(plan, rejet);
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 2, acteur: { genre: 'claude' }, echecsFond: 1 },
    changements: [],
  });
}, 20_000);

test('sans autre fournisseur installé, le premier blocage escalade quota', async () => {
  const boucle = monter({ presents: ['claude'] });
  await boucle.go();
  await bloquerClaude(boucle);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    changements: [],
  });
  expect(boucle.appels()).toHaveLength(2);
}, 20_000);

test('si le fournisseur du report est bloqué à son tour, la boucle ne revient pas au premier', async () => {
  const boucle = monter();
  await boucle.go();
  await bloquerClaude(boucle);
  expect(boucle.lire().etapeCourante?.acteur?.genre).toBe('codex');
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 100 });
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    changements: [report],
  });
  expect(boucle.appels()).toHaveLength(3);
}, 20_000);

test('un signal après le report conserve son fournisseur et ne rend pas un second report possible', async () => {
  const boucle = monter();
  await boucle.go();
  await bloquerClaude(boucle);
  await boucle.envoyer(signal);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      acteur: { genre: 'codex' },
      echelle: { rang: 1 },
      echecsEnvironnement: 2,
      echecsFond: 0,
    },
    changements: [report],
  });
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 100 });
  await boucle.envoyer(sortie);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    changements: [report],
  });
  expect(boucle.appels()).toHaveLength(4);
}, 20_000);

test('une sortie par signal et un report partagent env_cap et conservent les échecs de fond', async () => {
  const boucle = monter({ envCap: 2 });
  await boucle.go();
  await boucle.gate('fail');
  await boucle.envoyer(signal);
  expect(boucle.lire().etapeCourante).toMatchObject({ echecsFond: 1, echecsEnvironnement: 1 });
  await bloquerClaude(boucle);
  expect(boucle.lire().etapeCourante).toMatchObject({
    acteur: { genre: 'codex' },
    echelle: { rang: 1 },
    echecsEnvironnement: 2,
    echecsFond: 1,
  });
  const appels = boucle.appels().length;
  await boucle.envoyer(signal);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'environnement_repete' },
    changements: [report],
  });
  expect(boucle.appels()).toHaveLength(appels);
}, 20_000);

test('au-delà du plafond déjà consommé par un signal, le quota ne lance aucun report', async () => {
  const boucle = monter({ envCap: 1 });
  await boucle.go();
  await boucle.envoyer(signal);
  await bloquerClaude(boucle);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'environnement_repete' },
    changements: [],
  });
  expect(boucle.appels()).toHaveLength(3);
}, 20_000);

test.each([
  ['aucun fournisseur', 'fournisseur_absent', []],
  ['le dernier dev seulement', 'fournisseur_absent', ['codex']],
  ['les deux fournisseurs', 'quota', ['claude', 'codex']],
] as const)(
  'la revue bloquée après un report du dev ne retourne pas chez son auteur (%s)',
  async (_cas, raison, presents) => {
    const boucle = monter();
    await boucle.go();
    await bloquerClaude(boucle);
    await boucle.gate('pass');
    expect(boucle.lire()).toMatchObject({
      phase: 'revue',
      etapeCourante: { acteur: { genre: 'claude' } },
      changements: expect.arrayContaining([report]),
    });
    boucle.installes.clear();
    for (const fournisseur of presents) boucle.installes.add(fournisseur);
    await bloquerClaude(boucle);
    expect(boucle.lire()).toMatchObject({ phase: 'escalade', escalade: { raison } });
    expect(
      boucle
        .appels()
        .filter(({ role }) => role === 'review')
        .map(({ genre }) => genre),
    ).toEqual(['claude']);
  },
  20_000,
);

test('la revue Codex ne se reporte pas chez Claude après un dev Claude', async () => {
  const boucle = monter();
  await boucle.go();
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'revue',
    etapeCourante: { acteur: { genre: 'codex' } },
  });
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 100 });
  await boucle.envoyer(finErreur);
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    changements: [],
  });
  expect(boucle.appels()).toHaveLength(3);
}, 20_000);

test.each([
  ['seul Codex reste installé', ['codex']],
  ['aucun agent ne reste installé', []],
] as const)(
  'après le report du dev, la première revue exige une voix indépendante (%s)',
  async (_cas, presents) => {
    const boucle = monter();
    await boucle.go();
    await bloquerClaude(boucle);
    expect(boucle.lire().etapeCourante?.acteur?.genre).toBe('codex');
    boucle.installes.clear();
    for (const fournisseur of presents) boucle.installes.add(fournisseur);
    await boucle.gate('pass');
    expect(boucle.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'fournisseur_absent' },
    });
    expect(boucle.appels()).toHaveLength(3);
  },
  20_000,
);

test('une revue à fournisseur unique ne se reporte pas vers un fournisseur apparu après le GO', async () => {
  const boucle = monter({ presents: ['claude'] });
  await boucle.go();
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'revue',
    revueFournisseurUnique: true,
    etapeCourante: { acteur: { genre: 'claude' } },
  });
  const unique = { etape: 'revue', raison: 'fournisseur_unique', fournisseur: 'claude' };
  expect.soft(boucle.lire()).toMatchObject({
    etapeCourante: { revueFournisseurUnique: true },
    changements: [unique],
  });
  boucle.installes.add('codex');
  await bloquerClaude(boucle);
  expect.soft(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    etapeCourante: null,
    historique: expect.arrayContaining([
      expect.objectContaining({
        type: 'revue',
        tentative: 1,
        revueFournisseurUnique: true,
        acteur: expect.objectContaining({ genre: 'claude' }),
      }),
    ]),
    changements: [unique],
  });
  expect(
    boucle
      .appels()
      .filter(({ role }) => role === 'review')
      .map(({ genre }) => genre),
  ).toEqual(['claude']);
}, 20_000);

test('le dev a son propre plafond et son propre droit au report après celui du plan', async () => {
  const boucle = monter({ envCap: 1 });
  await boucle.service.lancer(sujet);
  await bloquerClaude(boucle);
  expect(boucle.lire()).toMatchObject({
    phase: 'plan',
    etapeCourante: { acteur: { genre: 'codex' }, echecsEnvironnement: 1 },
  });
  await boucle.finirPlan();
  await boucle.service.go(sujet);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { acteur: { genre: 'claude' }, echecsEnvironnement: 0 },
  });
  await bloquerClaude(boucle);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { acteur: { genre: 'codex' }, echecsEnvironnement: 1 },
    changements: [{ ...report, etape: 'plan' }, report],
  });
}, 20_000);

test.each([
  ['claude', rejet, { ...rejet, statut: 'allowed' }],
  ['codex', { type: 'quota_compte', usedPercent: 100 }, { type: 'quota_compte', usedPercent: 36 }],
] as const)(
  '73.9 : un relevé rétabli chez %s annule le report avant une sortie non nulle',
  async (fournisseur, epuise, disponible) => {
    const boucle = monter({ echelle: `[{ fournisseur: ${fournisseur} }]` });
    await boucle.go();
    await boucle.envoyer(epuise);
    await boucle.envoyer(disponible);
    await boucle.envoyer(sortie);

    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: {
        acteur: { genre: fournisseur },
        tentative: 2,
        echelle: { rang: 1 },
      },
      changements: [],
    });
    expect(
      boucle
        .appels()
        .filter(({ role }) => role === 'dev')
        .map(({ genre }) => genre),
    ).toEqual([fournisseur, fournisseur]);
  },
  20_000,
);

test.each([['claude', rejet]] as const)(
  '73.9 : un tour réussi rend le quota précédent de %s caduc avant un échec de fond',
  async (fournisseur, epuise) => {
    const boucle = monter({ echelle: `[{ fournisseur: ${fournisseur} }]` });
    await boucle.go();
    const agentId = boucle.lire().etapeCourante?.agentId;
    await boucle.envoyer(epuise);
    // Le handoff manque encore : le tour suivant appartient au même agent.
    await boucle.envoyer({ type: 'turn_end', ok: true });
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { agentId, tentative: 1, echecsFond: 0 },
      changements: [],
    });
    await boucle.envoyer(sortie);

    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: {
        acteur: { genre: fournisseur },
        tentative: 2,
        echelle: { rang: 1 },
        echecsFond: 1,
        echecsEnvironnement: 0,
      },
      changements: [],
    });
  },
  20_000,
);

test('73.9 : rateLimitExceeded suivi d’un tour en échec ne déclenche pas de report', async () => {
  const boucle = monter({ echelle: '[{ fournisseur: codex }, { fournisseur: claude }]' });
  await boucle.go();
  await boucle.envoyer({ ...rejet, kind: 'rateLimitExceeded' });
  await boucle.envoyer(finErreur);
  expect(boucle.lire()).toMatchObject({ changements: [] });
  expect(boucle.appels().filter(({ role, genre }) => role === 'dev' && genre !== 'codex')).toEqual(
    [],
  );
}, 20_000);

test('73.9 : le report survit à un gate rouge jusqu’à la montée d’échelle', async () => {
  const boucle = monter({
    echelle: '[{ fournisseur: claude, modele: sonnet }, { fournisseur: claude, modele: opus }]',
  });
  await boucle.go();
  await bloquerClaude(boucle);
  const echelle = { rang: 1, fournisseur: 'claude', modele: 'sonnet' };
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { acteur: { genre: 'codex' }, echelle, echecsFond: 0, echecsEnvironnement: 1 },
    changements: [report],
  });
  await boucle.gate('fail');
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { acteur: { genre: 'codex' }, echelle, echecsFond: 1, echecsEnvironnement: 1 },
    changements: [report],
  });
  expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'codex' });
  expect(boucle.appels().at(-1)?.modele).toBeUndefined();

  await boucle.gate('fail');
  const echelonSuivant = { rang: 2, fournisseur: 'claude', modele: 'opus' };
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      acteur: { genre: 'claude' },
      echelle: echelonSuivant,
      echecsFond: 0,
    },
    changements: [report, { etape: 'dev', raison: 'echelle', ...echelonSuivant }],
  });
  expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'claude', modele: 'opus' });
}, 20_000);

test('73.10 : la fenêtre Codex à 100 % survit au tour réussi puis déclenche le report sur sortie', async () => {
  const boucle = monter({ echelle: '[{ fournisseur: codex }, { fournisseur: claude }]' });
  await boucle.go();
  const agentId = boucle.lire().etapeCourante?.agentId;
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 100 });
  await boucle.envoyer({ type: 'turn_end', ok: true });
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { agentId, tentative: 1, acteur: { genre: 'codex' } },
    changements: [],
  });
  await boucle.envoyer(sortie);

  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      acteur: { genre: 'claude' },
      tentative: 2,
      echelle: { rang: 1, fournisseur: 'codex' },
      echecsFond: 0,
      echecsEnvironnement: 1,
    },
    changements: [{ ...report, fournisseur: 'claude' }],
  });
  expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'claude' });
}, 20_000);

test('73.10 : un nouveau relevé Codex sous 100 % après le tour réussi laisse la sortie compter au fond', async () => {
  const boucle = monter({ echelle: '[{ fournisseur: codex }, { fournisseur: claude }]' });
  await boucle.go();
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 100 });
  await boucle.envoyer({ type: 'turn_end', ok: true });
  await boucle.envoyer({ type: 'quota_compte', usedPercent: 99 });
  await boucle.envoyer(sortie);

  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      acteur: { genre: 'codex' },
      tentative: 2,
      echelle: { rang: 1 },
      echecsFond: 1,
      echecsEnvironnement: 0,
    },
    changements: [],
  });
  expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'codex' });
}, 20_000);

test.each([
  ['five_hour', 'seven_day', 'codex', [report]],
  ['five_hour', 'five_hour', 'claude', []],
  ['five_hour et seven_day', 'five_hour', 'codex', [report]],
  ['five_hour et seven_day', 'seven_day', 'codex', [report]],
] as const)(
  '73.10 : après refus sur %s, allowed sur %s laisse la sortie relancer chez %s',
  async (refus, fenetre, fournisseur, changements) => {
    const boucle = monter();
    await boucle.go();
    await boucle.envoyer(rejet);
    if (refus === 'five_hour et seven_day') await boucle.envoyer({ ...rejet, kind: 'seven_day' });
    await boucle.envoyer({ ...rejet, statut: 'allowed', kind: fenetre });
    await boucle.envoyer(sortie);

    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: {
        tentative: 2,
        acteur: { genre: fournisseur },
        echelle: { rang: 1 },
        echecsFond: 0,
        echecsEnvironnement: 1,
      },
      changements,
    });
    expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: fournisseur });
  },
  20_000,
);

test.each([
  ['absent', { type: 'quota', statut: 'allowed', resetsAt: null }],
  ['inconnu', { type: 'quota', statut: 'allowed', kind: 'fenetre_inconnue', resetsAt: null }],
] as const)(
  '73.10 : un allowed au type de fenêtre %s conserve le refus five_hour',
  async (_cas, autorisation) => {
    const boucle = monter();
    await boucle.go();
    await boucle.envoyer(rejet);
    await boucle.envoyer(autorisation);
    await boucle.envoyer(sortie);

    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: {
        tentative: 2,
        acteur: { genre: 'codex' },
        echelle: { rang: 1 },
        echecsFond: 0,
        echecsEnvironnement: 1,
      },
      changements: [report],
    });
    expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'codex' });
  },
  20_000,
);

async function sortirPresDuSeuil(
  ecartMs: number,
  evenement: Extract<Evenement, { type: 'exit' }> = sortie,
) {
  let heure = 1_000;
  let monotone = 1_000;
  const boucle = monter({ maintenant: () => heure, delaiDev: 15 });
  // L'import du module laisse Vitest exécuter les autres scénarios si l'export manque.
  const seuil: unknown = Reflect.get(moduleService, 'SEUIL_SORTIE_PRECOCE_MS');
  expect(typeof seuil, 'ServiceBoucle doit exporter SEUIL_SORTIE_PRECOCE_MS').toBe('number');
  if (typeof seuil !== 'number') throw new Error('Seuil de sortie précoce absent');
  expect(seuil / 60_000).toBe(10);
  vi.spyOn(performance, 'now').mockImplementation(() => monotone);
  await boucle.service.lancer(sujet);
  await boucle.finirPlan();

  // L'attente du GO ne compte pas dans la durée de la tentative dev.
  monotone += 5_000;
  await boucle.service.go(sujet);
  monotone += seuil + ecartMs;
  // L'horloge civile et l'horloge monotone donnent des durées de part et d'autre du seuil.
  heure += seuil - ecartMs;
  await boucle.envoyer(evenement);
  return boucle;
}

test('73.10 : une sortie sans tour réussi après dix minutes suit le chemin de l’agent perdu', async () => {
  const boucle = await sortirPresDuSeuil(1_000);

  const vue = boucle.lire();
  expect.soft(vue).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'cannot_evaluate' },
    etapeCourante: null,
    changements: [],
  });
  const tentative = vue.historique.at(-1);
  expect.soft(tentative).toMatchObject({ type: 'dev', tentative: 1, issue: 'cannot_evaluate' });
  expect.soft(tentative).not.toHaveProperty('environnement', 'erreur_lancement');
  expect(boucle.appels().filter(({ role }) => role === 'dev')).toHaveLength(1);
}, 20_000);

test('DM113 : un SIGKILL sans tour réussi après dix minutes relance le dev au même échelon', async () => {
  const boucle = await sortirPresDuSeuil(1_000, { ...signal, signal: 'SIGKILL' });

  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    escalade: null,
    etapeCourante: {
      tentative: 2,
      acteur: { genre: 'claude' },
      echelle: { rang: 1, fournisseur: 'claude', modele: 'sonnet' },
      echecsFond: 0,
      echecsEnvironnement: 1,
    },
    changements: [],
  });
  const devs = boucle.appels().filter(({ role }) => role === 'dev');
  expect(devs).toHaveLength(2);
  expect(devs[1]).toMatchObject({ genre: 'claude', modele: 'sonnet' });
}, 20_000);

test('73.10 : une sortie sans tour réussi avant dix minutes reste une erreur de lancement', async () => {
  const boucle = await sortirPresDuSeuil(-1_000);

  const vue = boucle.lire();
  expect(vue).toMatchObject({
    phase: 'dev',
    etapeCourante: {
      tentative: 2,
      acteur: { genre: 'claude' },
      echelle: { rang: 1 },
      echecsFond: 0,
      echecsEnvironnement: 1,
    },
    changements: [],
  });
  expect(vue.historique.at(-1)).toMatchObject({
    type: 'dev',
    tentative: 1,
    issue: 'cannot_evaluate',
    environnement: 'erreur_lancement',
  });
  expect(boucle.appels().filter(({ role }) => role === 'dev')).toHaveLength(2);
}, 20_000);

test('73.10 : après modification du plan, le nouveau GO reprend le dev reporté chez Codex au même rang', async () => {
  const boucle = monter();
  await boucle.go();
  await bloquerClaude(boucle);
  const echelle = { rang: 1, fournisseur: 'claude', modele: 'sonnet' };
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 2, acteur: { genre: 'codex' }, echelle },
    changements: [report],
  });

  await boucle.page('plan', '\nPréciser le contenu de la note.');
  await boucle.service.tic();
  expect(boucle.lire()).toMatchObject({ phase: 'attente_go' });
  await boucle.service.go(sujet);

  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 3, acteur: { genre: 'codex' }, echelle },
    changements: [report],
  });
  expect(boucle.appels().at(-1)).toMatchObject({ role: 'dev', genre: 'codex' });
}, 20_000);

test('73.10 : la disparition du fournisseur de report depuis le GO escalade fournisseur_absent', async () => {
  const boucle = monter();
  await boucle.go();
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 1, acteur: { genre: 'claude' } },
  });
  expect(boucle.installes.delete('codex')).toBe(true);
  await bloquerClaude(boucle);

  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'fournisseur_absent' },
    etapeCourante: null,
    changements: [],
  });
  expect(boucle.appels().filter(({ role }) => role === 'dev')).toHaveLength(1);
}, 20_000);

test('DM113 : après une escalade fournisseur_absent, le second re-GO abandonne le report', async () => {
  const boucle = monter();
  await boucle.go();
  await bloquerClaude(boucle);
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 2, acteur: { genre: 'codex' } },
    changements: [report],
  });

  expect(boucle.installes.delete('codex')).toBe(true);
  await boucle.page('plan', '\nPréciser le contenu de la note.');
  await boucle.service.tic();
  expect(boucle.lire()).toMatchObject({ phase: 'attente_go' });
  await boucle.service.go(sujet);

  expect.soft(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'fournisseur_absent' },
    etapeCourante: null,
    changements: [report],
  });
  expect(
    boucle
      .appels()
      .filter(({ role }) => role === 'dev')
      .map(({ genre }) => genre),
  ).toEqual(['claude', 'codex']);

  await boucle.page('plan', '\nAjouter un exemple à la note.');
  await boucle.service.tic();
  expect(boucle.lire()).toMatchObject({ phase: 'attente_go' });
  await boucle.service.go(sujet);

  const vue = boucle.lire();
  expect.soft(vue).toMatchObject({
    phase: 'dev',
    escalade: null,
    etapeCourante: {
      acteur: { genre: 'claude' },
      echelle: { rang: 1, fournisseur: 'claude', modele: 'sonnet' },
    },
  });
  if (vue.etapeCourante) expect.soft(vue.etapeCourante).not.toHaveProperty('fournisseurReport');
  expect
    .soft(vue.changements)
    .toEqual([report, expect.objectContaining({ etape: 'dev', raison: 'fournisseur_absent' })]);
  const devs = boucle.appels().filter(({ role }) => role === 'dev');
  expect(devs.map(({ genre }) => genre)).toEqual(['claude', 'codex', 'claude']);
  expect(devs.at(-1)).toMatchObject({ modele: 'sonnet' });
}, 20_000);

test('73.10 : un fournisseur apparu après le GO ne sert jamais de report sur quota', async () => {
  const boucle = monter({ presents: ['claude'] });
  await boucle.go();
  expect(boucle.lire()).toMatchObject({
    phase: 'dev',
    etapeCourante: { tentative: 1, acteur: { genre: 'claude' } },
  });
  boucle.installes.add('codex');
  await bloquerClaude(boucle);

  expect.soft(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'quota' },
    etapeCourante: null,
    changements: [],
  });
  expect(
    boucle
      .appels()
      .filter(({ role }) => role === 'dev')
      .map(({ genre }) => genre),
  ).toEqual(['claude']);
}, 20_000);
