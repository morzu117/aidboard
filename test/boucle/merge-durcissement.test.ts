import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { creer } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle, Tentative } from '../../src/daemon/boucle/etat.js';
import {
  construirePreuve,
  executerMergeDaemon,
  ouvrirPr,
  preparerMergeDaemon,
} from '../../src/daemon/boucle/mergeur.js';
import * as reglages from '../../src/daemon/boucle/reglages.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { openDb } from '../../src/daemon/db.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { resolvePaths } from '../../src/daemon/paths.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';

const sujetId = 'tp_1';
const boucleId = 'boucle-fictive';
const branche = 'feat/s';
const numero = 7;
const repo = 'exemple/depot';
const url = `https://example.com/${repo}/pull/${numero}`;
const nettoyages: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function preparerDossier() {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-merge-durcissement-'));
  nettoyages.push(() => rm(dossier, { recursive: true, force: true }));
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  return dossier;
}

async function poserFauxGh(dossier: string, vue: object = {}) {
  const journal = join(dossier, 'gh.jsonl');
  const executable = join(dossier, 'gh.cjs');
  await writeFile(journal, '');
  await writeFile(
    executable,
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const journal = ${JSON.stringify(journal)};
const args = process.argv.slice(2);
const creation = readFileSync(journal, 'utf8').includes('["pr","create",');
appendFileSync(journal, JSON.stringify(args) + '\\n');
const commande = args.slice(0, 2).join(' ');
switch (commande) {
  case 'pr list':
    console.log(JSON.stringify(creation ? [${JSON.stringify({ number: numero, url })}] : []));
    break;
  case 'pr view':
    console.log(${JSON.stringify(JSON.stringify(vue))});
    break;
  case 'pr create':
  case 'pr merge':
    break;
  default:
    if (args[0] !== 'api') process.exit(1);
    if (args.some(arg => arg.includes('/rules/branches/'))) {
      console.log(JSON.stringify([[{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check-fictif', integration_id: 3 }] } }]]));
      break;
    }
    if (args.some(arg => arg.includes('/check-runs?'))) {
      console.log(JSON.stringify([{ total_count: 1, check_runs: [{ name: 'check-fictif', app: { id: 3 }, status: 'completed', conclusion: 'success' }] }]));
      break;
    }
    if (args.some(arg => arg.endsWith('/statuses'))) {
      console.log(JSON.stringify([[]]));
      break;
    }
    console.log(JSON.stringify({ required_status_checks: { strict: true } }));
}
`,
    { mode: 0o700 },
  );
  vi.stubEnv('AID_GH_BIN', executable);
  return async (action: string) =>
    (await readFile(journal, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as string[])
      .filter(([outil, commande]) => outil === 'pr' && commande === action);
}

async function preparerBoucle(sousEtat: 'ci' | 'merger', state?: string) {
  const dossier = await preparerDossier();
  const { clone: depot } = makeOriginAndClone(dossier);
  commitFile(depot, 'agent.yml', 'boucle: { livraison: preuves, strategie_merge: squash }');
  const tete = sh(depot, 'rev-parse', 'HEAD');
  sh(depot, 'push', '-q', 'origin', 'HEAD:main', `HEAD:${branche}`);
  sh(depot, 'switch', '-qc', branche);
  const appelsGh = await poserFauxGh(dossier, {
    number: numero,
    headRefOid: tete,
    baseRefName: 'main',
    headRefName: branche,
    isDraft: false,
    isCrossRepository: false,
    headRepository: { nameWithOwner: repo },
    mergeable: 'MERGEABLE',
    state: 'OPEN',
    statusCheckRollup: state ? [{ __typename: 'StatusContext', state }] : [],
  });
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
  const etape: Tentative = {
    type: 'merge',
    tentative: 1,
    sousEtat,
    debut: 0,
    echeance: null,
    agentId: null,
    issue: null,
    ...(sousEtat === 'merger' && {
      preuve: construirePreuve(repo, tete, tete, tete, [], tete, 0, ['71.6'], 0, 0),
    }),
  };
  const etat: EtatBoucle & { go: string } = {
    phase: 'merge_en_cours',
    livraison: 'preuves',
    tete,
    go: tete,
    empreintePlan: null,
    acceptation: true,
    gate: null,
    revue: null,
    redevCap: 1,
    redevs: 0,
    etapes: [etape],
  };
  creer(db, { id: boucleId, sujetId, etat });
  return { dossier, depot, tete, db, appelsGh };
}

test.each(['merge', 'squash', 'admin'] as const)(
  'le dernier contrôle de stratégie avant gh pr merge traite %s',
  async (strategie) => {
    const { db, depot, tete, appelsGh } = await preparerBoucle('merger');
    const duGo = await reglages.lireReglagesBoucle(depot, tete);
    const params = await preparerMergeDaemon(db, sujetId, { type: 'daemon', boucleId, tete });

    // La valeur injectée correspond aussi aux paramètres relus. Le contrôle du
    // manifeste et la comparaison des paramètres ne peuvent donc pas la rejeter.
    const strategieRelue = strategie as typeof duGo.strategieMerge;
    vi.spyOn(reglages, 'lireReglagesBoucle').mockResolvedValue({
      ...duGo,
      strategieMerge: strategieRelue,
    });
    const execution = executerMergeDaemon(db, { ...params, strategie: strategieRelue });

    if (strategie === 'admin') {
      const [resultat] = await Promise.allSettled([execution]);
      expect.soft(resultat?.status).toBe('rejected');
      expect(await appelsGh('merge')).toEqual([]);
    } else {
      await execution;
      expect(await appelsGh('merge')).toEqual([
        expect.arrayContaining([`--${strategie}`, '--match-head-commit', tete]),
      ]);
    }
  },
);

test('ouvre la PR avec le titre commençant par un tiret et le corps attachés à leurs options', async () => {
  const dossier = await preparerDossier();
  const appelsGh = await poserFauxGh(dossier);
  const titre = '- Une note fictive';
  const corps = 'Résumé de la note fictive.';

  await expect(ouvrirPr(dossier, branche, 'main', `# ${titre}\n\n${corps}`)).resolves.toEqual({
    numero,
    url,
  });
  const creations = await appelsGh('create');
  expect(creations).toHaveLength(1);
  expect.soft(creations[0]).toContain(`--title=${titre}`);
  expect(creations[0]).toContain(`--body=${corps}`);
});

test.each([
  { state: 'SUCCESS', vraie: true, raison: undefined },
  { state: 'PENDING', vraie: false, raison: 'attendre' },
  { state: 'EXPECTED', vraie: false, raison: 'attendre' },
  { state: 'FAILURE', vraie: false, raison: undefined },
  { state: 'ERROR', vraie: false, raison: undefined },
])('la condition CI classe le statut de commit $state', async ({ state, vraie, raison }) => {
  const { db, dossier, appelsGh } = await preparerBoucle('ci', state);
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

  await service.tic();

  expect(await appelsGh('view')).toEqual([
    expect.arrayContaining([expect.stringContaining('statusCheckRollup')]),
  ]);
  const lecture = service.lire(sujetId);
  const ci = lecture.conditions?.find(({ nom }) => nom === 'ci');
  expect(ci?.vraie).toBe(vraie);
  expect(ci?.raison).toBe(raison);
  // Le montage ne valide que la CI. Les autres conditions restent indépendantes.
  expect(lecture.escalade?.conditions?.some(({ nom }) => nom === 'ci')).toBe(
    state === 'FAILURE' || state === 'ERROR',
  );
});
