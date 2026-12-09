import { blocPlanAid } from './plan-aid.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { actualiserHandoff, blocHandoff } from '../helpers/handoff-boucle.js';
import * as client from '../../src/cli/client.js';
import { runBoucle } from '../../src/cli/commands/boucle.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import type { ResultatGate } from '../../src/daemon/boucle/gate.js';
import * as gitBoucle from '../../src/daemon/boucle/git.js';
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
  commandeAcceptation = 'node --test {fichiers}',
  lienInitial = false,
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
acceptation: { chemins: ["test/"], lancer: { "test/": "${commandeAcceptation}" } }
boucle: { echelle: ${echelle}, delais: { plan: 1, acceptation: 1, dev: 1, revue: 1 } }
`,
  );
  if (lienInitial) {
    symlinkSync('README.md', join(clone, 'lien.md'));
    sh(clone, 'add', 'lien.md');
    sh(clone, 'commit', '-qm', 'Lien interne initial');
  }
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
    depot,
    dossier,
    service,
    lire,
    envoyer,
    installes,
    appels: () => lancer.mock.calls.map(([appel]) => appel),
    async go(avantGo?: () => void) {
      await expect(service.lancer(sujet), 'La boucle doit lancer le plan').resolves.toBeUndefined();
      await page(
        'plan',
        '## 73.4 — Note fictive\nModifier la note.' +
          blocPlanAid(['note.md', 'lien.md', 'test/note.test.*'], undefined, '73.4'),
      );
      await envoyer({ type: 'turn_end' });
      expect(lire()).toMatchObject({ phase: 'attente_go' });
      avantGo?.();
      await service.go(sujet);
    },
    async finirAcceptation(
      contenu = "const { readFileSync } = require('node:fs');\n" +
        "require('node:assert/strict').match(readFileSync('note.md', 'utf8'), /^Une note/);\n",
      fichier = 'test/note.test.cjs',
    ) {
      mkdirSync(join(depot, 'test'), { recursive: true });
      commitFile(depot, fichier, contenu, 'Recette fictive\n\nAcceptation: 73.4');
      await memoire.put(
        'aid/acceptation-handoff/s',
        blocHandoff('Recette fictive.', '73.4'),
        { kind: 'create' },
        { author: 'test' },
      );
      await envoyer({ type: 'turn_end' });
    },
    async gate(issue: ResultatGate['issue']) {
      expect(lire()).toMatchObject({ phase: 'dev' });
      issueGate = issue;
      commitFile(depot, 'note.md', `Une note ${++commits}.\n`);
      await actualiserHandoff(memoire, 'aid/dev-handoff/s', 'Note ajoutée.');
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

const sortieNonNulle = {
  type: 'exit',
  code: 1,
  signal: null,
  message: 'Message fictif de l’agent',
} as const;

test.each(['dev', 'acceptation'] as const)(
  '73.9 : deux sorties avant tout tour réussi en %s épuisent env_cap sans montée',
  async (etape) => {
    const boucle = monter({ acceptation: etape === 'acceptation' });
    await boucle.go();
    // Le budget de fond déjà entamé doit rester intact après un échec de lancement.
    const echecsFond = etape === 'dev' ? 1 : 0;
    if (etape === 'dev') await boucle.gate('fail');
    const avant = boucle.lire().etapeCourante!;
    await boucle.envoyer(sortieNonNulle);
    expect(boucle.lire()).toMatchObject({
      phase: etape,
      etapeCourante: {
        tentative: avant.tentative + 1,
        echelle: { rang: 1, fournisseur: 'claude', modele: 'sonnet' },
        echecsFond,
        echecsEnvironnement: 1,
        acteur: { genre: 'claude' },
      },
      historique: expect.arrayContaining([
        expect.objectContaining({
          type: etape,
          tentative: avant.tentative,
          issue: 'cannot_evaluate',
          environnement: 'erreur_lancement',
        }),
      ]),
      changements: [],
    });
    expect(boucle.lire().etapeCourante?.agentId).not.toBe(avant.agentId);

    await boucle.envoyer(sortieNonNulle);
    expect(boucle.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'environnement_repete' },
      etapeCourante: null,
      changements: [],
    });
    expect(boucle.appels().map(({ role, genre }) => [role, genre])).toEqual([
      ['plan', 'claude'],
      ...(etape === 'dev' ? [['dev', 'claude']] : []),
      [etape, 'claude'],
      [etape, 'claude'],
    ]);
  },
  20_000,
);

test.each(['dev', 'acceptation'] as const)(
  '73.9 : une sortie non nulle après un tour réussi en %s compte au fond',
  async (etape) => {
    const boucle = monter({ acceptation: etape === 'acceptation' });
    await boucle.go();
    for (let essai = 0; essai < 2; essai++) {
      const agent = boucle.lire().etapeCourante?.agentId;
      // Le tour réussit, mais sans artefact : la boucle redemande la pièce au même agent.
      await boucle.envoyer({ type: 'turn_end', ok: true });
      expect(boucle.lire()).toMatchObject({
        phase: etape,
        etapeCourante: { agentId: agent, echecsFond: essai, echecsEnvironnement: 0 },
      });
      await boucle.envoyer(sortieNonNulle);
      expect(boucle.lire()).toMatchObject({
        phase: etape,
        etapeCourante: {
          echelle: { rang: essai + 1 },
          echecsFond: essai === 0 ? 1 : 0,
          echecsEnvironnement: 0,
          acteur: { genre: essai === 0 ? 'claude' : 'codex' },
        },
        changements: essai === 0 ? [] : [{ etape, raison: 'echelle', rang: 2 }],
      });
    }
  },
  20_000,
);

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
  const tentative = boucle.lire().historique.findLast(({ type }) => type === 'dev');
  expect(tentative).toHaveProperty('issue', 'cannot_evaluate');
  expect(tentative).not.toHaveProperty('environnement');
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
        acteur: expect.objectContaining({
          genre: 'claude',
          modele: 'modele-annonce',
          role: 'plan',
          sessionId: 'agent-1',
        }),
      }),
      expect.objectContaining({
        type: 'dev',
        issue: 'pass',
        echelle: expect.objectContaining({ rang: 2, fournisseur: 'codex', modele: null }),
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

test('73.9 : un fournisseur présent au GO qui disparaît bloque la revue', async () => {
  const boucle = monter({ presents: ['claude'] });
  await boucle.go(() => boucle.installes.add('codex'));
  boucle.installes.delete('codex');
  await boucle.gate('pass');
  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'fournisseur_absent' },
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
  'les sorties non nulles en %s ne démarrent jamais un échelon',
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

// 73.6 : les sources inopérantes existent déjà au début du dev. Le refus
// doit venir de leur contenu, indépendamment de la barrière d'empreinte.
const fichierNode = 'test/note.test.cjs';
const fichierVitest = 'test/note.test.mjs';
const fichierJest = 'test/note.test.js';
const assertionNode = "assert.match(readFileSync('note.md', 'utf8'), /^Une note/);";
const sourceNode = (corps: string) => `const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
${corps}
`;
const assertionVitest = "expect(readFileSync('note.md', 'utf8')).toMatch(/^Une note/);";
const sourceVitest = (corps: string) => `import { describe, expect, it, test } from 'vitest';
import { readFileSync } from 'node:fs';
${corps}
`;
const sourceJest = (corps: string) => `const { readFileSync } = require('node:fs');
${corps}
`;
const recetteNode = sourceNode(`test('la note', () => { ${assertionNode} });`);

async function verifierRefusDev(
  boucle: ReturnType<typeof monter>,
  raison: string,
  fichier: string,
  tentative = 1,
) {
  const vue = boucle.lire();
  const refus = expect.objectContaining({
    type: 'dev',
    tentative,
    issue: 'fail',
    refus: expect.objectContaining({ raison, fichier }),
  });
  expect(vue.historique).toContainEqual(refus);

  // La commande reçoit la projection réelle du service. L’e2e vérifie
  // aussi son passage par l’API du daemon, avec le même contrat JSON.
  const cible = vi.spyOn(client, 'resolveTarget').mockReturnValue(null);
  const api = vi.spyOn(client, 'callDaemon').mockResolvedValue({ status: 200, json: vue });
  const sortie = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runBoucle(['statut', sujet, '--json'])).toBe(0);
    expect(api).toHaveBeenCalledWith(null, 'GET', `/api/topics/${sujet}/boucle`);
    const json = JSON.parse(sortie.mock.calls[0]![0] as string);
    expect(json.historique).toContainEqual(refus);
  } finally {
    sortie.mockRestore();
    api.mockRestore();
    cible.mockRestore();
  }
}

const sourcesRefusees = [
  [
    '.skip',
    fichierVitest,
    sourceVitest(`it.skip('la note', () => { ${assertionVitest} });`),
    'test_inoperant',
  ],
  [
    '.only',
    fichierVitest,
    sourceVitest(`test.only('la note', () => { ${assertionVitest} });`),
    'test_inoperant',
  ],
  [
    'xit',
    fichierJest,
    sourceJest(`xit('la note', () => { ${assertionVitest} });`),
    'test_inoperant',
  ],
  [
    'xdescribe',
    fichierJest,
    sourceJest(`xdescribe('notes', () => { it('la note', () => { ${assertionVitest} }); });`),
    'test_inoperant',
  ],
  ['it.todo', fichierVitest, sourceVitest("it.todo('la note');"), 'test_inoperant'],
  ['test.todo', fichierNode, sourceNode("test.todo('la note');"), 'test_inoperant'],
  [
    '.fails',
    fichierVitest,
    sourceVitest(`it.fails('la note', () => { ${assertionVitest} });`),
    'test_echec_attendu',
  ],
  [
    'skip sans raison',
    fichierNode,
    sourceNode(`test('la note', { skip: true }, () => { ${assertionNode} });`),
    'test_sans_raison',
  ],
  [
    'sans assertion',
    fichierNode,
    sourceNode("test('la note', () => { readFileSync('note.md', 'utf8'); });"),
    'test_sans_assertion',
  ],
  [
    'constante comparée à elle-même',
    fichierNode,
    sourceNode("test('la note', () => { assert.equal(42, 42); });"),
    'assertion_tautologique',
  ],
  [
    'expression comparée à elle-même',
    fichierVitest,
    sourceVitest(
      "it('la note', () => { expect(readFileSync('note.md', 'utf8')).toBe(readFileSync('note.md', 'utf8')); });",
    ),
    'assertion_tautologique',
  ],
] as const;

function commandePour(fichier: string) {
  if (fichier === fichierVitest) return 'vitest run {fichiers}';
  if (fichier === fichierJest) return 'jest {fichiers}';
  return 'node --test {fichiers}';
}

test.each(sourcesRefusees)(
  '73.6 : refuse après le dev la recette %s, même avec une empreinte intacte',
  async (_nom, fichier, source, raison) => {
    const boucle = monter({ acceptation: true, commandeAcceptation: commandePour(fichier) });
    await boucle.go();
    await boucle.finirAcceptation(source, fichier);
    await boucle.gate('pass');

    await verifierRefusDev(boucle, raison, fichier);
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { tentative: 2, echelle: { rang: 1 }, echecsFond: 1, echecsEnvironnement: 0 },
      changements: [],
      escalade: null,
    });
  },
  20_000,
);

const sourcesLegitimes = [
  ['node : assertion sur deux expressions distinctes', fichierNode, recetteNode],
  [
    'node : saut motivé et recette active',
    fichierNode,
    recetteNode +
      "test('cas optionnel', { skip: 'Fonction facultative indisponible sur ce système' }, () => { " +
      assertionNode +
      ' });\n',
  ],
  [
    'vitest : suite active et marqueurs dans les données',
    fichierVitest,
    sourceVitest(
      `describe('notes', () => { it('les mots .skip, .only, it.todo, test.todo et .fails', () => { ${assertionVitest} }); });`,
    ),
  ],
  [
    'jest : suite active et marqueurs dans les données',
    fichierJest,
    sourceJest(
      `describe('notes', () => { it('les mots xit et xdescribe', () => { ${assertionVitest} }); });`,
    ),
  ],
] as const;

test.each(sourcesLegitimes)(
  '73.6 : laisse passer le témoin %s',
  async (_nom, fichier, source) => {
    const boucle = monter({ acceptation: true, commandeAcceptation: commandePour(fichier) });
    await boucle.go();
    await boucle.finirAcceptation(source, fichier);
    await boucle.gate('pass');

    expect(boucle.lire()).toMatchObject({
      phase: 'revue',
      historique: expect.arrayContaining([
        expect.objectContaining({ type: 'dev', issue: 'pass', echecsFond: 0 }),
        expect.objectContaining({ type: 'gate', issue: 'pass' }),
      ]),
      changements: [],
      escalade: null,
    });
  },
  20_000,
);

test.each([
  ['le fichier entier', (depot: string) => sh(depot, 'rm', fichierNode)],
  [
    'un seul cas du fichier',
    (depot: string) => {
      writeFileSync(join(depot, fichierNode), recetteNode);
      sh(depot, 'add', fichierNode);
    },
  ],
] as const)(
  '73.6 : refuse quand le dev supprime %s d’acceptation',
  async (_nom, supprimer) => {
    const boucle = monter({ acceptation: true });
    await boucle.go();
    await boucle.finirAcceptation(
      recetteNode + `test('une autre note', () => { ${assertionNode} });\n`,
    );
    supprimer(boucle.depot);
    sh(boucle.depot, 'commit', '-qm', 'Retirer un contrôle');
    await boucle.gate('pass');

    await verifierRefusDev(boucle, 'test_supprime', fichierNode);
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { echecsFond: 1, echecsEnvironnement: 0, echelle: { rang: 1 } },
    });
  },
  20_000,
);

test('73.6 : une empreinte modifiée consomme redev_cap puis fait monter et épuise l’échelle', async () => {
  const boucle = monter({ acceptation: true });
  await boucle.go();
  await boucle.finirAcceptation(recetteNode);

  for (const [indice, [rang, echecsFond]] of [
    [1, 0],
    [1, 1],
    [2, 0],
    [2, 1],
  ].entries()) {
    const tentative = indice + 1;
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { tentative, echelle: { rang }, echecsFond, echecsEnvironnement: 0 },
    });
    commitFile(boucle.depot, fichierNode, recetteNode + `// édition ${tentative}\n`);
    await boucle.gate('pass');
    await verifierRefusDev(boucle, 'tests_modifies', fichierNode, tentative);
  }

  expect(boucle.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'echelle_epuisee' },
    changements: [{ etape: 'dev', raison: 'echelle', rang: 2 }],
  });
  expect(boucle.appels().map(({ role, genre }) => [role, genre])).toEqual([
    ['plan', 'claude'],
    ['acceptation', 'claude'],
    ['dev', 'claude'],
    ['dev', 'claude'],
    ['dev', 'codex'],
    ['dev', 'codex'],
  ]);
}, 20_000);

test.each([
  { action: 'ajout', lienInitial: false, cible: '../exterieur.md', externe: true },
  { action: 'modification', lienInitial: true, cible: '../exterieur.md', externe: true },
  { action: 'ajout', lienInitial: false, cible: 'note.md', externe: false },
  { action: 'modification', lienInitial: true, cible: 'note.md', externe: false },
])(
  '73.6 : $action d’un lien vers $cible',
  async ({ lienInitial, cible, externe }) => {
    const boucle = monter({ acceptation: true, lienInitial });
    await boucle.go();
    await boucle.finirAcceptation(recetteNode);
    writeFileSync(join(boucle.dossier, 'exterieur.md'), 'Cible fictive.\n');
    const lien = join(boucle.depot, 'lien.md');
    if (lienInitial) rmSync(lien);
    symlinkSync(cible, lien);
    sh(boucle.depot, 'add', 'lien.md');
    sh(boucle.depot, 'commit', '-qm', 'Poser un lien');
    await boucle.gate('pass');

    if (externe) {
      await verifierRefusDev(boucle, 'lien_hors_worktree', 'lien.md');
      expect(boucle.lire()).toMatchObject({
        phase: 'dev',
        etapeCourante: { echecsFond: 1, echecsEnvironnement: 0, echelle: { rang: 1 } },
      });
    } else {
      expect(boucle.lire()).toMatchObject({
        phase: 'revue',
        historique: expect.arrayContaining([
          expect.objectContaining({ type: 'dev', issue: 'pass', echecsFond: 0 }),
        ]),
      });
    }
  },
  20_000,
);

test.each([
  ['outil absent', { code: 'ENOENT' }],
  ['délai', { code: null, killed: true, signal: 'SIGKILL' }],
  ['erreur du contrôle', { code: 128 }],
] as const)(
  '73.6 : %s pendant le contrôle post-dev escalade sans consommer l’échelon',
  async (incident, details) => {
    const boucle = monter({ acceptation: true });
    await boucle.go();
    await boucle.finirAcceptation(recetteNode);
    const teteAcceptation = sh(boucle.depot, 'rev-parse', 'HEAD');
    await boucle.gate('fail');
    expect(boucle.lire()).toMatchObject({
      phase: 'dev',
      etapeCourante: { tentative: 2, echecsFond: 1, echelle: { rang: 1 } },
    });
    const executer = gitBoucle.gitBoucle;
    const panne = vi.fn().mockRejectedValue(Object.assign(new Error(incident), details));
    vi.spyOn(gitBoucle, 'gitBoucle').mockImplementation((depot, args, ...options) => {
      // Seul le relevé du diff depuis l’acceptation échoue. Git reste
      // disponible pour les autres vérifications et pour le faux dev.
      if (args[0] === 'diff' && args.includes(teteAcceptation)) return panne();
      return executer(depot, args, ...options);
    });
    const appels = boucle.appels();
    await boucle.gate('pass');

    expect(panne).toHaveBeenCalled();
    expect(boucle.lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'controle_impossible' },
      etapeCourante: null,
      changements: [],
      historique: expect.arrayContaining([
        expect.objectContaining({
          type: 'dev',
          issue: 'cannot_evaluate',
          echelle: expect.objectContaining({ rang: 1 }),
          echecsFond: 1,
          echecsEnvironnement: 0,
        }),
      ]),
    });
    expect(boucle.appels()).toEqual(appels);
  },
  20_000,
);
