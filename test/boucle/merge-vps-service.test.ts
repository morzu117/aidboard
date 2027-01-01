import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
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
import { seedTopic, startTestDaemon } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import {
  JOURNAL_SECRET,
  resumeAttendu,
  verdictValide,
  type ConclusionVerdictTest,
} from '../helpers/verdict-vps.js';
import { creerCle, ecrireSignataires, publierVerdictSigne } from '../helpers/verdict-signe.js';

// Re-dev 1 : les dépendances que main.ts passe au service sont relevées, le service reste le vrai.
const depsConstruites = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../src/daemon/boucle/service.js', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../src/daemon/boucle/service.js')>();
  const ServiceBoucle = new Proxy(module.ServiceBoucle, {
    construct(cible, args, nouvelle) {
      depsConstruites.push(args[0] as Record<string, unknown>);
      return Reflect.construct(cible, args, nouvelle) as object;
    },
  });
  return { ...module, ServiceBoucle };
});

// La dépendance facultative fixée par le brief 77.6.1 (D77.6-g), étendue au 77.6.3a.
// D77.6-bh : l'empreinte de la clé est obligatoire dans la variante vps.
type ModeCi =
  | { ci: 'gh' }
  | {
      ci: 'vps';
      id: string;
      signataires: string;
      empreinteCle: string;
      garde?: 'ruleset' | { type: 'aid'; jusqu_au: string };
    };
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

// 77.6.3a (D77.6-q) : les verdicts sont signés par la clé du VPS, celle de `signataires`.
const dossierCles = mkdtempSync(join(tmpdir(), 'aid-merge-vps-cles-'));
afterAll(() => rmSync(dossierCles, { recursive: true, force: true }));
const cle = creerCle(dossierCles, 'vps');
const signataires = ecrireSignataires(join(dossierCles, 'allowed_signers'), cle);
// D77.6-o : le ruleset de transition, servi avec la règle de checks du mode gh.
const reglesTransition = [
  { type: 'deletion' },
  { type: 'non_fast_forward' },
  { type: 'pull_request', parameters: { required_approving_review_count: 0 } },
];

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
  /** A2 (D77.6-x) : upload-pack d'origin enveloppé par la config du clone, avant le GO. */
  uploadPack?: boolean;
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
  if (options.uploadPack)
    sh(depot, 'config', 'remote.origin.uploadpack', join(dossier, 'upload-pack.cjs'));
  const empreinte = sh(depot, 'rev-parse', `${go}:.aid/ci.json`);

  const verdict =
    options.verdict === undefined || options.verdict === null
      ? null
      : verdictValide({ depot: id, tete, main: go, empreinte, conclusion: options.verdict });
  if (verdict) {
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    publierVerdictSigne(origin, verdict, cle);
  }

  const protection = `repos/${repo}/branches/main/protection`;
  const regles = `repos/${repo}/rules/branches/main`;
  const checks = `repos/${repo}/commits/${tete}/check-runs`;
  const statuts = `repos/${repo}/commits/${tete}/statuses`;
  // D77.6-az : en mode vps, GitHub confirme l'ascendance ; la tête descend du main poussé (GO).
  const compare = `repos/${repo}/compare/${go}...${tete}`;
  const reponses = {
    [protection]: {
      required_status_checks: { strict: true, checks: [{ context: classique, app_id: 3 }] },
    },
    [regles]: [
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: ruleset, integration_id: 5 }] },
      },
      ...reglesTransition,
    ],
    [checks]: { total_count: 2, check_runs: [check, { ...check, name: ruleset, app: { id: 5 } }] },
    [statuts]: [],
    [compare]: { behind_by: 0, merge_base_commit: { sha: go } },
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

const modeVps = () =>
  vi.fn<(depotGitHub: string | null) => ModeCi>(() => ({
    ci: 'vps',
    id,
    signataires,
    empreinteCle: cle.empreinte,
  }));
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

// A3 (D77.6-ah) : ls-remote du verdict passe par /usr/bin/git, hors PATH. L'échec est produit
// côté origine : l'upload-pack, enveloppé par la config du clone (remote.origin.uploadpack, posée
// par preparer avant les empreintes du GO), refuse la lecture des refs demandée par `commande`
// avec `motif`, reconnue dans la ligne de commande du client git ; le reste passe au vrai git.
async function gitDefaillant(montage: Montage, commande: 'ls-remote' | 'fetch', motif: string) {
  const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const journal = join(montage.dossier, 'git-refuse.log');
  await writeFile(journal, '');
  await writeFile(
    join(montage.dossier, 'upload-pack.cjs'),
    `#!${process.execPath}
const { execFileSync, spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
let pid = process.ppid;
for (let niveau = 0; niveau < 8 && pid > 1; niveau++) {
  let ligne;
  try {
    ligne = execFileSync('ps', ['-ww', '-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    break;
  }
  const [parent, ...args] = ligne.trim().split(/\\s+/);
  if (args.includes(${JSON.stringify(commande)}) && args.some((arg) => arg.includes(${JSON.stringify(motif)}))) {
    appendFileSync(${JSON.stringify(journal)}, ${JSON.stringify(`${commande}\n`)});
    process.stderr.write("fatal: unable to access 'origin': Could not resolve host\\n");
    process.exit(128);
  }
  pid = Number(parent);
}
const enfant = spawn(${JSON.stringify(vrai)}, ['upload-pack', ...process.argv.slice(2)], { stdio: 'inherit' });
enfant.on('exit', (code) => process.exit(code ?? 1));
`,
    { mode: 0o755 },
  );
  return async () => (await readFile(journal, 'utf8')).split('\n').filter(Boolean);
}

// A2 (D77.6-x) : le fetch du verdict passe par /usr/bin/git, hors PATH. Le commit de verdict est
// détérioré sur origin, sa ref intacte : ls-remote le voit, le fetch échoue. L'upload-pack,
// enveloppé par la config du clone (remote.origin.uploadpack, posée par preparer avant les
// empreintes du GO), journalise le fetch refusé.
async function fetchDefaillant(montage: Montage, commit: string) {
  const objet = join(montage.origin, 'objects', commit.slice(0, 2), commit.slice(2));
  await rm(objet);
  await writeFile(objet, 'objet détérioré');
  const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const journal = join(montage.dossier, 'git-refuse.log');
  const enveloppe = join(montage.dossier, 'upload-pack.cjs');
  await writeFile(journal, '');
  await writeFile(
    enveloppe,
    `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const enfant = spawn(${JSON.stringify(vrai)}, ['upload-pack', ...process.argv.slice(2)], {
  stdio: ['pipe', 'inherit', 'inherit'],
});
let demandes = '';
enfant.stdin.on('error', () => {});
process.stdin.on('data', (morceau) => {
  demandes += morceau.toString('latin1');
  enfant.stdin.write(morceau);
});
process.stdin.on('end', () => enfant.stdin.end());
enfant.on('exit', (code) => {
  if (code !== 0 && demandes.includes(${JSON.stringify(`want ${commit}`)}))
    appendFileSync(${JSON.stringify(journal)}, 'fetch\\n');
  process.exit(code ?? 1);
});
`,
    { mode: 0o755 },
  );
  return async () => (await readFile(journal, 'utf8')).split('\n').filter(Boolean);
}

const NOMS_CONDITIONS = [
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

describe('lecture du verdict en échec : la relecture du merge aboutit (§9 b)', () => {
  test.each([
    ['origin injoignable pour refs/aid-ci', 'ls-remote', null],
    ['fetch du commit de verdict en échec', 'fetch', 'commit'],
  ] as const)(
    '%s : ci illisible, les autres conditions évaluées',
    async (_cas, commande, cible) => {
      const montage = await preparer({
        verdict: 'success',
        rollup: [],
        uploadPack: true,
      });
      const commit = sh(montage.origin, 'rev-parse', `refs/aid-ci/${montage.tete}`);
      const refus =
        cible === 'commit'
          ? await fetchDefaillant(montage, commit)
          : await gitDefaillant(montage, commande, 'refs/aid-ci/');
      const service = creerService(montage, modeVps());

      await expect(service.tic()).resolves.toBeUndefined();

      // Le faux git a bien refusé la lecture du verdict, et elle seule.
      expect(await refus()).toContain(commande);
      // Les conditions de la relecture sont persistées, au complet, sans erreur de passage.
      const etape = lireDerniere(montage.db, sujetId)!.etat.etapes.at(-1)!;
      expect(etape.type).toBe('merge');
      const conditions = etape.conditionsMerge ?? [];
      expect(conditions.map(({ nom }) => nom)).toEqual(NOMS_CONDITIONS);
      const parNom = Object.fromEntries(conditions.map((condition) => [condition.nom, condition]));
      expect(parNom.ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'illisible', verdict: null },
      });
      // Les lectures git et gh voisines ont abouti.
      for (const nom of ['tetes', 'base', 'sources', 'pr', 'protection'])
        expect(parNom[nom], nom).toMatchObject({ vraie: true });
      expect(conditionCi(service)).toMatchObject({ raison: 'illisible' });
      expect(lireDerniere(montage.db, sujetId)!.etat.constats ?? []).toEqual([]);
    },
    30_000,
  );
});

describe('reprise après un refus du verdict (§9, D77.6-i)', () => {
  test('verdict rouge puis vert sur la même tête : la tentative suivante lit le nouveau', async () => {
    const montage = await preparer({ verdict: 'failure', rollup: [] });
    const modeCi = modeVps();
    const service = creerService(montage, modeCi);

    await service.tic();

    expect(conditionCi(service)).toMatchObject({
      vraie: false,
      valeur: { source: 'vps', lecture: 'lu', verdict: { conclusion: 'failure' } },
    });
    expect(service.lire(sujetId)).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'merge_refuse' },
    });

    // Le VPS rejuge la même tête et déplace refs/aid-ci/<tête> vers un verdict vert.
    const vert = verdictValide({
      depot: id,
      tete: montage.tete,
      main: montage.go,
      empreinte: montage.empreinte,
      conclusion: 'success',
    });
    const avant = sh(montage.origin, 'rev-parse', `refs/aid-ci/${montage.tete}`);
    const apres = publierVerdictSigne(montage.origin, vert, cle);
    expect(apres).not.toBe(avant);

    // Aucun geste humain ne ramène aujourd'hui un merge_refuse en livraison_prete :
    // on remet l'état comme le font les tests de merge, l'historique intact.
    const boucle = lireDerniere(montage.db, sujetId)!;
    expect(boucle.etat.etapes.at(-1)).toMatchObject({ type: 'merge', tentative: 1, issue: 'fail' });
    boucle.etat.phase = 'livraison_prete';
    delete boucle.etat.escalade;
    delete boucle.etat.constats;
    enregistrer(montage.db, boucle);

    await service.tic();

    const etapes = lireDerniere(montage.db, sujetId)!.etat.etapes;
    const merges = etapes.filter(({ type }) => type === 'merge');
    expect(merges.map(({ tentative }) => tentative)).toEqual([1, 2]);
    // La première tentative garde son refus ; la seconde relit le verdict.
    expect(merges[0]!.conditionsMerge?.find(({ nom }) => nom === 'ci')).toMatchObject({
      vraie: false,
      valeur: { verdict: { conclusion: 'failure' } },
    });
    expect(merges[1]!.conditionsMerge?.find(({ nom }) => nom === 'ci')).toMatchObject({
      vraie: true,
      valeur: { source: 'vps', lecture: 'lu', verdict: resumeAttendu(vert) },
    });
    expect(conditionCi(service)).toMatchObject({ vraie: true });
    // Le mode est résolu à chaque merge_demarre (D77.6-f).
    expect(modeCi).toHaveBeenCalledTimes(2);
  }, 60_000);
});

// Re-dev 1, constat 1 (D77.6-l) : le mode entre avec la tentative, en une seule écriture.
describe('mode porté par merge_demarre (D77.6-l)', () => {
  test('reprise depuis la première écriture de la tentative : le mode vps y est déjà', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [] });
    type Sauver = (this: ServiceBoucle, boucle: { etat: EtatBoucle }) => void;
    const prototype = ServiceBoucle.prototype as unknown as { sauver: Sauver };
    const sauver = prototype.sauver;
    let premiere: { etat: EtatBoucle } | undefined;
    vi.spyOn(prototype, 'sauver').mockImplementation(function (this: ServiceBoucle, boucle) {
      sauver.call(this, boucle);
      if (!premiere && boucle.etat.etapes.at(-1)?.type === 'merge')
        premiere = structuredClone(lireDerniere(montage.db, sujetId)!);
    });
    const premier = creerService(montage, modeVps());
    await premier.tic();
    await premier.fermer();
    vi.mocked(prototype.sauver).mockRestore();

    // Le daemon s'arrête juste après cette écriture : on la remet telle quelle.
    expect(premiere?.etat).toMatchObject({ phase: 'merge_en_cours' });
    expect(premiere!.etat.etapes.at(-1)).toMatchObject({
      type: 'merge',
      modeCi: { ci: 'vps', id, signataires },
    });
    enregistrer(montage.db, premiere as Parameters<typeof enregistrer>[1]);

    const modeCi = modeGh();
    const second = creerService(montage, modeCi);
    await second.tic();

    expect(modeCi).not.toHaveBeenCalled();
    expect(conditionCi(second)).toMatchObject({
      vraie: true,
      valeur: { source: 'vps', lecture: 'lu' },
    });
  }, 60_000);
});

// Un git qui journalise les lectures de remote.origin.url et peut refuser la première.
async function gitJournalise(montage: Montage, refuserPremiere: boolean) {
  const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(montage.dossier, 'bin-git-url');
  const journal = join(montage.dossier, 'git-url.log');
  const drapeau = join(montage.dossier, 'refuser-url');
  await mkdir(bin);
  await writeFile(journal, '');
  if (refuserPremiere) await writeFile(drapeau, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = remote.origin.url ] || [ "$arg" = --local ]; then
    if [ -e '${drapeau}' ]; then
      rm -f '${drapeau}'
      echo refus >> '${journal}'
      echo "error: could not lock config file" >&2
      exit 255
    fi
    echo lecture >> '${journal}'
    break
  fi
done
exec '${vrai}' "$@"
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  return async () => (await readFile(journal, 'utf8')).split('\n').filter(Boolean);
}

// Re-dev 1, constat 3 (D77.6-m) : une identité illisible ne fige pas le mode en gh.
describe('identité du dépôt illisible au démarrage du merge (D77.6-m)', () => {
  test('le merge ne démarre pas à ce tic, puis démarre en vps au suivant', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [] });
    const journal = await gitJournalise(montage, true);
    // Comme main.ts : vps pour le dépôt configuré, gh sinon.
    const modeCi = vi.fn<(depotGitHub: string | null) => ModeCi>((depotGitHub) =>
      depotGitHub === repo
        ? { ci: 'vps', id, signataires, empreinteCle: cle.empreinte }
        : { ci: 'gh' },
    );
    const service = creerService(montage, modeCi);

    await service.tic();

    expect(await journal()).toEqual(['refus']);
    expect(modeCi).not.toHaveBeenCalled();
    const apres = lireDerniere(montage.db, sujetId)!.etat;
    expect(apres.phase).toBe('livraison_prete');
    expect(apres.etapes.filter(({ type }) => type === 'merge')).toEqual([]);

    await service.tic();

    expect(modeCi).toHaveBeenCalledWith(repo);
    expect(lireDerniere(montage.db, sujetId)!.etat.etapes.at(-1)).toMatchObject({
      type: 'merge',
      tentative: 1,
      modeCi: { ci: 'vps', id, signataires },
    });
    expect(conditionCi(service)).toMatchObject({
      vraie: true,
      valeur: { source: 'vps', lecture: 'lu' },
    });
  }, 60_000);
});

// Re-dev 2 (review Codex 2, D77.6-m) : un git qui ne peut pas lire la config locale sort en 1
// avec un avertissement, comme pour une clé absente ; la lecture suivante réussit.
async function gitConfigIllisibleUneFois(montage: Montage) {
  const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(montage.dossier, 'bin-git-illisible');
  const drapeau = join(montage.dossier, 'config-illisible');
  await mkdir(bin);
  await writeFile(drapeau, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = remote.origin.url ] || [ "$arg" = --local ]; then
    if [ -e '${drapeau}' ]; then
      rm -f '${drapeau}'
      echo "warning: unable to access '.git/config': Is a directory" >&2
      exit 1
    fi
    break
  fi
done
exec '${vrai}' "$@"
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  return () => !existsSync(drapeau);
}

describe('config locale illisible au démarrage du merge, sortie 1 (D77.6-m)', () => {
  test('le merge ne démarre pas à ce tic, puis démarre en vps au suivant', async () => {
    const montage = await preparer({ verdict: 'success', rollup: [] });
    const refusee = await gitConfigIllisibleUneFois(montage);
    const modeCi = vi.fn<(depotGitHub: string | null) => ModeCi>((depotGitHub) =>
      depotGitHub === repo
        ? { ci: 'vps', id, signataires, empreinteCle: cle.empreinte }
        : { ci: 'gh' },
    );
    const service = creerService(montage, modeCi);

    await service.tic();

    expect(refusee()).toBe(true);
    expect(modeCi).not.toHaveBeenCalled();
    const apres = lireDerniere(montage.db, sujetId)!.etat;
    expect(apres.phase).toBe('livraison_prete');
    expect(apres.etapes.filter(({ type }) => type === 'merge')).toEqual([]);

    await service.tic();

    expect(modeCi).toHaveBeenCalledWith(repo);
    expect(lireDerniere(montage.db, sujetId)!.etat.etapes.at(-1)).toMatchObject({
      type: 'merge',
      tentative: 1,
      modeCi: { ci: 'vps', id, signataires },
    });
    expect(conditionCi(service)).toMatchObject({
      vraie: true,
      valeur: { source: 'vps', lecture: 'lu' },
    });
  }, 60_000);
});

// Re-dev 1, constats 10 et 2 : ce que main.ts injecte, selon github.depots.
async function modeCiDuDaemon(depots: Record<string, { ci: 'gh' | 'vps'; id?: string }>) {
  const avant = depsConstruites.length;
  const { d } = await startTestDaemon(undefined, {
    config: { github: { bin: '', signataires, depots } },
  });
  await d.stop();
  const deps = depsConstruites.slice(avant);
  expect(deps).toHaveLength(1);
  return deps[0]!.modeCi as ((depotGitHub: string | null) => ModeCi) | undefined;
}

describe('main.ts : modeCi injecté seulement si un dépôt est en vps', () => {
  test.each([
    ['aucun dépôt', {}],
    ['des dépôts en gh seulement', { [repo]: { ci: 'gh' as const } }],
  ])(
    '%s : aucun appel git de plus au démarrage du merge',
    async (_cas, depots) => {
      const modeCi = await modeCiDuDaemon(depots);
      expect(modeCi).toBeUndefined();

      const temoin = await preparer({ verdict: 'success', rollup: rollupVert });
      const journalTemoin = await gitJournalise(temoin, false);
      await creerService(temoin).tic();
      const lecturesTemoin = await journalTemoin();
      vi.unstubAllEnvs();

      const montage = await preparer({ verdict: 'success', rollup: rollupVert });
      const journal = await gitJournalise(montage, false);
      const service = creerService(montage, modeCi);
      await service.tic();

      expect(await journal()).toEqual(lecturesTemoin);
      expect(conditionCi(service).valeur).not.toHaveProperty('source');
    },
    60_000,
  );

  test('un dépôt en vps : la recherche ignore la casse, propriétaire comme nom', async () => {
    const modeCi = await modeCiDuDaemon({
      'Exemple/Depot': { ci: 'vps', id },
      'exemple/autre': { ci: 'gh' },
    });
    expect(modeCi).toBeTypeOf('function');
    for (const depot of ['Exemple/Depot', 'exemple/depot', 'EXEMPLE/depot', 'exemple/DEPOT'])
      // D77.6-bd : la configuration de ce montage ne porte pas d'empreinte ; le mode en porte
      // une vide, à laquelle aucune clé n'est égale.
      expect(modeCi!(depot), depot).toEqual({ ci: 'vps', id, signataires, empreinteCle: '' });
    expect(modeCi!('Exemple/Autre')).toEqual({ ci: 'gh' });
    expect(modeCi!('exemple/inconnu')).toEqual({ ci: 'gh' });
    expect(modeCi!(null)).toEqual({ ci: 'gh' });
  }, 30_000);
});
