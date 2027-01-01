import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import * as conditionsMerge from '../../src/daemon/boucle/conditions-merge.js';
import { creer, enregistrer, lireDerniere } from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle } from '../../src/daemon/boucle/etat.js';
import { construirePreuve } from '../../src/daemon/boucle/mergeur.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { resolvePaths } from '../../src/daemon/paths.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { startTestDaemon } from '../helpers/daemon.js';
import { commitFile, sh } from '../helpers/git.js';
import {
  appelsApi,
  appelsMerge,
  boucleAuMerge,
  bouclePrete,
  DECLARATION,
  ID,
  nettoyerMontages,
  poserFauxGit,
  preparerMontage,
  REPO,
  reglesTransition,
  type ModeCiGarde,
  type Montage,
  type OptionsMontage,
  type Regle,
  type Sujet,
} from '../helpers/montage-garde-vps.js';
import { substituerDeclaration } from '../helpers/objets-git.js';
import {
  ecrireSignataires,
  publierVerdictSigne,
  sshKeygenDisponible,
} from '../helpers/verdict-signe.js';
import { publierVerdict, verdictValide } from '../helpers/verdict-vps.js';

/*
 * 77.6.3a au niveau du service (piloterMerge), sur le modèle de merge-vps-service.test.ts :
 * un vrai git, un faux origin qui porte la ref de verdict signée, un faux gh journalisé.
 *
 * Choix du testeur (en plus de ceux de merge-conditions-garde.test.ts) :
 * - `modeCi(depotGitHub)` rend en vps `{ ci: 'vps', id, signataires, garde? }` : main.ts y met
 *   `config.github.signataires` et la `garde` du dépôt (absente = ruleset). Tout est figé dans
 *   l'étape à `merge_demarre` (D77.6-f), y compris pour `executerMergeDaemon`.
 * - Garde aid : `protection` vaut `{ garde: 'aid', jusqu_au, horsAid, alerte? }`, vraie tant
 *   que la date UTC de `maintenant()` (dépendance du service) est au plus `jusqu_au`, jour
 *   compris ; fausse ensuite, sans raison.
 * - Commits hors AID (D77.6-u) : AID retient ses propres merges par `etat.shaMerge` de ses
 *   boucles, déjà persisté en SQLite. `horsAid` = les commits de
 *   `git rev-list --first-parent <go>..<main relu>` qui ne sont le `shaMerge` d'aucune boucle.
 *   S'il y en a : `alerte` = ALERTE_HORS_AID dans la valeur persistée, et le même texte dans
 *   le journal du daemon (`console.error`). Non bloquant.
 * - Verdict illisible : la valeur de `ci` porte la raison à texte fixe (`raison`).
 * - Rejeu (D77.6-v) : la mémoire est `etat.verdictsLus`, persistée avec la boucle,
 *   `{ "<id>/<tête>": "<juge_le le plus récent lu dans un verdict vérifié>" }`. Un `juge_le`
 *   égal est relu normalement ; plus ancien, `illisible` (RAISON_REJEU).
 * - Après le merge (D77.6-t b, précision de l'orchestrateur) : le commit rendu est lu comme
 *   aujourd'hui (`gh pr view --json state,mergeCommit`, puis fetch par SHA et lecture des
 *   parents). Squash : un seul parent, égal au main relu. Merge : deux parents, le main relu
 *   puis la tête. Sinon : escalade `merge_hors_base`, constat MERGE_HORS_BASE, le merge reste
 *   consigné (`shaMerge`).
 */

const RAISON_SIGNATURE = 'Signature du verdict invalide.';
const RAISON_REJEU = 'Verdict plus ancien que le dernier lu.';
const ALERTE_HORS_AID = 'Commit de main non mergé par AID.';
const MERGE_HORS_BASE = 'merge-hors-base : cet arbre n’a jamais été testé.';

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

// Les dépendances que main.ts passe au service sont relevées ; le service reste le vrai.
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

const fermetures: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const fermer of fermetures.splice(0).reverse()) await fermer();
  } finally {
    await nettoyerMontages();
  }
});

interface Horloge {
  heure: number;
}

function creerService(montage: Montage, modeCi: ModeCiGarde, horloge: Horloge) {
  const { db, dossier } = montage;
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
    maintenant: () => horloge.heure,
    agents: {
      lancer: async () => {
        throw new Error('Aucun agent ne doit être lancé');
      },
      arreter: async () => {},
      ecrire: async () => {},
    },
    modeCi: (() => modeCi) as never,
  });
  fermetures.push(() => service.fermer());
  return service;
}

/** Hors du périmètre du 77.6.3a, ces conditions sont tenues vraies pour atteindre le merge. */
const HORS_PERIMETRE = new Set([
  'livraison',
  'gate',
  'acceptation',
  'revue',
  'fournisseurs',
  'perimetre',
  'controles',
  'isolation',
]);
function tenirHorsPerimetre() {
  const evaluer = conditionsMerge.conditionsMerge;
  vi.spyOn(conditionsMerge, 'conditionsMerge').mockImplementation((faits, attendus) =>
    evaluer(faits, attendus).map((condition) => {
      if (!HORS_PERIMETRE.has(condition.nom)) return condition;
      const tenue = { ...condition, vraie: true };
      delete tenue.raison;
      return tenue;
    }),
  );
}

function conditions(montage: Montage) {
  const etape = lireDerniere(montage.db, montage.premier.id)!.etat.etapes.at(-1)!;
  expect(etape.type).toBe('merge');
  const liste = etape.conditionsMerge ?? [];
  return Object.fromEntries(liste.map((condition) => [condition.nom, condition])) as Record<
    string,
    { nom: string; vraie: boolean; valeur: unknown; raison?: string; check?: string }
  >;
}

const midi = (jour: string) => ({ heure: Date.parse(`${jour}T12:00:00.000Z`) });

async function unTic(
  options: OptionsMontage & { garde?: Parameters<Montage['modeVps']>[0] } = {},
  preparer?: (montage: Montage) => void | Promise<void>,
  horloge: Horloge = midi('2026-12-22'),
) {
  const montage = await preparerMontage(options);
  await preparer?.(montage);
  await bouclePrete(montage);
  const service = creerService(montage, montage.modeVps(options.garde), horloge);
  await service.tic();
  return { montage, service, conditions: conditions(montage) };
}

describe.skipIf(!sshKeygenDisponible)(
  'conditions en mode vps, garde ruleset (D77.6-n, D77.6-o)',
  () => {
    test('aucune lecture des sources ; sources marquée vps ; protection vraie ; ci vraie', async () => {
      const { montage, conditions: parNom } = await unTic({}, (montage) => {
        montage.publier('success');
      });

      expect(Object.keys(parNom)).toEqual(NOMS_CONDITIONS);
      expect(parNom.sources).toEqual({ nom: 'sources', vraie: true, valeur: { source: 'vps' } });
      expect(parNom.protection).toMatchObject({
        vraie: true,
        valeur: { garde: 'ruleset', required_approving_review_count: 0 },
      });
      const { regles } = parNom.protection!.valeur as { regles: string[] };
      expect([...new Set(regles)].sort()).toEqual(['deletion', 'non_fast_forward', 'pull_request']);
      expect(parNom.protection!.raison).toBeUndefined();
      expect(parNom.ci).toMatchObject({ vraie: true, valeur: { source: 'vps', lecture: 'lu' } });

      const appels = montage.appels();
      expect(appelsApi(appels, '/rules/branches/main').length).toBeGreaterThan(0);
      expect(appelsApi(appels, '/protection')).toEqual([]);
      expect(appelsApi(appels, '/check-runs')).toEqual([]);
      expect(appelsApi(appels, '/statuses')).toEqual([]);
    }, 30_000);

    test('checksAttendus sans effet : des checks requis absents de GitHub ne bloquent rien', async () => {
      const { conditions: parNom } = await unTic(
        { checksAttendus: ['gate-24', 'check-absent-de-github'] },
        (montage) => {
          montage.publier('success');
        },
      );
      expect(parNom.sources).toEqual({ nom: 'sources', vraie: true, valeur: { source: 'vps' } });
    }, 30_000);

    test('required_approving_review_count est persisté, sans être exigé', async () => {
      const { conditions: parNom } = await unTic({ regles: reglesTransition(1) }, (montage) => {
        montage.publier('success');
      });
      expect(parNom.protection).toMatchObject({
        vraie: true,
        valeur: { garde: 'ruleset', required_approving_review_count: 1 },
      });
    }, 30_000);

    test.each(['deletion', 'non_fast_forward', 'pull_request'])(
      'sans la règle %s : protection fausse, merge refusé',
      async (manquante) => {
        const {
          montage,
          service,
          conditions: parNom,
        } = await unTic({ regles: reglesTransition(0, manquante) }, (montage) => {
          montage.publier('success');
        });
        expect(parNom.protection).toMatchObject({ vraie: false, valeur: { garde: 'ruleset' } });
        expect(parNom.protection!.raison).toBeUndefined();
        expect((parNom.protection!.valeur as { regles: string[] }).regles).not.toContain(manquante);
        expect(service.lire(montage.premier.id)).toMatchObject({
          phase: 'escalade',
          escalade: {
            raison: 'merge_refuse',
            conditions: expect.arrayContaining([
              expect.objectContaining({ nom: 'protection', vraie: false }),
            ]),
          },
        });
      },
      30_000,
    );

    test('règles illisibles : protection illisible, merge refusé', async () => {
      const {
        montage,
        service,
        conditions: parNom,
      } = await unTic({ regles: 'erreur' }, (montage) => {
        montage.publier('success');
      });
      expect(parNom.protection).toMatchObject({ vraie: false, raison: 'illisible' });
      expect(service.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
      });
    }, 30_000);

    test('un verdict non signé : ci illisible avec la raison fixe, jamais absent', async () => {
      const {
        montage,
        service,
        conditions: parNom,
      } = await unTic({}, (montage) => {
        const vert = verdictValide({
          depot: ID,
          tete: montage.premier.tete,
          main: montage.base,
          empreinte: montage.empreinte,
        });
        publierVerdict(montage.origin, montage.premier.tete, JSON.stringify(vert));
      });
      expect(parNom.ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_SIGNATURE },
      });
      expect(service.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
      });
    }, 30_000);

    test('un verdict signé par une autre clé : ci illisible avec la raison fixe', async () => {
      const { conditions: parNom } = await unTic({}, (montage) => {
        montage.publier('success', undefined, { cle: montage.autre });
      });
      expect(parNom.ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { lecture: 'illisible', raison: RAISON_SIGNATURE },
      });
    }, 30_000);
  },
);

describe.skipIf(!sshKeygenDisponible)('garde aid (D77.6-p, D77.6-u)', () => {
  const garde = { type: 'aid' as const, jusqu_au: '2027-01-08' };

  test.each([
    ['avant la date', '2027-01-05T12:00:00.000Z'],
    ['le dernier jour, à 23:59:59 UTC', '2027-01-08T23:59:59.000Z'],
  ])(
    '%s : protection vraie, sans aucune lecture des règles',
    async (_cas, instant) => {
      const { montage, conditions: parNom } = await unTic(
        { garde, regles: 'erreur' },
        (montage) => {
          montage.publier('success');
        },
        { heure: Date.parse(instant) },
      );
      expect(parNom.protection).toMatchObject({
        vraie: true,
        valeur: { garde: 'aid', jusqu_au: '2027-01-08', horsAid: [] },
      });
      expect(parNom.protection!.valeur).not.toHaveProperty('alerte', expect.anything());
      expect(appelsApi(montage.appels(), '/rules/')).toEqual([]);
      expect(appelsApi(montage.appels(), '/protection')).toEqual([]);
    },
    30_000,
  );

  test('après la date : protection fausse, sans raison, merge refusé', async () => {
    const {
      montage,
      service,
      conditions: parNom,
    } = await unTic(
      { garde, regles: 'erreur' },
      (montage) => {
        montage.publier('success');
      },
      { heure: Date.parse('2027-01-09T00:00:00.000Z') },
    );
    expect(parNom.protection).toMatchObject({
      vraie: false,
      valeur: { garde: 'aid', jusqu_au: '2027-01-08' },
    });
    expect(parNom.protection!.raison).toBeUndefined();
    expect(appelsApi(montage.appels(), '/rules/')).toEqual([]);
    expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'escalade' });
  }, 30_000);

  test('un commit de main qu’AID n’a pas mergé : alerte persistée et journalisée, non bloquante', async () => {
    tenirHorsPerimetre();
    const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
    const {
      montage,
      service,
      conditions: parNom,
    } = await unTic(
      { garde, regles: 'erreur', commitHorsAid: true },
      (montage) => {
        montage.publier('success');
      },
      midi('2027-01-05'),
    );
    expect(montage.base).not.toBe(montage.go);
    expect(parNom.protection).toMatchObject({
      vraie: true,
      valeur: { garde: 'aid', horsAid: [montage.base], alerte: ALERTE_HORS_AID },
    });
    expect(journal.mock.calls.flat().join('\n')).toContain(ALERTE_HORS_AID);
    // Non bloquant : aucune escalade, la tentative continue vers le merge.
    const lu = service.lire(montage.premier.id) as { phase: string; escalade: unknown };
    expect(lu.phase).toBe('merge_en_cours');
    expect(lu.escalade).toBeNull();
  }, 30_000);

  test('le même commit, mergé par une autre boucle d’AID : aucune alerte', async () => {
    tenirHorsPerimetre();
    const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { conditions: parNom } = await unTic(
      { garde, regles: 'erreur', commitHorsAid: true },
      (montage) => {
        montage.publier('success');
        // Une boucle mergée d'un autre sujet : son shaMerge est ce commit de main.
        // D77.6-ar : elle compte parce que sa preuve porte ce dépôt et son sujet cette base.
        montage.db
          .prepare(
            "INSERT INTO topics VALUES ('tp_merge','ws_1','m','T','feat','feat/m','main','/definitely/missing','merged',NULL,'disabled','t0','t0',NULL,NULL,NULL)",
          )
          .run();
        creer(montage.db, {
          id: 'boucle-mergee',
          sujetId: 'tp_merge',
          etat: {
            phase: 'mergee',
            tete: montage.base,
            livraison: 'preuves',
            go: montage.go,
            etapes: [
              {
                type: 'merge',
                tentative: 1,
                sousEtat: 'merger',
                debut: 0,
                echeance: null,
                agentId: null,
                issue: null,
                tentativeMerge: true,
                modeCi: montage.modeVps(garde),
                preuve: construirePreuve(
                  REPO,
                  montage.base,
                  montage.go,
                  montage.base,
                  [],
                  montage.go,
                  0,
                  ['77.6'],
                  0,
                  0,
                ),
              },
            ],
            shaMerge: montage.base,
          } as unknown as EtatBoucle,
        });
      },
      midi('2027-01-05'),
    );
    expect(parNom.protection).toMatchObject({
      vraie: true,
      valeur: { garde: 'aid', horsAid: [] },
    });
    expect(parNom.protection!.valeur).not.toHaveProperty('alerte', expect.anything());
    expect(journal.mock.calls.flat().join('\n')).not.toContain(ALERTE_HORS_AID);
  }, 30_000);
});

/** Remet la boucle refusée en `livraison_prete`, comme les tests de reprise du 77.6.1. */
function remettreEnLivraison(montage: Montage) {
  const boucle = lireDerniere(montage.db, montage.premier.id)!;
  boucle.etat.phase = 'livraison_prete';
  delete boucle.etat.escalade;
  delete boucle.etat.constats;
  enregistrer(montage.db, boucle);
}

describe.skipIf(!sshKeygenDisponible)('rejeu d’un ancien verdict signé (D77.6-v)', () => {
  test('un vert plus ancien après un rouge plus récent est illisible, même après un redémarrage', async () => {
    const horloge = midi('2026-12-22');
    const montage = await preparerMontage();
    const cle = `${ID}/${montage.premier.tete}`;
    const vertAncien = montage.publier('success', '2026-12-18T10:05:00.000Z').commit;
    montage.publier('failure', '2026-12-18T10:10:00.000Z');
    await bouclePrete(montage);

    const premier = creerService(montage, montage.modeVps(), horloge);
    await premier.tic();
    expect(conditions(montage).ci).toMatchObject({
      vraie: false,
      valeur: { lecture: 'lu', verdict: { conclusion: 'failure' } },
    });
    // La mémoire est persistée avec l'état de la boucle.
    expect(lireDerniere(montage.db, montage.premier.id)!.etat).toMatchObject({
      verdictsLus: { [cle]: '2026-12-18T10:10:00.000Z' },
    });
    await premier.fermer();

    // Quelqu'un qui peut écrire refs/aid-ci/* remet le vieux vert, toujours bien signé.
    sh(montage.origin, 'update-ref', `refs/aid-ci/${montage.premier.tete}`, vertAncien);
    remettreEnLivraison(montage);
    horloge.heure += 5 * 60_000;
    const second = creerService(montage, montage.modeVps(), horloge);
    await second.tic();

    expect(conditions(montage).ci).toMatchObject({
      vraie: false,
      raison: 'illisible',
      valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_REJEU },
    });
    expect(lireDerniere(montage.db, montage.premier.id)!.etat).toMatchObject({
      verdictsLus: { [cle]: '2026-12-18T10:10:00.000Z' },
    });

    // Un vert plus récent que le rouge est lu, et devient la mémoire.
    montage.publier('success', '2026-12-18T10:20:00.000Z');
    remettreEnLivraison(montage);
    horloge.heure += 5 * 60_000;
    await second.tic();
    expect(conditions(montage).ci).toMatchObject({ vraie: true, valeur: { lecture: 'lu' } });
    expect(lireDerniere(montage.db, montage.premier.id)!.etat).toMatchObject({
      verdictsLus: { [cle]: '2026-12-18T10:20:00.000Z' },
    });
  }, 60_000);

  test('le même verdict relu (juge_le égal) reste lu', async () => {
    const horloge = midi('2026-12-22');
    const montage = await preparerMontage();
    montage.publier('failure', '2026-12-18T10:10:00.000Z');
    await bouclePrete(montage);
    const service = creerService(montage, montage.modeVps(), horloge);
    await service.tic();
    remettreEnLivraison(montage);
    horloge.heure += 5 * 60_000;
    await service.tic();
    expect(conditions(montage).ci).toMatchObject({
      vraie: false,
      valeur: { lecture: 'lu', verdict: { conclusion: 'failure' } },
    });
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('après le merge : le commit rendu (D77.6-t b)', () => {
  /** Deux tics : la relecture passe en attente, puis la suivante merge. */
  async function merger(
    strategie: 'squash' | 'merge',
    parents?: (montage: Montage, concurrent: string) => string[],
  ) {
    tenirHorsPerimetre();
    const horloge = midi('2026-12-22');
    const montage = await preparerMontage({ strategie });
    montage.publier('success');
    const concurrent = sh(
      montage.origin,
      'commit-tree',
      `${montage.base}^{tree}`,
      '-p',
      montage.base,
      '-m',
      'Merge concurrent',
    );
    if (parents) montage.configurer({ parents: parents(montage, concurrent) });
    await bouclePrete(montage);
    const service = creerService(montage, montage.modeVps(), horloge);
    await service.tic();
    expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'merge_en_cours' });
    horloge.heure += 2 * 60_000;
    await service.tic();
    expect(appelsMerge(montage.appels())).toHaveLength(1);
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    return { montage, service, fusion };
  }

  test.each(['squash', 'merge'] as const)(
    '%s sur le main relu : mergée, sans alerte',
    async (strategie) => {
      const { montage, service, fusion } = await merger(strategie);
      expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'mergee', shaMerge: fusion });
      expect(JSON.stringify(service.lire(montage.premier.id))).not.toContain('merge-hors-base');
    },
    60_000,
  );

  test.each([
    ['squash dont le parent n’est pas le main relu', 'squash', (_m: Montage, c: string) => [c]],
    ['squash à deux parents', 'squash', () => ['main', 'tete']],
    [
      'merge dont le premier parent n’est pas le main relu',
      'merge',
      (_m: Montage, c: string) => [c, 'tete'],
    ],
    [
      'merge dont le second parent n’est pas la tête',
      'merge',
      (_m: Montage, c: string) => ['main', c],
    ],
    ['merge à un seul parent', 'merge', () => ['main']],
  ] as const)(
    '%s : alerte merge-hors-base et escalade',
    async (_cas, strategie, parents) => {
      const { montage, service, fusion } = await merger(strategie, parents);
      expect(service.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        shaMerge: fusion,
        escalade: {
          raison: 'merge_hors_base',
          constats: expect.arrayContaining([MERGE_HORS_BASE]),
        },
      });
    },
    60_000,
  );
});

describe.skipIf(!sshKeygenDisponible)('mode gh : gh.jsonl identique à aujourd’hui', () => {
  // Relevé sur main 7f0fd5bb avec ce même montage : les lectures gh d'une relecture de merge.
  const ATTENDU = [
    '["api","repos/exemple/depot/branches/main/protection"]',
    '["api","repos/exemple/depot/commits/<tete>/check-runs?filter=latest","--paginate","--slurp"]',
    '["api","repos/exemple/depot/commits/<tete>/statuses","--paginate","--slurp"]',
    '["api","repos/exemple/depot/rules/branches/main","--paginate","--slurp"]',
    '["pr","view","7","--json","number,headRefOid,baseRefName,headRefName,headRepositoryOwner,isDraft,isCrossRepository,headRepository,mergeable,statusCheckRollup,state,mergeCommit"]',
  ];

  test('une relecture en mode gh fait exactement les mêmes appels gh', async () => {
    const montage = await preparerMontage();
    montage.publier('success');
    await bouclePrete(montage);
    const service = creerService(montage, { ci: 'gh' }, midi('2026-12-22'));
    await service.tic();
    const appels = montage
      .appels()
      .map((args) => JSON.stringify(args).replaceAll(montage.premier.tete, '<tete>'))
      .sort();
    expect(appels).toEqual(ATTENDU);
    expect(conditions(montage).protection).toMatchObject({ valeur: { strict: true } });
    expect(conditions(montage).ci!.valeur).not.toHaveProperty('source');
  }, 30_000);
});

describe('main.ts : modeCi porte l’id, les signataires et la garde du dépôt', () => {
  test('vps avec et sans garde ; gh ailleurs', async () => {
    const montage = await preparerMontage();
    const avant = depsConstruites.length;
    const { d } = await startTestDaemon(undefined, {
      config: {
        github: {
          bin: '',
          signataires: montage.signataires,
          // D77.6-bd : l'empreinte lue au chargement, portée par le mode.
          empreinteCle: montage.vps.empreinte,
          depots: {
            [REPO]: { ci: 'vps', id: ID, garde: { type: 'aid', jusqu_au: '2027-01-08' } },
            'exemple/autre': { ci: 'vps', id: 'autre' },
            'exemple/gh': { ci: 'gh' },
          },
        },
      } as never,
    });
    await d.stop();
    const deps = depsConstruites.slice(avant);
    expect(deps).toHaveLength(1);
    const modeCi = deps[0]!.modeCi as (depot: string | null) => unknown;
    expect(modeCi(REPO)).toEqual({
      ci: 'vps',
      id: ID,
      signataires: montage.signataires,
      empreinteCle: montage.vps.empreinte,
      garde: { type: 'aid', jusqu_au: '2027-01-08' },
    });
    expect(modeCi('Exemple/Autre')).toEqual({
      ci: 'vps',
      id: 'autre',
      signataires: montage.signataires,
      empreinteCle: montage.vps.empreinte,
    });
    expect(modeCi('exemple/gh')).toEqual({ ci: 'gh' });
    expect(modeCi(null)).toEqual({ ci: 'gh' });
  }, 30_000);
});

/*
 * 77.6.3a, passe 2 : les retours de Codex sur 38bdd57f (tri-codex-7763a.md, D77.6-ab à ag),
 * au niveau du service.
 *
 * Choix du testeur :
 * - réconciliation (D77.6-ab) : après un `gh pr merge` en erreur, la PR trouvée MERGED est
 *   traitée comme un merge rendu (contrôle des parents, `shaMerge`) ; relecture impossible, la
 *   boucle reste en `merge_en_cours`, sans escalade, et le passage suivant réconcilie ;
 * - merge externe (D77.6-ad) : une PR trouvée mergée sans la marque d'AID est consignée dans
 *   `etat.mergeExterne` (son SHA), jamais dans `shaMerge` ; `shaMerge` garde son sens (merge
 *   d'AID), et seul lui exclut un commit de `horsAid` ;
 * - commits distants (D77.6-ac) : un commit poussé depuis un autre clone est signalé comme
 *   un commit du clone ;
 * - approbations (D77.6-ag) : une valeur présente et invalide rend la protection `illisible`,
 *   comme une réponse illisible.
 */

const garde2027 = { type: 'aid' as const, jusqu_au: '2027-01-08' };

/** Deux tics jusqu'au merge (comme `merger` plus haut) ; `avant` règle le faux gh. */
async function jusquAuMerge(
  avant: (montage: Montage, concurrent: string) => void,
  strategie: 'squash' | 'merge' = 'squash',
) {
  tenirHorsPerimetre();
  const horloge = midi('2026-12-22');
  const montage = await preparerMontage({ strategie });
  montage.publier('success');
  const concurrent = sh(
    montage.origin,
    'commit-tree',
    `${montage.base}^{tree}`,
    '-p',
    montage.base,
    '-m',
    'Merge concurrent',
  );
  avant(montage, concurrent);
  await bouclePrete(montage);
  const service = creerService(montage, montage.modeVps(), horloge);
  await service.tic();
  expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'merge_en_cours' });
  horloge.heure += 2 * 60_000;
  await service.tic();
  expect(appelsMerge(montage.appels())).toHaveLength(1);
  return { montage, service, horloge };
}

describe.skipIf(!sshKeygenDisponible)('erreur après un merge effectif (D77.6-ab)', () => {
  test('gh merge réellement puis sort en erreur, main avait avancé : merge_hors_base, shaMerge consigné', async () => {
    const { montage, service } = await jusquAuMerge((montage, concurrent) => {
      montage.configurer({ parents: [concurrent], echecMerge: 'apres' });
    });
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    expect(fusion).not.toBe(montage.base);
    expect(service.lire(montage.premier.id)).toMatchObject({
      phase: 'escalade',
      shaMerge: fusion,
      escalade: {
        raison: 'merge_hors_base',
        constats: expect.arrayContaining([MERGE_HORS_BASE]),
      },
    });
  }, 60_000);

  test('gh merge puis sort en erreur, sur le main relu : mergée, sans refus', async () => {
    const { montage, service } = await jusquAuMerge((montage) => {
      montage.configurer({ echecMerge: 'apres' });
    });
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'mergee', shaMerge: fusion });
  }, 60_000);

  test('relecture de la PR impossible aussi : ni merge_refuse, et le passage suivant réconcilie', async () => {
    const { montage, service, horloge } = await jusquAuMerge((montage) => {
      montage.configurer({ echecMerge: 'apres', echecVueApresMerge: true });
    });
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    const lu = service.lire(montage.premier.id) as { phase: string; escalade: unknown };
    expect(lu.phase).toBe('merge_en_cours');
    expect(lu.escalade).toBeNull();
    // L'état de reprise est persisté : un autre service le reprend.
    await service.fermer();

    montage.configurer({ echecVueApresMerge: false });
    horloge.heure += 2 * 60_000;
    const repris = creerService(montage, montage.modeVps(), horloge);
    await repris.tic();
    expect(appelsMerge(montage.appels())).toHaveLength(1);
    expect(repris.lire(montage.premier.id)).toMatchObject({ phase: 'mergee', shaMerge: fusion });
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('commit distant inconnu du clone (D77.6-ac)', () => {
  test('un commit créé dans un autre clone puis poussé sur origin : alerte horsAid', async () => {
    tenirHorsPerimetre();
    const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
    let pousse = '';
    const { montage, conditions: parNom } = await unTic(
      { garde: garde2027, regles: 'erreur' },
      (montage) => {
        montage.publier('success');
        const ailleurs = mkdtempSync(join(tmpdir(), 'aid-autre-clone-'));
        try {
          const clone = join(ailleurs, 'clone');
          sh(ailleurs, 'clone', '-q', montage.origin, clone);
          commitFile(clone, 'ailleurs.md', 'Poussé d’ailleurs.\n', 'Correction poussée d’ailleurs');
          pousse = sh(clone, 'rev-parse', 'HEAD');
          sh(clone, 'push', '-q', 'origin', 'HEAD:main');
        } finally {
          rmSync(ailleurs, { recursive: true, force: true });
        }
      },
      midi('2027-01-05'),
    );
    // Témoin (A1) : le fetch par SHA écrit l'objet, mais aucune ref locale du clone du daemon
    // ne contient le commit poussé d'ailleurs, comme pour D77.6-b.
    expect(sh(montage.clone, 'for-each-ref', '--contains', pousse)).toBe('');
    expect(parNom.protection).toMatchObject({
      vraie: true,
      valeur: { garde: 'aid', horsAid: [pousse], alerte: ALERTE_HORS_AID },
    });
    expect(journal.mock.calls.flat().join('\n')).toContain(ALERTE_HORS_AID);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('merge humain non attribué à AID (D77.6-ad)', () => {
  test('la confirmation expire, un merge manuel a lieu : le commit est signalé par la boucle suivante', async () => {
    tenirHorsPerimetre();
    const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
    const horloge = midi('2027-01-05');
    const montage = await preparerMontage({ regles: 'erreur' });
    const second: Sujet = montage.ajouterSujet();
    const boucleId = boucleAuMerge(montage, montage.modeVps(garde2027));
    // Une demande de confirmation PDA ouverte, expirée sans réponse : AID n'a rien lancé.
    montage.db
      .prepare(
        `INSERT INTO pda_demandes (id, action, sujet, h_demande, numero, echeance, etat, cree_a, params)
         VALUES ('dem-expiree', 'merge', 'merge', 'h', '1234', ?, 'ouverte', 'date', ?)`,
      )
      .run(horloge.heure - 60_000, JSON.stringify({ daemon: { boucleId } }));
    // Un administrateur merge la PR à la main.
    const manuel = sh(
      montage.origin,
      'commit-tree',
      `${montage.premier.tete}^{tree}`,
      '-p',
      montage.base,
      '-m',
      'Merge manuel',
    );
    sh(montage.origin, 'update-ref', 'refs/heads/main', manuel);
    montage.configurer({ fusions: { [montage.premier.numero]: manuel } });

    const premier = creerService(montage, montage.modeVps(garde2027), horloge);
    await premier.tic();
    expect(appelsMerge(montage.appels())).toEqual([]);
    const etat = lireDerniere(montage.db, montage.premier.id)!.etat as { shaMerge?: string };
    expect(etat.shaMerge).toBeUndefined();
    expect(etat).toMatchObject({ mergeExterne: manuel });
    await premier.fermer();

    // La boucle suivante, sur le même dépôt en garde aid.
    await bouclePrete(montage, second, 'boucle-suivante');
    horloge.heure += 60_000;
    const suivant = creerService(montage, montage.modeVps(garde2027), horloge);
    await suivant.tic();
    const etape = lireDerniere(montage.db, second.id)!.etat.etapes.at(-1)!;
    const protection = etape.conditionsMerge?.find(({ nom }) => nom === 'protection');
    expect(protection).toMatchObject({
      vraie: true,
      valeur: { garde: 'aid', horsAid: [manuel], alerte: ALERTE_HORS_AID },
    });
    expect(journal.mock.calls.flat().join('\n')).toContain(ALERTE_HORS_AID);
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('statusCheckRollup non lu en mode vps (D77.6-ae)', () => {
  test('le faux gh refuse toute requête qui contient statusCheckRollup : le merge vps passe', async () => {
    const { montage, service } = await jusquAuMerge((montage) => {
      montage.configurer({ refuserRollup: true });
    });
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'mergee', shaMerge: fusion });
    expect(
      montage.appels().filter((args) => args.some((arg) => arg.includes('statusCheckRollup'))),
    ).toEqual([]);
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('required_approving_review_count validé (D77.6-ag)', () => {
  const avecApprobations = (valeur: unknown): Regle[] =>
    reglesTransition().map((regle) =>
      regle.type === 'pull_request'
        ? { ...regle, parameters: { ...regle.parameters, required_approving_review_count: valeur } }
        : regle,
    );

  test.each([
    ['une chaîne', '2'],
    ['un négatif', -1],
    ['un flottant', 1.5],
  ])(
    '%s (%j) : protection illisible, merge refusé',
    async (_cas, valeur) => {
      const {
        montage,
        service,
        conditions: parNom,
      } = await unTic({ regles: avecApprobations(valeur) }, (montage) => {
        montage.publier('success');
      });
      expect(parNom.protection).toMatchObject({ vraie: false, raison: 'illisible' });
      expect(service.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
      });
    },
    30_000,
  );

  test('absente : null, protection vraie', async () => {
    const regles = reglesTransition().map((regle) => {
      if (regle.type !== 'pull_request') return regle;
      const parameters = { ...regle.parameters };
      delete parameters.required_approving_review_count;
      return { ...regle, parameters };
    });
    const { conditions: parNom } = await unTic({ regles }, (montage) => {
      montage.publier('success');
    });
    expect(parNom.protection).toMatchObject({
      vraie: true,
      valeur: { garde: 'ruleset', required_approving_review_count: null },
    });
  }, 30_000);
});

/*
 * 77.6.3a, passe 3 : les retours de Codex sur fbb8a487 (tri-codex-7763a-b.md, D77.6-ai à
 * D77.6-am), au niveau du service.
 *
 * Choix du testeur :
 * - D77.6-ai : la mémoire du rejeu est commune à toutes les boucles d'un couple (dépôt,
 *   tête). Une seule boucle active par sujet (index `boucles_sujet_actif`) : la boucle 1 est
 *   abandonnée (`arretee`), puis une boucle 2 reprend la même tête. La mémoire est alimentée par
 *   une vraie lecture de la boucle 1, jamais écrite à la main : son emplacement reste libre ;
 * - D77.6-aj : `info/grafts` ou `shallow` dans le dépôt git du clone, présents dès le GO
 *   (avant le relevé des métadonnées), rendent la protection `illisible`
 *   (`{ vraie: false, raison: 'illisible' }`), en garde aid comme en garde ruleset ; le texte
 *   fixe est libre, mais ne contient aucun chemin local ; aucun `gh pr merge` ;
 * - D77.6-ak : la relecture d'après merge est rendue incomplète par le faux gh
 *   (`vueApresMerge` : `{}`, état nul, `MERGED` sans SHA, `MERGED` avec un SHA invalide) ou
 *   impossible (`echecVueApresMerge`). La boucle reste en `merge_en_cours`, sans escalade ; au
 *   passage suivant, la relecture fiable conclut : merge d'AID consigné dans `shaMerge` (la
 *   marque a donc été gardée), contrôle des parents compris ;
 * - D77.6-al : la seconde tentative est posée comme la pose le service après une demande de
 *   confirmation PDA restée sans réponse (étape `merge` suivante, `merger`, `tentativeMerge`,
 *   même preuve ; demande `ouverte` échue), comme le test D77.6-ad ci-dessus ; la marque n'est
 *   jamais lue directement : seul compte où le merge humain est consigné ;
 * - D77.6-am : la chaîne sentinelle du stderr de gh est cherchée dans TOUTES les tables de la
 *   base SQLite (données de boucle, étapes, demandes…) et dans tout ce qui passe par console.
 */

/** Toutes les lignes de toutes les tables de la base, sérialisées. */
function toutLeContenu(montage: Montage) {
  const tables = montage.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  return tables
    .map(({ name }) => JSON.stringify(montage.db.prepare(`SELECT * FROM "${name}"`).all()))
    .join('\n');
}

describe.skipIf(!sshKeygenDisponible)('mémoire du rejeu commune aux boucles (D77.6-ai)', () => {
  test('la boucle 1 lit un rouge de 10:30 ; une boucle 2 sur la même tête voit un vert signé de 10:05 republié : ci illisible, merge refusé', async () => {
    const horloge = midi('2026-12-22');
    const montage = await preparerMontage();
    const vertAncien = montage.publier('success', '2026-12-18T10:05:00.000Z').commit;
    montage.publier('failure', '2026-12-18T10:30:00.000Z');
    await bouclePrete(montage, montage.premier, 'boucle-1');
    const service = creerService(montage, montage.modeVps(), horloge);
    await service.tic();
    expect(conditions(montage).ci).toMatchObject({
      vraie: false,
      valeur: { lecture: 'lu', verdict: { conclusion: 'failure' } },
    });

    // La boucle 1 est abandonnée ; une boucle 2, d'un autre identifiant, reprend la même tête.
    const abandonnee = lireDerniere(montage.db, montage.premier.id)!;
    expect(abandonnee.id).toBe('boucle-1');
    abandonnee.etat.phase = 'arretee';
    enregistrer(montage.db, abandonnee);
    sh(montage.origin, 'update-ref', `refs/aid-ci/${montage.premier.tete}`, vertAncien);
    await bouclePrete(montage, montage.premier, 'boucle-2');
    horloge.heure += 5 * 60_000;
    await service.tic();

    expect(lireDerniere(montage.db, montage.premier.id)!.id).toBe('boucle-2');
    expect(conditions(montage).ci).toMatchObject({
      vraie: false,
      raison: 'illisible',
      valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_REJEU },
    });
    expect(service.lire(montage.premier.id)).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'merge_refuse' },
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('grafts et clones superficiels refusés (D77.6-aj)', () => {
  test.each([
    ['info/grafts', 'garde aid'],
    ['shallow', 'garde aid'],
    ['info/grafts', 'garde ruleset'],
    ['shallow', 'garde ruleset'],
  ] as const)(
    '%s présent dès le GO, %s : protection illisible, aucun merge',
    async (fichier, cas) => {
      tenirHorsPerimetre();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const garde = cas === 'garde aid' ? garde2027 : undefined;
      const horloge = midi('2027-01-05');
      const montage = await preparerMontage(garde ? { regles: 'erreur' } : {});
      montage.publier('success');
      // Une ligne qui ne retire aucun commit de l'histoire : seule la présence du fichier compte.
      const gitDir = sh(montage.clone, 'rev-parse', '--absolute-git-dir');
      mkdirSync(join(gitDir, 'info'), { recursive: true });
      writeFileSync(join(gitDir, fichier), `${montage.go}\n`);
      await bouclePrete(montage);
      const service = creerService(montage, montage.modeVps(garde), horloge);
      await service.tic();
      const protection = conditions(montage).protection;
      expect(protection).toMatchObject({ vraie: false, raison: 'illisible' });
      expect(JSON.stringify(protection)).not.toContain(montage.dossier);
      horloge.heure += 2 * 60_000;
      await service.tic();
      expect(appelsMerge(montage.appels())).toEqual([]);
    },
    60_000,
  );
});

describe.skipIf(!sshKeygenDisponible)('relecture de la PR après gh pr merge (D77.6-ak)', () => {
  test.each([
    ['{}', {}],
    ['un état nul', { state: null, mergeCommit: null }],
    ['MERGED sans SHA', { state: 'MERGED', mergeCommit: null }],
    ['MERGED avec un SHA invalide', { state: 'MERGED', mergeCommit: { oid: 'zzz' } }],
  ])(
    'merge effectif, gh en erreur, relecture %s : merge_en_cours, puis réconciliation',
    async (_cas, vue) => {
      const { montage, service, horloge } = await jusquAuMerge((montage) => {
        montage.configurer({ echecMerge: 'apres', vueApresMerge: vue });
      });
      const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
      expect(fusion).not.toBe(montage.base);
      const lu = service.lire(montage.premier.id) as { phase: string; escalade: unknown };
      expect(lu.phase).toBe('merge_en_cours');
      expect(lu.escalade).toBeNull();

      // La relecture redevient fiable : le passage suivant réconcilie, sans relancer de merge.
      montage.configurer({ vueApresMerge: undefined });
      horloge.heure += 2 * 60_000;
      await service.tic();
      expect(appelsMerge(montage.appels())).toHaveLength(1);
      const etat = lireDerniere(montage.db, montage.premier.id)!.etat as {
        mergeExterne?: string;
      };
      expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'mergee', shaMerge: fusion });
      expect(etat.mergeExterne).toBeUndefined();
    },
    60_000,
  );

  test('gh pr merge réussit, la relecture subit une erreur réseau : merge_en_cours, puis contrôle des parents', async () => {
    const { montage, service, horloge } = await jusquAuMerge((montage, concurrent) => {
      montage.configurer({ parents: [concurrent], echecVueApresMerge: true });
    });
    const fusion = sh(montage.origin, 'rev-parse', 'refs/heads/main');
    const lu = service.lire(montage.premier.id) as { phase: string; escalade: unknown };
    expect(lu.phase).toBe('merge_en_cours');
    expect(lu.escalade).toBeNull();

    montage.configurer({ echecVueApresMerge: false });
    horloge.heure += 2 * 60_000;
    await service.tic();
    expect(appelsMerge(montage.appels())).toHaveLength(1);
    expect(service.lire(montage.premier.id)).toMatchObject({
      phase: 'escalade',
      shaMerge: fusion,
      escalade: {
        raison: 'merge_hors_base',
        constats: expect.arrayContaining([MERGE_HORS_BASE]),
      },
    });
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)('marque de merge rattachée à la tentative (D77.6-al)', () => {
  test('deux tentatives sur la même tête : la première échoue sans merger et se réconcilie par reprise ; un merge humain après l’expiration de la seconde va dans mergeExterne', async () => {
    // Tentative 1 : gh pr merge échoue sans merger, la relecture immédiate est impossible.
    const { montage, service, horloge } = await jusquAuMerge((montage) => {
      montage.configurer({ echecMerge: 'avant', echecVueApresTentative: true });
    });
    expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
    expect(service.lire(montage.premier.id)).toMatchObject({ phase: 'merge_en_cours' });

    // Reprise : la PR est relue ouverte, réconciliation définitive sans merge.
    montage.configurer({ echecVueApresTentative: false });
    horloge.heure += 2 * 60_000;
    await service.tic();
    expect(service.lire(montage.premier.id)).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'merge_refuse' },
    });

    // Tentative 2 sur la même tête : sa demande de confirmation expire sans réponse.
    const boucle = lireDerniere(montage.db, montage.premier.id)!;
    const premiere = boucle.etat.etapes.at(-1)!;
    expect(premiere).toMatchObject({ type: 'merge', tentative: 1 });
    boucle.etat.phase = 'merge_en_cours';
    delete boucle.etat.escalade;
    delete boucle.etat.constats;
    boucle.etat.etapes.push({
      type: 'merge',
      tentative: 2,
      sousEtat: 'merger',
      debut: horloge.heure,
      echeance: null,
      agentId: null,
      issue: null,
      teteDepart: montage.premier.tete,
      tentativeMerge: true,
      modeCi: premiere.modeCi,
      preuve: premiere.preuve,
    } as (typeof boucle.etat.etapes)[number]);
    enregistrer(montage.db, boucle);
    montage.db
      .prepare(
        `INSERT INTO pda_demandes (id, action, sujet, h_demande, numero, echeance, etat, cree_a, params)
         VALUES ('dem-seconde', 'merge', 'merge', 'h', '1235', ?, 'ouverte', 'date', ?)`,
      )
      .run(horloge.heure + 30_000, JSON.stringify({ daemon: { boucleId: boucle.id } }));
    // Après l'expiration, un administrateur merge la PR à la main.
    const manuel = sh(
      montage.origin,
      'commit-tree',
      `${montage.premier.tete}^{tree}`,
      '-p',
      montage.base,
      '-m',
      'Merge manuel',
    );
    sh(montage.origin, 'update-ref', 'refs/heads/main', manuel);
    montage.configurer({ fusions: { [montage.premier.numero]: manuel } });
    horloge.heure += 60_000;
    await service.tic();

    expect(appelsMerge(montage.appels())).toHaveLength(1);
    const etat = lireDerniere(montage.db, montage.premier.id)!.etat as {
      shaMerge?: string;
      mergeExterne?: string;
    };
    expect(etat.shaMerge).toBeUndefined();
    expect(etat).toMatchObject({ mergeExterne: manuel });
  }, 60_000);
});

describe.skipIf(!sshKeygenDisponible)(
  'erreurs externes traduites avant persistance (D77.6-am)',
  () => {
    const SENTINELLE = 'SENTINELLE-77-6-am https://jeton:secret@exemple.invalid/x';

    test.each([
      [
        'gh pr merge refusé sans merger, PR relue ouverte',
        { echecMerge: 'avant', stderrMerge: SENTINELLE },
      ],
      [
        'gh pr view en erreur à la préparation du merge',
        { echecVueChamps: 'number,headRefOid,state', stderrVue: SENTINELLE },
      ],
    ] as const)(
      'stderr de gh (%s) : la sentinelle n’est ni persistée ni journalisée',
      async (_cas, reglage) => {
        const journaux = (['error', 'warn', 'log', 'info', 'debug'] as const).map((niveau) =>
          vi.spyOn(console, niveau).mockImplementation(() => {}),
        );
        tenirHorsPerimetre();
        const horloge = midi('2026-12-22');
        const montage = await preparerMontage();
        montage.publier('success');
        montage.configurer(reglage);
        await bouclePrete(montage);
        const service = creerService(montage, montage.modeVps(), horloge);
        // La relecture passe en attente, la suivante tente le merge, la dernière réconcilie.
        for (let passage = 0; passage < 3; passage++) {
          await service.tic();
          horloge.heure += 2 * 60_000;
        }
        expect(service.lire(montage.premier.id)).toMatchObject({
          phase: 'escalade',
          escalade: { raison: 'merge_refuse' },
        });
        expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
        // Témoin : le faux gh a bien été réglé pour écrire la sentinelle sur son stderr.
        expect(readFileSync(join(montage.dossier, 'gh-etat.json'), 'utf8')).toContain(SENTINELLE);

        expect(toutLeContenu(montage)).not.toContain('SENTINELLE');
        expect(JSON.stringify(service.lire(montage.premier.id))).not.toContain('SENTINELLE');
        for (const journal of journaux)
          expect(JSON.stringify(journal.mock.calls)).not.toContain('SENTINELLE');
      },
      60_000,
    );
  },
);

/*
 * Dernier passage commun 77.5.2 + 77.6.3a (tri-final-77-verdicts-signes.md, D77.6-aq à as),
 * au niveau du service.
 *
 * Choix du testeur :
 * - D77.6-aq : la ref du verdict revient au vert pendant la lecture du rouge, par une enveloppe
 *   d'upload-pack déclarée dans la config du clone (comme A2 et A3) : au fetch qui demande le
 *   rouge, elle replace la ref d'origin sur le vert avant de rendre la main. Le second
 *   `ls-remote` voit donc le vert : la première lecture reste `illisible` (refus inchangé, texte
 *   fixe libre). La lecture suivante, ref stable sur le vert, passe par les conditions d'une
 *   relecture de la même boucle remise en livraison : `illisible`, RAISON_REJEU, aucun merge.
 *   L'emplacement du maximum partagé reste libre : il n'est observé que par ce refus ;
 * - D77.6-ar : l'identité persistée d'une boucle est le `repo` (`owner/repo`) de la preuve de son
 *   étape `merge` (le seul `owner/repo` qu'AID persiste aujourd'hui), et sa base la base du
 *   sujet (`topics.base`). Trois commits sont sur main après le GO, chacun le `shaMerge` d'une
 *   boucle mergée : S1 par une boucle du même dépôt et de la même base (exclu de `horsAid`),
 *   S2 par une boucle d'un autre dépôt qui partage l'objet (signalé), S3 par une boucle du même
 *   dépôt mais d'une autre base (signalé). `horsAid` vaut exactement [S3, S2], dans l'ordre de
 *   `rev-list --first-parent` ;
 * - D77.6-as : un faux git du PATH (comme D77.6-ah) journalise chaque appel. `shallow` présent
 *   dès le GO : aucun appel `merge-base` ; témoin : le relevé de `histoireAlteree`
 *   (`rev-parse --path-format=absolute`) passe bien par ce git, comme le contrôle de base.
 */

describe.skipIf(!sshKeygenDisponible)(
  'verdict authentifié mémorisé même si sa ref bouge pendant la lecture (D77.6-aq)',
  () => {
    test('rouge signé de 10:30 vérifié, la ref revient au vert de 10:05 avant le second ls-remote : illisible ; la lecture suivante du vert est refusée', async () => {
      const horloge = midi('2026-12-22');
      const montage = await preparerMontage();
      const tete = montage.premier.tete;
      const vert = montage.publier('success', '2026-12-18T10:05:00.000Z').commit;
      const rouge = montage.publier('failure', '2026-12-18T10:30:00.000Z').commit;
      // Le vert reste joignable sur origin : seul refs/aid-ci/<tête> bouge.
      sh(montage.origin, 'update-ref', 'refs/garde/vert', vert);
      const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const enveloppe = join(montage.dossier, 'upload-pack.cjs');
      writeFileSync(
        enveloppe,
        `#!${process.execPath}
const { execFileSync, spawn } = require('node:child_process');
const vrai = ${JSON.stringify(vrai)};
const enfant = spawn(vrai, ['upload-pack', ...process.argv.slice(2)], {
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
  if (demandes.includes(${JSON.stringify(`want ${rouge}`)}))
    execFileSync(vrai, ['--git-dir=' + ${JSON.stringify(montage.origin)}, 'update-ref', ${JSON.stringify(`refs/aid-ci/${tete}`)}, ${JSON.stringify(vert)}]);
  process.exit(code ?? 1);
});
`,
        { mode: 0o755 },
      );
      sh(montage.clone, 'config', 'remote.origin.uploadpack', enveloppe);
      await bouclePrete(montage);
      const service = creerService(montage, montage.modeVps(), horloge);

      // Première lecture : le rouge est vérifié, puis la ref revient au vert : illisible.
      await service.tic();
      expect(sh(montage.origin, 'rev-parse', `refs/aid-ci/${tete}`)).toBe(vert);
      expect(conditions(montage).ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'illisible', verdict: null },
      });
      expect((conditions(montage).ci!.valeur as { raison: string }).raison).not.toBe(RAISON_REJEU);
      expect(appelsMerge(montage.appels())).toEqual([]);

      // Lecture suivante, ref stable sur le vert de 10:05 : refusée comme rejeu.
      // L'enveloppe reste en place (la config du clone fait partie de ses métadonnées) : elle
      // n'agit qu'au fetch qui demande le rouge.
      remettreEnLivraison(montage);
      horloge.heure += 5 * 60_000;
      await service.tic();
      expect(conditions(montage).ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_REJEU },
      });
      horloge.heure += 2 * 60_000;
      await service.tic();
      expect(appelsMerge(montage.appels())).toEqual([]);
    }, 60_000);
  },
);

/** Une boucle mergée d'un autre sujet, son étape `merge` portant la preuve de `repo`. */
function boucleMergee(
  montage: Montage,
  { id, repo, base, sha }: { id: string; repo: string; base: string; sha: string },
) {
  montage.db
    .prepare(
      "INSERT INTO topics VALUES (?,'ws_1',?,'T','feat',?,?,'/definitely/missing','merged',NULL,'disabled','t0','t0',NULL,NULL,NULL)",
    )
    .run(`tp_${id}`, id, `feat/${id}`, base);
  creer(montage.db, {
    id: `boucle-${id}`,
    sujetId: `tp_${id}`,
    etat: {
      phase: 'mergee',
      tete: sha,
      livraison: 'preuves',
      go: montage.go,
      shaMerge: sha,
      etapes: [
        {
          type: 'merge',
          tentative: 1,
          sousEtat: 'merger',
          debut: 0,
          echeance: null,
          agentId: null,
          issue: null,
          tentativeMerge: true,
          modeCi: montage.modeVps(garde2027),
          preuve: construirePreuve(repo, sha, montage.go, sha, [], montage.go, 0, ['77.6'], 0, 0),
        },
      ],
    } as unknown as EtatBoucle,
  });
}

describe.skipIf(!sshKeygenDisponible)(
  'horsAid : merges d’AID filtrés par dépôt et par base (D77.6-ar)',
  () => {
    test('deux dépôts partagent le même objet ; AID ne l’a mergé que dans l’autre : la boucle de ce dépôt le signale dans horsAid', async () => {
      tenirHorsPerimetre();
      const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
      let s2 = '';
      let s3 = '';
      const { montage, conditions: parNom } = await unTic(
        { garde: garde2027, regles: 'erreur', commitHorsAid: true },
        (montage) => {
          montage.publier('success');
          // S2 puis S3 avancent main sur origin, au-dessus de S1 (= montage.base).
          s2 = sh(
            montage.origin,
            'commit-tree',
            `${montage.base}^{tree}`,
            '-p',
            montage.base,
            '-m',
            'S2',
          );
          s3 = sh(montage.origin, 'commit-tree', `${montage.base}^{tree}`, '-p', s2, '-m', 'S3');
          sh(montage.origin, 'update-ref', 'refs/heads/main', s3);
          // S1 : mergé par AID dans ce dépôt, sur cette base.
          boucleMergee(montage, { id: 'meme', repo: REPO, base: 'main', sha: montage.base });
          // S2 : le même objet, mergé par AID dans un autre dépôt seulement.
          boucleMergee(montage, {
            id: 'autre',
            repo: 'exemple/autre-depot',
            base: 'main',
            sha: s2,
          });
          // S3 : mergé par AID dans ce dépôt, mais sur une autre base.
          boucleMergee(montage, { id: 'base', repo: REPO, base: 'develop', sha: s3 });
        },
        midi('2027-01-05'),
      );
      expect(montage.base).not.toBe(montage.go);
      expect(parNom.protection).toMatchObject({
        vraie: true,
        valeur: { garde: 'aid', horsAid: [s3, s2], alerte: ALERTE_HORS_AID },
      });
      expect(journal.mock.calls.flat().join('\n')).toContain(ALERTE_HORS_AID);
    }, 30_000);
  },
);

describe.skipIf(!sshKeygenDisponible)('pas de merge-base sur un clone altéré (D77.6-as)', () => {
  test.each(['garde aid', 'garde ruleset'] as const)(
    'shallow présent dès le GO, %s : base illisible, aucun appel merge-base',
    async (cas) => {
      tenirHorsPerimetre();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const garde = cas === 'garde aid' ? garde2027 : undefined;
      const horloge = midi('2027-01-05');
      const montage = await preparerMontage(garde ? { regles: 'erreur' } : {});
      montage.publier('success');
      const gitDir = sh(montage.clone, 'rev-parse', '--absolute-git-dir');
      writeFileSync(join(gitDir, 'shallow'), `${montage.go}\n`);
      await bouclePrete(montage);
      const journalGit = join(montage.dossier, 'git-appels.log');
      writeFileSync(journalGit, '');
      poserFauxGit(montage.dossier, [`  *) printf '%s\\n' "$*" >> '${journalGit}' ;;`]);
      const service = creerService(montage, montage.modeVps(garde), horloge);
      await service.tic();

      const appels = readFileSync(journalGit, 'utf8').split('\n').filter(Boolean);
      // Témoin : le faux git voit bien les appels du service, dont le relevé de histoireAlteree.
      expect(appels.some((ligne) => ligne.includes('rev-parse --path-format=absolute'))).toBe(true);
      expect(conditions(montage).protection).toMatchObject({ vraie: false, raison: 'illisible' });
      expect(appels.filter((ligne) => / merge-base /.test(` ${ligne} `))).toEqual([]);
      expect(conditions(montage).base).toMatchObject({ vraie: false, raison: 'illisible' });
    },
    60_000,
  );
});

/*
 * Mini-passage final 77.6.3a (tri-final-b.md), D77.6-aw : en mode vps, avant toute sauvegarde
 * qui suit `executerMergeDaemon`, le service reprend aussi `erreurMerge` de l'étape `merge` de
 * même numéro de tentative (comme `verdictsLus` et `mergeLance`), pour que `enregistrerEtapes`
 * ne l'efface pas.
 *
 * Choix du testeur :
 * - tout passe par `ServiceBoucle.tic()`, porte non armée (DEFAULT_CONFIG) : sans confirmation
 *   PDA, la porte appelle directement `executerMergeDaemon`. Premier tic : la relecture passe en
 *   attente ; second tic, deux minutes plus tard : conditions vraies, puis exécution ;
 * - pour que le verdict soit lu vert aux conditions mais refusé à l'exécution, un relais est
 *   posé devant le faux gh (AID_GH_BIN) : à la relecture de la base de la PR par l'exécuteur
 *   (`gh pr view <n> --json baseRefName`, que seul l'exécuteur fait, sous le verrou, avant la
 *   lecture du verdict), il pose une fois `refs/aid-ci/<tête>` sur un commit préparé, puis
 *   délègue au faux gh. Témoin : la bascule a servi ;
 * - tentative 1 : le commit préparé est un verdict vert signé par une autre clé, d'où
 *   VERDICT_ILLISIBLE ; tentative 2 (boucle remise en livraison, nouveau service) : un rouge
 *   plus récent bien signé, d'où VERDICT_NON_VERT. Les deux raisons sont aussi témoins dans
 *   `constats` (le refus vient bien de l'exécuteur, avec cette raison) ;
 * - « réouverture de la boucle » : le service est fermé, et l'état est relu de SQLite
 *   (`lireDerniere`), étapes comprises ;
 * - les `juge_le` (19 décembre) sont postérieurs à ceux des autres cas du fichier : une valeur
 *   que la carte en mémoire de D77.6-av garderait d'un autre cas sur une même tête ne peut pas
 *   changer leur issue.
 */

const VERDICT_ILLISIBLE_MERGE = 'Verdict de la tête illisible';
const VERDICT_NON_VERT_MERGE = 'Verdict de la tête non vert';

/**
 * Un relais devant le faux gh : à la relecture de la base de la PR par l'exécuteur, il pose une
 * fois `refs/aid-ci/<tête>` sur le commit en attente (`basculer`), puis délègue au faux gh.
 */
function relaisBascule(montage: Montage) {
  const fauxGh = process.env.AID_GH_BIN!;
  const bascule = join(montage.dossier, 'bascule');
  writeFileSync(bascule, '');
  const relais = join(montage.dossier, 'gh-relais.cjs');
  writeFileSync(
    relais,
    `#!${process.execPath}
const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const bascule = ${JSON.stringify(bascule)};
const champs = args.indexOf('--json') === -1 ? null : args[args.indexOf('--json') + 1];
if (args[0] === 'pr' && args[1] === 'view' && champs === 'baseRefName') {
  const commit = readFileSync(bascule, 'utf8').trim();
  if (commit) {
    execFileSync('git', ['--git-dir', ${JSON.stringify(montage.origin)}, 'update-ref',
      ${JSON.stringify(`refs/aid-ci/${montage.premier.tete}`)}, commit]);
    writeFileSync(bascule, '');
  }
}
const issue = spawnSync(${JSON.stringify(fauxGh)}, args, { stdio: 'inherit' });
process.exit(issue.status ?? 1);
`,
    { mode: 0o755 },
  );
  vi.stubEnv('AID_GH_BIN', relais);
  return {
    basculer: (commit: string) => writeFileSync(bascule, commit),
    enAttente: () => readFileSync(bascule, 'utf8').trim(),
  };
}

/** Deux tics : la relecture passe en attente, puis la suivante exécute le merge. */
async function tenterLeMerge(service: ServiceBoucle, horloge: Horloge) {
  await service.tic();
  horloge.heure += 2 * 60_000;
  await service.tic();
}

/** Les étapes `merge` persistées : [tentative, erreurMerge]. */
function erreursPersistees(montage: Montage) {
  return lireDerniere(montage.db, montage.premier.id)!
    .etat.etapes.filter(({ type }) => type === 'merge')
    .map(({ tentative, erreurMerge }) => [tentative, erreurMerge]);
}

/** Tentative 1, par le service sans confirmation PDA : verdict illisible à l'exécution. */
async function premiereTentativeRefusee() {
  tenirHorsPerimetre();
  const horloge = midi('2026-12-22');
  const montage = await preparerMontage();
  const malSigne = montage.publier('success', '2026-12-19T10:06:00.000Z', {
    cle: montage.autre,
  }).commit;
  montage.publier('success', '2026-12-19T10:05:00.000Z');
  const relais = relaisBascule(montage);
  relais.basculer(malSigne);
  await bouclePrete(montage);
  const service = creerService(montage, montage.modeVps(), horloge);
  await tenterLeMerge(service, horloge);
  // Témoins : la bascule a servi à l'exécution, les conditions avaient lu le vert bien signé.
  expect(relais.enAttente()).toBe('');
  expect(conditions(montage).ci).toMatchObject({
    vraie: true,
    valeur: { lecture: 'lu', verdict: { conclusion: 'success' } },
  });
  expect(appelsMerge(montage.appels())).toEqual([]);
  await service.fermer();
  return { montage, horloge, relais };
}

describe.skipIf(!sshKeygenDisponible)(
  'erreurMerge survit à la sauvegarde du service (D77.6-aw)',
  () => {
    test('sans confirmation PDA, un verdict illisible à l’exécution refuse le merge : après réouverture de la boucle, l’étape merge de la tentative porte erreurMerge', async () => {
      const { montage } = await premiereTentativeRefusee();

      const etat = lireDerniere(montage.db, montage.premier.id)!.etat;
      expect(etat).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
        constats: [VERDICT_ILLISIBLE_MERGE],
      });
      expect(erreursPersistees(montage)).toEqual([[1, VERDICT_ILLISIBLE_MERGE]]);
    }, 60_000);

    test('deux tentatives refusées pour deux raisons (verdict illisible, puis non vert) : après réouverture, chaque étape merge garde la sienne', async () => {
      const { montage, horloge, relais } = await premiereTentativeRefusee();

      // Tentative 2, par un nouveau service : vert plus récent aux conditions, rouge plus récent
      // encore à l'exécution.
      const rouge = montage.publier('failure', '2026-12-19T10:30:00.000Z').commit;
      montage.publier('success', '2026-12-19T10:20:00.000Z');
      relais.basculer(rouge);
      remettreEnLivraison(montage);
      horloge.heure += 5 * 60_000;
      const service = creerService(montage, montage.modeVps(), horloge);
      await tenterLeMerge(service, horloge);
      expect(relais.enAttente()).toBe('');
      expect(conditions(montage).ci).toMatchObject({
        vraie: true,
        valeur: { lecture: 'lu', verdict: { conclusion: 'success' } },
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
      await service.fermer();

      const etat = lireDerniere(montage.db, montage.premier.id)!.etat;
      expect(etat).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
        constats: [VERDICT_NON_VERT_MERGE],
      });
      expect(erreursPersistees(montage)).toEqual([
        [1, VERDICT_ILLISIBLE_MERGE],
        [2, VERDICT_NON_VERT_MERGE],
      ]);
    }, 60_000);
  },
);

/*
 * 77.6.3a, relecture du lab sur la #254 (tri-lab-254.md, D77.6-az, bb, bd), au niveau du service.
 *
 * Choix du testeur :
 * - D77.6-az : en mode vps, `base.incluse` exige en plus la réponse de
 *   `gh api repos/<owner>/<repo>/compare/<main relu>...<tête>` : `behind_by === 0` et
 *   `merge_base_commit.sha === <main relu>`. Sinon (réponse en erreur, illisible, ou qui dit
 *   non), la valeur persistée est `{ sha: <main relu>, incluse: false }` et le merge est refusé.
 *   Le faux gh rend par défaut la réponse calculée dans `origin` (EtatGh.compare). En mode gh,
 *   aucun appel compare ;
 * - D77.6-bb : quand `lecture === 'lu'`, la valeur de `ci` porte aussi `commit` (le SHA du commit
 *   de verdict) et `empreinteCle` (l'empreinte `SHA256:…` de la clé qui l'a signé). Elles sont
 *   dans les conditions persistées avec l'étape de merge, et y restent après le merge ;
 * - D77.6-bd : le mode figé porte `empreinteCle` (ModeCiGarde) ; main.ts la prend dans
 *   `config.github.empreinteCle`, lue au chargement de la configuration. Une empreinte relue du
 *   fichier différente : `ci` illisible, raison RAISON_CLE_CHANGEE.
 */

const RAISON_CLE_CHANGEE = 'Clé de signature changée depuis le démarrage.';

describe.skipIf(!sshKeygenDisponible)(
  'ascendance confirmée par GitHub en mode vps (D77.6-az)',
  () => {
    test.each([
      [
        'GitHub dit behind_by: 2',
        (montage: Montage): unknown => ({
          status: 'diverged',
          ahead_by: 1,
          behind_by: 2,
          base_commit: { sha: montage.base },
          merge_base_commit: { sha: montage.base },
        }),
      ],
      ['GitHub en erreur', (): unknown => 'erreur'],
      ['réponse illisible', (): unknown => ({ message: 'rien' })],
      [
        'behind_by: 0 mais une autre merge_base_commit',
        (montage: Montage): unknown => ({
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          base_commit: { sha: montage.base },
          merge_base_commit: { sha: 'e'.repeat(40) },
        }),
      ],
    ])(
      'D77.6-az merge-base dit oui, %s : base fausse, merge refusé',
      async (_cas, reponse) => {
        const {
          montage,
          service,
          conditions: parNom,
        } = await unTic({}, (montage) => {
          montage.publier('success');
          montage.configurer({ compare: reponse(montage) });
        });
        // Témoin : le git local dit oui.
        expect(
          spawnSync('git', ['merge-base', '--is-ancestor', montage.base, montage.premier.tete], {
            cwd: montage.clone,
          }).status,
        ).toBe(0);
        expect(parNom.base).toMatchObject({
          vraie: false,
          valeur: { sha: montage.base, incluse: false },
        });
        expect(appelsApi(montage.appels(), '/compare/').length).toBeGreaterThan(0);
        expect(service.lire(montage.premier.id)).toMatchObject({
          phase: 'escalade',
          escalade: {
            raison: 'merge_refuse',
            conditions: expect.arrayContaining([
              expect.objectContaining({ nom: 'base', vraie: false }),
            ]),
          },
        });
        expect(appelsMerge(montage.appels())).toEqual([]);
      },
      30_000,
    );

    test('D77.6-az GitHub confirme (behind_by 0, merge_base_commit = main relu) : base vraie', async () => {
      const { montage, conditions: parNom } = await unTic({}, (montage) => {
        montage.publier('success');
      });
      const route = `repos/${REPO}/compare/${montage.base}...${montage.premier.tete}`;
      const compares = appelsApi(montage.appels(), '/compare/');
      expect(compares.length).toBeGreaterThan(0);
      for (const args of compares)
        expect(args.some((arg) => arg.split('?')[0] === route)).toBe(true);
      expect(parNom.base).toMatchObject({
        vraie: true,
        valeur: { sha: montage.base, incluse: true },
      });
    }, 30_000);

    test('D77.6-az mode gh : aucun appel compare', async () => {
      const montage = await preparerMontage();
      await bouclePrete(montage);
      const service = creerService(montage, { ci: 'gh' }, midi('2026-12-22'));
      await service.tic();
      expect(conditions(montage).base).toMatchObject({ vraie: true });
      expect(appelsApi(montage.appels(), '/compare/')).toEqual([]);
    }, 30_000);
  },
);

describe.skipIf(!sshKeygenDisponible)(
  'la preuve garde le commit de verdict et la clé (D77.6-bb)',
  () => {
    test('D77.6-bb ci lu : commit de verdict et empreinte de la clé, persistés avec l’étape de merge', async () => {
      tenirHorsPerimetre();
      const horloge = midi('2026-12-22');
      const montage = await preparerMontage();
      const { commit } = montage.publier('success');
      await bouclePrete(montage);
      const service = creerService(montage, montage.modeVps(), horloge);
      await service.tic();
      const attendu = {
        source: 'vps',
        lecture: 'lu',
        commit,
        empreinteCle: montage.vps.empreinte,
      };
      expect(conditions(montage).ci).toMatchObject({ vraie: true, valeur: attendu });

      horloge.heure += 2 * 60_000;
      await service.tic();
      expect(appelsMerge(montage.appels())).toHaveLength(1);
      const etat = lireDerniere(montage.db, montage.premier.id)!.etat;
      expect(etat).toMatchObject({ phase: 'mergee' });
      const etape = etat.etapes.findLast(({ type, conditionsMerge }) => {
        return type === 'merge' && conditionsMerge !== undefined;
      })!;
      expect(etape.conditionsMerge!.find(({ nom }) => nom === 'ci')).toMatchObject({
        vraie: true,
        valeur: attendu,
      });
    }, 60_000);
  },
);

describe.skipIf(!sshKeygenDisponible)('la clé épinglée au démarrage (D77.6-bd)', () => {
  test('D77.6-bd fichier de signataires changé pour une autre clé : ci illisible, merge refusé', async () => {
    const {
      montage,
      service,
      conditions: parNom,
    } = await unTic({}, (montage) => {
      // Rotation sans redémarrage : le mode figé garde l'empreinte de la clé du VPS.
      ecrireSignataires(montage.signataires, montage.autre);
      montage.publier('success', undefined, { cle: montage.autre });
    });
    expect(parNom.ci).toMatchObject({
      vraie: false,
      raison: 'illisible',
      valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_CLE_CHANGEE },
    });
    expect(service.lire(montage.premier.id)).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'merge_refuse' },
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test('D77.6-bd main.ts : modeCi porte l’empreinte de la clé lue au chargement', async () => {
    const montage = await preparerMontage();
    const avant = depsConstruites.length;
    const { d } = await startTestDaemon(undefined, {
      config: {
        github: {
          bin: '',
          signataires: montage.signataires,
          empreinteCle: montage.vps.empreinte,
          depots: { [REPO]: { ci: 'vps', id: ID } },
        },
      } as never,
    });
    await d.stop();
    const deps = depsConstruites.slice(avant);
    expect(deps).toHaveLength(1);
    const modeCi = deps[0]!.modeCi as (depot: string | null) => unknown;
    expect(modeCi(REPO)).toEqual({
      ci: 'vps',
      id: ID,
      signataires: montage.signataires,
      empreinteCle: montage.vps.empreinte,
    });
  }, 30_000);
});

/*
 * 77.6.3a, re-dev 1 de la relecture du lab (tri-lab-254.md, D77.6-bg, bh), au niveau du service.
 *
 * Choix du testeur :
 * - D77.6-bg : le sous-arbre `.aid` de main est réécrit dans le clone (objet libre, zlib valide,
 *   même chemin) pour désigner une ancienne déclaration valide, présente dans le clone, sur
 *   laquelle un verdict vert a été signé. `empreinteMain` vaut `null` dans la valeur de `ci`, la
 *   condition est illisible et le merge refusé ;
 * - D77.6-bh : reprise d'un état persisté dont le mode vps figé n'a pas `empreinteCle` (forme
 *   d'avant cette PR), ou l'a vide : `ci` illisible (raison à texte fixe, au choix du dev),
 *   merge refusé. Le premier passage, avec l'empreinte, est le témoin : ci vraie, en attente.
 */

const ANCIENNE_DECLARATION = DECLARATION.replace('"delaiMinutes":15', '"delaiMinutes":20');

describe.skipIf(!sshKeygenDisponible)(
  'déclaration de main lue par une chaîne vérifiée (D77.6-bg)',
  () => {
    test('D77.6-bg sous-arbre .aid de main réécrit vers l’ancienne déclaration d’un vert signé : ci illisible, merge refusé', async () => {
      tenirHorsPerimetre();
      const horloge = midi('2026-12-22');
      const montage = await preparerMontage();
      expect(ANCIENNE_DECLARATION).not.toBe(DECLARATION);
      const ancienne = substituerDeclaration(montage.clone, montage.base, ANCIENNE_DECLARATION);
      expect(ancienne).not.toBe(montage.empreinte);
      // Un vert bien signé, jugé sur l'ancienne déclaration.
      publierVerdictSigne(
        montage.origin,
        {
          ...verdictValide({
            depot: ID,
            tete: montage.premier.tete,
            main: montage.base,
            empreinte: ancienne,
            conclusion: 'success',
          }),
          juge_le: '2026-12-18T10:05:00.000Z',
        },
        montage.vps,
      );
      await bouclePrete(montage);
      const service = creerService(montage, montage.modeVps(), horloge);
      await service.tic();

      expect(conditions(montage).ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'lu', empreinteMain: null },
      });
      expect(service.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        escalade: {
          raison: 'merge_refuse',
          conditions: expect.arrayContaining([
            expect.objectContaining({ nom: 'ci', vraie: false }),
          ]),
        },
      });
      horloge.heure += 2 * 60_000;
      await service.tic();
      expect(appelsMerge(montage.appels())).toEqual([]);
    }, 60_000);
  },
);

describe.skipIf(!sshKeygenDisponible)('empreinte de clé obligatoire en mode vps (D77.6-bh)', () => {
  test.each([
    ['sans empreinteCle', undefined],
    ['avec empreinteCle vide', ''],
  ] as const)(
    'D77.6-bh reprise d’un état persisté dont le mode vps est %s : ci illisible, merge refusé',
    async (_cas, empreinteCle) => {
      tenirHorsPerimetre();
      const horloge = midi('2026-12-22');
      const montage = await preparerMontage();
      montage.publier('success');
      await bouclePrete(montage);
      const premier = creerService(montage, montage.modeVps(), horloge);
      await premier.tic();
      // Témoin : avec l'empreinte figée, ci vraie et la boucle attend avant de merger.
      expect(conditions(montage).ci).toMatchObject({ vraie: true, valeur: { lecture: 'lu' } });
      expect(lireDerniere(montage.db, montage.premier.id)!.etat).toMatchObject({
        phase: 'merge_en_cours',
      });
      await premier.fermer();

      // L'état persisté, tel qu'avant cette PR : le mode figé sans empreinte (ou vide).
      const boucle = lireDerniere(montage.db, montage.premier.id)!;
      const etape = boucle.etat.etapes.at(-1)!;
      const mode = { ...(etape.modeCi as Extract<ModeCiGarde, { ci: 'vps' }>) };
      // Témoin : le mode figé au premier passage portait l'empreinte de la clé du VPS.
      expect(mode.empreinteCle).toBe(montage.vps.empreinte);
      delete mode.empreinteCle;
      if (empreinteCle !== undefined) mode.empreinteCle = empreinteCle;
      etape.modeCi = mode as never;
      enregistrer(montage.db, boucle);
      expect(lireDerniere(montage.db, montage.premier.id)!.etat.etapes.at(-1)!.modeCi).toEqual(
        mode,
      );

      horloge.heure += 2 * 60_000;
      const second = creerService(montage, montage.modeVps(), horloge);
      await second.tic();

      expect(conditions(montage).ci).toMatchObject({
        vraie: false,
        raison: 'illisible',
        valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: expect.any(String) },
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
      expect(second.lire(montage.premier.id)).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'merge_refuse' },
      });
    },
    60_000,
  );
});
