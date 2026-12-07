import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import {
  conditionsMerge,
  evaluerSources,
  type FaitsMerge,
} from '../../src/daemon/boucle/conditions-merge.js';
import { creer } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle } from '../../src/daemon/boucle/etat.js';
import {
  construirePreuve,
  executerMergeDaemon,
  lireSourcesMerge,
  preparerMergeDaemon,
} from '../../src/daemon/boucle/mergeur.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { resolvePaths } from '../../src/daemon/paths.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';

const repo = 'exemple/depot';
const sujetId = 'tp_1';
const boucleId = 'boucle-fictive';
const branche = 'feat/sources';
const numero = 7;
const classique = 'check-classique';
const ruleset = 'check-ruleset';

const exigence = { context: classique, appId: 3 };
const check = { name: classique, app: { id: 3 }, status: 'completed', conclusion: 'success' };
const statutForge = { context: classique, state: 'success' };
const regle = (context: string, integrationId?: number) => ({
  type: 'required_status_checks',
  parameters: { required_status_checks: [{ context, integration_id: integrationId }] },
});
const sources = { exigences: [exigence], checkRuns: [check], statuts: [] };

const casEvaluation: Array<{
  cas: string;
  faits: unknown;
  vraie: boolean;
  raison?: 'attendre' | 'illisible';
}> = [
  { cas: 'App attendue et succès', faits: sources, vraie: true },
  {
    cas: 'statut success forgé et check run attendu absent',
    faits: { ...sources, checkRuns: [], statuts: [statutForge] },
    vraie: false,
  },
  {
    cas: 'statut homonyme même si le check run attendu réussit',
    faits: { ...sources, statuts: [{ ...statutForge, state: 'pending' }] },
    vraie: false,
  },
  {
    cas: 'succès publié par une autre App',
    faits: { ...sources, checkRuns: [{ ...check, app: { id: 5 } }] },
    vraie: false,
  },
  {
    cas: 'autre App homonyme même si le check run attendu réussit',
    faits: { ...sources, checkRuns: [check, { ...check, app: { id: 5 } }] },
    vraie: false,
  },
  {
    cas: 'check attendu absent et autre check réussi',
    faits: { ...sources, checkRuns: [{ ...check, name: 'autre-check' }] },
    vraie: false,
    raison: 'attendre',
  },
  {
    cas: 'check attendu en cours',
    faits: { ...sources, checkRuns: [{ ...check, status: 'in_progress', conclusion: null }] },
    vraie: false,
    raison: 'attendre',
  },
  ...['failure', 'neutral', 'skipped', 'cancelled'].map((conclusion) => ({
    cas: `check attendu terminé avec ${conclusion}`,
    faits: { ...sources, checkRuns: [{ ...check, conclusion }] },
    vraie: false,
  })),
  {
    cas: 'même exigence fixée à deux Apps',
    faits: { ...sources, exigences: [exigence, { ...exigence, appId: 5 }] },
    vraie: false,
  },
  {
    cas: 'même exigence fixée deux fois à la même App',
    faits: { ...sources, exigences: [exigence, exigence] },
    vraie: true,
  },
  ...[undefined, null, -1].map((appId) => ({
    cas: `exigence sans App fixée (${String(appId)})`,
    faits: {
      ...sources,
      exigences: [{ ...exigence, appId }],
      checkRuns: [],
      statuts: [statutForge],
    },
    vraie: false,
  })),
  {
    cas: 'statut sans rapport avec le check requis',
    faits: { ...sources, statuts: [{ ...statutForge, context: 'autre-check' }] },
    vraie: true,
  },
  { cas: 'lecture impossible', faits: null, vraie: false, raison: 'illisible' },
  {
    cas: 'liste des exigences vide',
    faits: { ...sources, exigences: [] },
    vraie: false,
    raison: 'illisible',
  },
  {
    cas: 'exigence mal formée',
    faits: { ...sources, exigences: [{ appId: 3 }] },
    vraie: false,
    raison: 'illisible',
  },
  {
    cas: 'check run mal formé',
    faits: { ...sources, checkRuns: [{ ...check, app: {} }] },
    vraie: false,
    raison: 'illisible',
  },
  {
    cas: 'statut de commit mal formé',
    faits: { ...sources, statuts: [{ context: classique }] },
    vraie: false,
    raison: 'illisible',
  },
];

test.each(casEvaluation)('condition sources : $cas', ({ faits, vraie, raison }) => {
  const tete = 'a'.repeat(40);
  // Forme proposée pour les nouveaux faits, en attendant leur type de production.
  const entree = {
    tete,
    livraison: null,
    gate: null,
    acceptation: null,
    revue: null,
    fournisseurs: null,
    perimetre: null,
    controles: null,
    tetes: null,
    base: null,
    arret: null,
    pr: null,
    protection: null,
    isolation: null,
    ci: {
      headRefOid: tete,
      mergeable: 'MERGEABLE',
      checks: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    },
    sources: faits,
  } satisfies Omit<FaitsMerge, 'sources'> & { sources: unknown };
  const conditions = conditionsMerge(entree as FaitsMerge);
  expect(conditions.find(({ nom }) => nom === 'ci')?.vraie).toBe(true);
  const source = conditions.find(({ nom }) => String(nom) === 'sources');
  expect(
    source,
    'La CI est verte et la condition sources doit rendre son propre verdict',
  ).toMatchObject({
    nom: 'sources',
    vraie,
  });
  expect(source?.raison).toBe(raison);
});

const nettoyages: Array<() => void | Promise<void>> = [];

test('lireSourcesMerge demande seulement le dernier essai du check requis', async () => {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-merge-sources-'));
  nettoyages.push(() => rm(dossier, { recursive: true, force: true }));
  const tete = 'a'.repeat(40);
  const gh = join(dossier, 'gh.cjs');
  const reponses = {
    [`repos/${repo}/rules/branches/main`]: [[]],
    [`repos/${repo}/commits/${tete}/check-runs?filter=latest`]: [{ check_runs: [check] }],
    [`repos/${repo}/commits/${tete}/statuses`]: [[]],
  };
  await writeFile(
    gh,
    `#!${process.execPath}
const [, , commande, route] = process.argv;
const reponses = ${JSON.stringify(reponses)};
if (commande !== 'api' || !Object.hasOwn(reponses, route)) {
  console.error('Route inattendue : ' + route);
  process.exit(1);
}
console.log(JSON.stringify(reponses[route]));
`,
    { mode: 0o700 },
  );
  vi.stubEnv('AID_GH_BIN', gh);

  await expect(
    lireSourcesMerge(dossier, repo, 'main', tete, {
      strict: true,
      checks: [{ context: classique, app_id: 3 }],
    }),
  ).resolves.toEqual(sources);
});

test.each([
  { cas: 'seuls', checks: {}, vraie: false },
  {
    cas: 'doublés de checks épinglés',
    checks: { checks: [{ context: classique, app_id: 3 }] },
    vraie: true,
  },
])('protection classique avec des contexts $cas', async ({ checks, vraie }) => {
  const montage = await preparer('ci');
  await montage.configurer({ [montage.routes.regles]: [] });

  const faits = await lireSourcesMerge(montage.dossier, repo, 'main', montage.tete, {
    strict: true,
    contexts: [classique],
    ...checks,
  });

  expect.soft(faits.exigences).toEqual(vraie ? [exigence] : [{ context: classique }]);
  expect(evaluerSources(faits)).toEqual(
    vraie ? { issue: true } : { issue: false, check: classique },
  );
});

afterEach(async () => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function preparer(sousEtat: 'ci' | 'merger', manifestes?: { go: string; tete: string }) {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-merge-sources-'));
  nettoyages.push(() => rm(dossier, { recursive: true, force: true }));
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  const { clone: depot } = makeOriginAndClone(dossier);
  const manifeste = 'boucle: { livraison: preuves, strategie_merge: squash }';
  commitFile(depot, 'agent.yml', manifestes?.go ?? manifeste);
  const go = sh(depot, 'rev-parse', 'HEAD');
  if (manifestes) commitFile(depot, 'agent.yml', manifestes.tete);
  const tete = sh(depot, 'rev-parse', 'HEAD');
  sh(depot, 'push', '-q', 'origin', `${go}:main`, `HEAD:${branche}`);
  sh(depot, 'switch', '-qc', branche);

  const protection = `repos/${repo}/branches/main/protection`;
  const regles = `repos/${repo}/rules/branches/main`;
  const checks = `repos/${repo}/commits/${tete}/check-runs`;
  const statuts = `repos/${repo}/commits/${tete}/statuses`;
  const fichierReponses = join(dossier, 'reponses.json');
  const journal = join(dossier, 'gh.jsonl');
  const gh = join(dossier, 'gh.cjs');
  const reponses = {
    [protection]: {
      required_status_checks: { strict: true, checks: [{ context: classique, app_id: 3 }] },
    },
    [regles]: [regle(ruleset, 5)],
    [checks]: { total_count: 2, check_runs: [check, { ...check, name: ruleset, app: { id: 5 } }] },
    [statuts]: [],
  };
  const configurer = (modifications: Record<string, unknown> = {}) =>
    writeFile(fichierReponses, JSON.stringify({ ...reponses, ...modifications }));

  await configurer();
  await writeFile(journal, '');
  await writeFile(
    gh,
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(journal)}, JSON.stringify(args) + '\\n');
const reponses = JSON.parse(readFileSync(${JSON.stringify(fichierReponses)}, 'utf8'));
if (args[0] === 'api') {
  const route = args.find(arg => arg.startsWith('repos/'))?.split('?')[0];
  if (!Object.hasOwn(reponses, route)) process.exit(1);
  const reponse = reponses[route];
  if (reponse === null) process.exit(1);
  console.log(JSON.stringify(args.includes('--slurp') ? [reponse] : reponse));
} else if (args[0] === 'pr' && args[1] === 'view' && args[2] === '${numero}') {
  const vue = ${JSON.stringify({
    number: numero,
    headRefOid: tete,
    baseRefName: 'main',
    headRefName: branche,
    isDraft: false,
    isCrossRepository: false,
    headRepository: { nameWithOwner: repo },
    mergeable: 'MERGEABLE',
    state: 'OPEN',
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'autre-check', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
  })};
  const statuts = reponses[${JSON.stringify(statuts)}];
  if (Array.isArray(statuts)) {
    for (const { context, state } of statuts) {
      vue.statusCheckRollup.push({ __typename: 'StatusContext', context, state: state.toUpperCase() });
    }
  }
  console.log(JSON.stringify(vue));
} else if (args[0] !== 'pr' || args[1] !== 'merge') {
  process.exit(1);
}
`,
    { mode: 0o700 },
  );
  vi.stubEnv('AID_GH_BIN', gh);
  const appels = async () =>
    (await readFile(journal, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as string[]);

  const db = openDb(join(dossier, 'test.sqlite'));
  nettoyages.push(() => {
    db.close();
  });
  seedTopic(db);
  db.prepare('UPDATE topics SET worktree = ?, pr_number = ? WHERE id = ?').run(
    depot,
    numero,
    sujetId,
  );
  const etat: EtatBoucle & { go: string } = {
    phase: 'merge_en_cours',
    livraison: 'preuves',
    tete,
    go,
    empreintePlan: null,
    acceptation: true,
    gate: null,
    revue: null,
    redevCap: 1,
    redevs: 0,
    etapes: [
      {
        type: 'merge',
        tentative: 1,
        sousEtat,
        debut: 0,
        echeance: null,
        agentId: null,
        issue: null,
        preuve: construirePreuve(repo, tete, go, tete, [], go, 0, ['75.5'], 0, 0),
      },
    ],
  };
  creer(db, { id: boucleId, sujetId, etat });
  return { db, dossier, tete, configurer, appels, routes: { protection, regles, checks, statuts } };
}

function routesApi(appels: string[][]) {
  return appels
    .filter(([commande]) => commande === 'api')
    .flatMap((args) =>
      args.filter((arg) => arg.startsWith('repos/')).map((arg) => arg.split('?')[0]),
    );
}

function creerService({ db, dossier }: Awaited<ReturnType<typeof preparer>>) {
  const store = new EventStore(db);
  const queue = new WorkspaceQueue();
  const mirror = new MemoryMirror(join(dossier, 'memoire'));
  vi.spyOn(mirror, 'scheduleCommit').mockImplementation(() => {});
  const memory = new MemoryService({ store: new MemoryStore(db), mirror, events: store, queue });
  const porte = creerPorte({
    db,
    config: DEFAULT_CONFIG,
    file: () => null,
    actions: creerActionsConfirmation({
      db,
      config: DEFAULT_CONFIG,
      actions: { store, queue, paths: resolvePaths(join(dossier, 'aid')) },
      engine: new StructuralService({ engine: 'off' }),
    }),
  });
  const service = new ServiceBoucle({
    db,
    memory,
    porte,
    agents: {
      lancer: async () => {
        throw new Error('Aucun agent ne doit être lancé');
      },
      arreter: async () => {},
      ecrire: async () => {},
    },
  });
  nettoyages.push(() => service.fermer());
  return service;
}

test.each([
  { cas: 'les deux exigences sont satisfaites', garder: [classique, ruleset], vraie: true },
  {
    cas: 'il manque le check de la protection classique',
    garder: [ruleset],
    vraie: false,
    raison: 'attendre',
  },
  { cas: 'il manque le check du ruleset', garder: [classique], vraie: false, raison: 'attendre' },
  {
    cas: 'un ruleset sans intégration fixée refuse son check',
    garder: [classique],
    regles: [regle(ruleset)],
    vraie: false,
  },
  {
    cas: 'la protection classique et le ruleset fixent deux Apps pour le même check',
    garder: [classique],
    regles: [regle(classique, 5)],
    vraie: false,
  },
  {
    cas: 'un statut forgé remplace le check classique',
    garder: [ruleset],
    statuts: [statutForge],
    vraie: false,
  },
  {
    cas: 'une lecture échoue',
    garder: [classique, ruleset],
    statuts: null,
    vraie: false,
    raison: 'illisible',
  },
  {
    cas: 'la réponse GitHub est mal formée',
    garder: [classique, ruleset],
    statuts: {},
    vraie: false,
    raison: 'illisible',
  },
])(
  'lecture des faits GitHub : $cas',
  async ({ garder, regles = [regle(ruleset, 5)], statuts = [], vraie, raison }) => {
    const montage = await preparer('ci');
    const runs = [check, { ...check, name: ruleset, app: { id: 5 } }].filter(({ name }) =>
      garder.includes(name),
    );
    await montage.configurer({
      [montage.routes.checks]: { total_count: runs.length, check_runs: runs },
      [montage.routes.statuts]: statuts,
      [montage.routes.regles]: regles,
    });
    const service = creerService(montage);

    await service.tic();

    const conditions = service.lire(sujetId).conditions;
    expect(conditions?.find(({ nom }) => nom === 'ci')?.vraie).toBe(true);
    const source = conditions?.find(({ nom }) => String(nom) === 'sources');
    expect.soft(source).toMatchObject({ nom: 'sources', vraie });
    expect.soft(source?.raison).toBe(raison);
    expect(routesApi(await montage.appels())).toEqual(
      expect.arrayContaining(Object.values(montage.routes)),
    );
  },
);

test('executerMergeDaemon relit les sources et refuse le statut forgé avant gh pr merge', async () => {
  const { db, tete, configurer, appels, routes } = await preparer('merger');
  const params = await preparerMergeDaemon(db, sujetId, { type: 'daemon', boucleId, tete });
  const debut = (await appels()).length;
  await configurer({
    [routes.checks]: { total_count: 1, check_runs: [{ ...check, name: ruleset, app: { id: 5 } }] },
    [routes.statuts]: [statutForge],
  });

  await expect.soft(executerMergeDaemon(db, params)).rejects.toThrow(classique);

  const relecture = (await appels()).slice(debut);
  expect
    .soft(relecture.filter(([commande, action]) => commande === 'pr' && action === 'merge'))
    .toEqual([]);
  expect(routesApi(relecture)).toEqual(expect.arrayContaining(Object.values(routes)));
});

test.each([{ exigences: [] }, { exigences: sources.exigences }])(
  'nom attendu absent des exigences : $exigences',
  ({ exigences }) => {
    expect(evaluerSources({ ...sources, exigences }, ['check-manquant'])).toEqual({
      issue: false,
      raison: 'non requis',
      check: 'check-manquant',
    });
  },
);

test('refuse un nom attendu requis sans App épinglée', () => {
  expect(evaluerSources({ ...sources, exigences: [{ context: classique }] }, [classique])).toEqual({
    issue: false,
    check: classique,
  });
});

test('une liste vide conserve l’évaluation des checks requis', () => {
  expect(evaluerSources(sources, [])).toEqual({ issue: true });
});

test('évalue aussi un check requis hors de la liste attendue', () => {
  expect(
    evaluerSources({ ...sources, exigences: [exigence, { context: ruleset, appId: 5 }] }, [
      classique,
    ]),
  ).toEqual({ issue: 'attendre', check: ruleset });
});

const manifestesChecks = {
  go: 'boucle: { livraison: preuves, strategie_merge: squash, checks_attendus: [check-manquant] }',
  tete: 'boucle: { livraison: preuves, strategie_merge: squash, checks_attendus: [check-classique] }',
};

test('le service juge les sources avec les noms du GO', async () => {
  const service = creerService(await preparer('ci', manifestesChecks));
  await service.tic();
  expect(service.lire(sujetId).conditions?.find(({ nom }) => nom === 'sources')).toMatchObject({
    vraie: false,
    raison: 'non requis',
    check: 'check-manquant',
  });
});

test('le mergeur relit les noms du GO juste avant la fusion', async () => {
  const { db, tete, appels } = await preparer('merger', manifestesChecks);
  const params = await preparerMergeDaemon(db, sujetId, { type: 'daemon', boucleId, tete });
  await expect.soft(executerMergeDaemon(db, params)).rejects.toThrow(/check-manquant.*non requis/);
  expect(
    (await appels()).some(([commande, action]) => commande === 'pr' && action === 'merge'),
  ).toBe(false);
});
