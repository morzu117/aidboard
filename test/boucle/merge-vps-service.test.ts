import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { empreinteDepot, empreinteMetadonnees } from '../../src/daemon/boucle/controles.js';
import { creer, enregistrer, lireDerniere } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle } from '../../src/daemon/boucle/etat.js';
import { construirePreuve } from '../../src/daemon/boucle/mergeur.js';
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
import {
  JOURNAL_SECRET,
  publierVerdict,
  resumeAttendu,
  verdictValide,
  type ConclusionVerdictTest,
} from '../helpers/verdict-vps.js';

// La dépendance facultative fixée par le brief 77.6.1 (D77.6-g).
type ModeCi = { ci: 'gh' } | { ci: 'vps'; id: string };
type DependancesService = ConstructorParameters<typeof ServiceBoucle>[0];
// Les empreintes du GO, portées par l'état interne du service.
type EtatAvecEmpreintes = EtatBoucle & {
  metadonneesGit?: Awaited<ReturnType<typeof empreinteMetadonnees>>;
  empreinteGo?: Awaited<ReturnType<typeof empreinteDepot>>;
};

const repo = 'exemple/depot';
const urlGitHub = `https://github.com/${repo}.git`;
const id = 'mon-depot';
const sujetId = 'tp_1';
const boucleId = 'boucle-vps';
// La branche du sujet semé par seedTopic.
const branche = 'feat/s';
const numero = 7;
const classique = 'check-classique';
const ruleset = 'check-ruleset';
const check = { name: classique, app: { id: 3 }, status: 'completed', conclusion: 'success' };
const rollupVert = [
  { __typename: 'CheckRun', name: 'autre-check', status: 'COMPLETED', conclusion: 'SUCCESS' },
];
const declaration = JSON.stringify({
  schema: 'aid-ci-declaration/1',
  jobs: [{ nom: 'gate-24', image: 'node22', etapes: ['npm ci'], delaiMinutes: 15 }],
});

const nettoyages: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) await nettoyer();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

interface Options {
  /** Conclusion du verdict publié dans refs/aid-ci/<tête>, ou aucun verdict. */
  verdict?: ConclusionVerdictTest | null;
  /** statusCheckRollup rendu par le faux gh. */
  rollup?: unknown[];
  /** Étape de merge déjà ouverte en ci, comme avant le 77.6.1 (sans mode figé). */
  dejaDemarre?: boolean;
}

async function preparer(options: Options = {}) {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-merge-vps-'));
  nettoyages.push(() => rm(dossier, { recursive: true, force: true }));
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  const { origin, clone: depot } = makeOriginAndClone(dossier);

  // Le GO porte le manifeste et la déclaration de CI : c'est la base distante.
  await mkdir(join(depot, '.aid'));
  await writeFile(join(depot, '.aid', 'ci.json'), declaration);
  await writeFile(
    join(depot, 'agent.yml'),
    'boucle: { livraison: preuves, strategie_merge: squash }',
  );
  sh(depot, 'add', '.aid/ci.json', 'agent.yml');
  sh(depot, 'commit', '-qm', 'GO');
  const go = sh(depot, 'rev-parse', 'HEAD');
  commitFile(depot, 'note.md', 'Une note.\n');
  const tete = sh(depot, 'rev-parse', 'HEAD');
  sh(depot, 'push', '-q', 'origin', `${go}:main`, `HEAD:refs/heads/${branche}`);
  sh(depot, 'switch', '-qc', branche);
  // origin pointe sur GitHub ; git le réécrit vers le dépôt nu local.
  sh(depot, 'remote', 'set-url', 'origin', urlGitHub);
  sh(depot, 'config', `url.${origin}.insteadOf`, urlGitHub);
  const empreinte = sh(depot, 'rev-parse', `${go}:.aid/ci.json`);

  const verdict =
    options.verdict === undefined || options.verdict === null
      ? null
      : verdictValide({ depot: id, tete, main: go, empreinte, conclusion: options.verdict });
  if (verdict) {
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    publierVerdict(origin, tete, JSON.stringify(verdict));
  }

  const protection = `repos/${repo}/branches/main/protection`;
  const regles = `repos/${repo}/rules/branches/main`;
  const checks = `repos/${repo}/commits/${tete}/check-runs`;
  const statuts = `repos/${repo}/commits/${tete}/statuses`;
  const reponses = {
    [protection]: {
      required_status_checks: { strict: true, checks: [{ context: classique, app_id: 3 }] },
    },
    [regles]: [
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: ruleset, integration_id: 5 }] },
      },
    ],
    [checks]: { total_count: 2, check_runs: [check, { ...check, name: ruleset, app: { id: 5 } }] },
    [statuts]: [],
  };
  const journal = join(dossier, 'gh.jsonl');
  const gh = join(dossier, 'gh.cjs');
  await writeFile(journal, '');
  await writeFile(
    gh,
    `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(journal)}, JSON.stringify(args) + '\\n');
const reponses = ${JSON.stringify(reponses)};
if (args[0] === 'api') {
  const route = args.find(arg => arg.startsWith('repos/'))?.split('?')[0];
  if (!Object.hasOwn(reponses, route)) process.exit(1);
  const reponse = reponses[route];
  console.log(JSON.stringify(args.includes('--slurp') ? [reponse] : reponse));
} else if (args[0] === 'pr' && args[1] === 'view' && args[2] === '${numero}') {
  console.log(JSON.stringify(${JSON.stringify({
    number: numero,
    headRefOid: tete,
    baseRefName: 'main',
    headRefName: branche,
    isDraft: false,
    isCrossRepository: false,
    headRepository: { nameWithOwner: repo },
    mergeable: 'MERGEABLE',
    state: 'OPEN',
    statusCheckRollup: options.rollup ?? [],
  })}));
} else {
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
  const commun = {
    livraison: 'preuves' as const,
    tete,
    go,
    empreintePlan: null,
    acceptation: true,
    gate: null,
    revue: null,
    redevCap: 1,
    redevs: 0,
  };
  const etat: EtatAvecEmpreintes = options.dejaDemarre
    ? {
        ...commun,
        phase: 'merge_en_cours',
        etapes: [
          {
            type: 'merge',
            tentative: 1,
            sousEtat: 'ci',
            debut: 0,
            echeance: null,
            agentId: null,
            issue: null,
            preuve: construirePreuve(repo, tete, go, tete, [], go, 0, ['77.6'], 0, 0),
          },
        ],
      }
    : {
        ...commun,
        phase: 'livraison_prete',
        // Les empreintes du GO : la poussée de la tête les revérifie.
        metadonneesGit: await empreinteMetadonnees(depot),
        empreinteGo: await empreinteDepot(depot, go),
        etapes: [],
      };
  creer(db, { id: boucleId, sujetId, etat });
  return { db, dossier, depot, origin, tete, go, empreinte, verdict, appels };
}

type Montage = Awaited<ReturnType<typeof preparer>>;

function creerService({ db, dossier }: Montage, modeCi?: (depotGitHub: string | null) => ModeCi) {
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
    ...(modeCi && { modeCi }),
  });
  nettoyages.push(() => service.fermer());
  return service;
}

function conditionCi(service: ServiceBoucle) {
  const ci = service.lire(sujetId).conditions?.find(({ nom }) => nom === 'ci');
  expect(ci, 'la condition ci doit avoir été évaluée').toBeDefined();
  return ci!;
}

function persistance(montage: Montage) {
  return JSON.stringify([
    montage.db.prepare('SELECT * FROM boucles').all(),
    montage.db.prepare('SELECT * FROM boucle_etapes').all(),
  ]);
}

const modeVps = () => vi.fn<(depotGitHub: string | null) => ModeCi>(() => ({ ci: 'vps', id }));
const modeGh = () => vi.fn<(depotGitHub: string | null) => ModeCi>(() => ({ ci: 'gh' }));

test('ServiceBoucle accepte une dépendance facultative modeCi(depotGitHub)', () => {
  expectTypeOf<DependancesService>().toHaveProperty('modeCi');
  expectTypeOf<NonNullable<DependancesService['modeCi']>>().toEqualTypeOf<
    (depotGitHub: string | null) => ModeCi
  >();
  expectTypeOf<undefined>().toExtend<DependancesService['modeCi']>();
});

describe('mode vps : la condition ci vient du verdict du VPS (77.6.1)', () => {
  test('statusCheckRollup vide mais verdict vert : ci vraie', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [] });
    const modeCi = modeVps();
    const service = creerService(montage, modeCi);

    await service.tic();

    expect(modeCi).toHaveBeenCalledTimes(1);
    expect(modeCi).toHaveBeenCalledWith(repo);
    expect(conditionCi(service)).toMatchObject({
      nom: 'ci',
      vraie: true,
      valeur: {
        source: 'vps',
        lecture: 'lu',
        verdict: resumeAttendu(montage.verdict!),
        empreinteMain: montage.empreinte,
      },
    });
    // Aucune ref de verdict locale, aucun journal persisté ni servi.
    expect(sh(montage.depot, 'for-each-ref', 'refs/aid-ci')).toBe('');
    expect(persistance(montage)).not.toContain(JOURNAL_SECRET);
    expect(JSON.stringify(service.lire(sujetId))).not.toContain(JOURNAL_SECRET);
  }, 30_000);

  test.each(['failure', 'action_required'] as const)(
    'verdict %s : merge_refuse sur ci, même avec un rollup vert',
    async (conclusion) => {
      const montage = await preparer({ verdict: conclusion, rollup: rollupVert });
      const service = creerService(montage, modeVps());

      await service.tic();

      const ci = conditionCi(service);
      expect(ci).toMatchObject({ vraie: false, valeur: { source: 'vps', lecture: 'lu' } });
      expect(ci.raison).toBeUndefined();
      expect(service.lire(sujetId)).toMatchObject({
        phase: 'escalade',
        escalade: {
          raison: 'merge_refuse',
          conditions: expect.arrayContaining([
            expect.objectContaining({ nom: 'ci', vraie: false }),
          ]),
        },
      });
    },
    30_000,
  );

  test('verdict absent : ci attend, même avec un rollup vert', async () => {
    const montage = await preparer({ verdict: null, rollup: rollupVert });
    const service = creerService(montage, modeVps());

    await service.tic();

    expect(conditionCi(service)).toMatchObject({
      vraie: false,
      raison: 'attendre',
      valeur: { source: 'vps', lecture: 'absent', verdict: null },
    });
    const { escalade } = service.lire(sujetId) as { escalade?: { conditions?: { nom: string }[] } };
    expect(escalade?.conditions?.map(({ nom }) => nom) ?? []).not.toContain('ci');
  }, 30_000);
});

describe('mode figé au démarrage du merge (D77.6-f)', () => {
  test('un merge démarré en vps reste en vps après un redémarrage configuré en gh', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [] });
    const premier = creerService(montage, modeVps());
    await premier.tic();
    expect(conditionCi(premier)).toMatchObject({ vraie: true, valeur: { source: 'vps' } });
    await premier.fermer();

    // Remettre l'étape de merge en attente de CI, sans toucher à ce qu'elle a retenu.
    const boucle = lireDerniere(montage.db, sujetId)!;
    const etape = boucle.etat.etapes.at(-1)!;
    expect(etape.type).toBe('merge');
    boucle.etat.phase = 'merge_en_cours';
    delete boucle.etat.escalade;
    Object.assign(etape, { issue: null, sousEtat: 'ci' });
    delete etape.fin;
    delete etape.derniereCi;
    delete etape.conditionsMerge;
    enregistrer(montage.db, boucle);

    const modeCi = modeGh();
    const second = creerService(montage, modeCi);
    await second.tic();

    expect(modeCi).not.toHaveBeenCalled();
    expect(conditionCi(second)).toMatchObject({
      vraie: true,
      valeur: { source: 'vps', lecture: 'lu' },
    });
  }, 30_000);

  test('un merge ouvert sans mode figé reste en gh, même si la config dit vps', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [], dejaDemarre: true });
    const modeCi = modeVps();
    const service = creerService(montage, modeCi);

    await service.tic();

    expect(modeCi).not.toHaveBeenCalled();
    const ci = conditionCi(service);
    // Évaluée sur le rollup vide de gh, pas sur le verdict vert.
    expect(ci).toMatchObject({ vraie: false, valeur: { headRefOid: montage.tete, checks: [] } });
    expect(ci.valeur).not.toHaveProperty('source');
  }, 30_000);
});

describe('mode gh : rien ne change', () => {
  // Les lectures gh partent en parallèle : on compare les appels, pas leur ordre.
  function normaliser(appels: string[][], montage: Montage) {
    return appels
      .map((args) =>
        JSON.stringify(args)
          .replaceAll(montage.tete, '<tete>')
          .replaceAll(montage.go, '<go>')
          .replaceAll(montage.dossier, '<dossier>'),
      )
      .sort();
  }

  test('gh.jsonl identique sans modeCi et avec modeCi en gh', async () => {
    const sans = await preparer({ verdict: 'success', rollup: rollupVert });
    const serviceSans = creerService(sans);
    await serviceSans.tic();

    const avec = await preparer({ verdict: 'success', rollup: rollupVert });
    const modeCi = modeGh();
    const serviceAvec = creerService(avec, modeCi);
    await serviceAvec.tic();

    expect(modeCi).toHaveBeenCalledTimes(1);
    expect(modeCi).toHaveBeenCalledWith(repo);
    const appelsSans = await sans.appels();
    expect(appelsSans.length).toBeGreaterThan(0);
    expect(normaliser(await avec.appels(), avec)).toEqual(normaliser(appelsSans, sans));

    for (const [service, montage] of [
      [serviceSans, sans],
      [serviceAvec, avec],
    ] as const) {
      const ci = conditionCi(service);
      expect(ci).toMatchObject({ vraie: true, valeur: { headRefOid: montage.tete } });
      expect(ci.valeur).not.toHaveProperty('source');
    }
  }, 60_000);
});
