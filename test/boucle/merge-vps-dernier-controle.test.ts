import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { enregistrer, lire, lireDerniere } from '../../src/daemon/boucle/depot.js';
import { executerMergeDaemon, preparerMergeDaemon } from '../../src/daemon/boucle/mergeur.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import type { Db } from '../../src/daemon/db.js';
import { creerActionsConfirmation } from '../../src/daemon/confirmations/actions.js';
import { creerPorte } from '../../src/daemon/confirmations/porte.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import { resolvePaths } from '../../src/daemon/paths.js';
import { StructuralService } from '../../src/daemon/structural/service.js';
import { sh } from '../helpers/git.js';
import {
  appelsMerge,
  boucleAuMerge,
  bouclePrete,
  ID,
  nettoyerMontages,
  preparerMontage,
  type ModeCiGarde,
  type Montage,
  type Sujet,
} from '../helpers/montage-garde-vps.js';
import { sshKeygenDisponible } from '../helpers/verdict-signe.js';

/*
 * Dernier passage commun 77.5.2 + 77.6.3a (tri-final-77-verdicts-signes.md), D77.6-ap : dans la
 * section verrouillée du merge vps, après toutes les lectures asynchrones et juste avant la
 * marque et `gh pr merge`, le maximum partagé `juge_le` du couple (dépôt, tête) est relu ; plus
 * récent que le verdict retenu, le merge est refusé : 409 `Verdict plus récent connu : merge
 * refusé.`, sans marque ni merge.
 *
 * Choix du testeur :
 * - la lecture de la déclaration de main de la boucle A est suspendue par une promesse que le
 *   test contrôle : `empreinteDeclarationMain` du module verdict-vps est enveloppée (`vi.mock`) ;
 *   armée, la PROCHAINE lecture signale son entrée, attend le feu vert du test, puis délègue à la
 *   vraie fonction. Désarmée, elle délègue directement. Aucun délai, aucun sleep ;
 * - la boucle B est la boucle d'un second sujet dont la branche porte la MÊME tête (même couple
 *   dépôt, tête), car un sujet n'a qu'une boucle active : A reste en `merge_en_cours` pendant
 *   toute l'exécution. B passe par le vrai service (un tic depuis `livraison_prete`) : ses
 *   conditions lisent le rouge signé plus récent et le persistent dans le maximum partagé. Une
 *   demande de confirmation PDA ouverte, non échue, empêche ce tic de toucher à la boucle A ;
 * - « sans marque » : `mergeLance` n'est pas posé dans les données de la boucle A.
 */

const DERNIER_CONTROLE = 'Verdict plus récent connu : merge refusé.';

const suspension = vi.hoisted(() => ({
  prochaine: null as null | { entree: () => void; relache: Promise<void> },
}));

vi.mock('../../src/daemon/boucle/verdict-vps.js', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../src/daemon/boucle/verdict-vps.js')>();
  return {
    ...module,
    empreinteDeclarationMain: async (depot: string, shaMain: string) => {
      const armee = suspension.prochaine;
      if (armee) {
        suspension.prochaine = null;
        armee.entree();
        await armee.relache;
      }
      return module.empreinteDeclarationMain(depot, shaMain);
    },
  };
});

/** Arme la suspension de la prochaine lecture de la déclaration de main. */
function suspendreProchaineLecture() {
  let signaler!: () => void;
  let relacher!: () => void;
  const entree = new Promise<void>((resoudre) => (signaler = resoudre));
  const relache = new Promise<void>((resoudre) => (relacher = resoudre));
  suspension.prochaine = { entree: signaler, relache };
  return { entree, relacher };
}

const fermetures: Array<() => Promise<void>> = [];
afterEach(async () => {
  suspension.prochaine = null;
  try {
    for (const fermer of fermetures.splice(0).reverse()) await fermer();
  } finally {
    await nettoyerMontages();
  }
});

function creerService(montage: Montage, modeCi: ModeCiGarde, horloge: { heure: number }) {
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

/** Un second sujet dont la branche porte la même tête que le premier (même couple dépôt, tête). */
function sujetMemeTete(montage: Montage): Sujet {
  const id = 'tp_meme_tete';
  const branche = 'feat/meme-tete';
  const numero = 8;
  const worktree = join(montage.dossier, 'sujet-meme-tete');
  const tete = montage.premier.tete;
  sh(montage.clone, 'worktree', 'add', '-qb', branche, worktree, tete);
  sh(worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${branche}`);
  montage.db
    .prepare(
      "INSERT INTO topics VALUES (?,'ws_1','meme-tete','T','feat',?,'main',?,'active',NULL,'disabled','t0','t0',NULL,NULL,NULL)",
    )
    .run(id, branche, worktree);
  montage.db.prepare('UPDATE topics SET pr_number = ? WHERE id = ?').run(numero, id);
  montage.configurer({
    prs: { [montage.premier.numero]: montage.premier.branche, [numero]: branche },
  });
  return { id, numero, branche, worktree, tete };
}

describe.skipIf(!sshKeygenDisponible)(
  'dernier contrôle du maximum partagé juste avant gh pr merge (D77.6-ap)',
  () => {
    test('A suspendue dans la lecture de la déclaration de main ; B lit aux conditions un rouge plus récent pour la même tête et le persiste ; A relâchée : 409 au texte fixe, ni marque ni merge', async () => {
      const horloge = { heure: Date.parse('2026-12-22T12:00:00.000Z') };
      const montage = await preparerMontage();
      montage.publier('success', '2026-12-18T10:20:00.000Z');

      // Boucle A : au merge, une demande PDA ouverte et non échue la protège du tic de B.
      const boucleA = boucleAuMerge(montage, montage.modeVps(), montage.premier, 'boucle-a');
      montage.db
        .prepare(
          `INSERT INTO pda_demandes (id, action, sujet, h_demande, numero, echeance, etat, cree_a, params)
           VALUES ('dem-a', 'merge', 'merge', 'h', '1236', ?, 'ouverte', 'date', ?)`,
        )
        .run(horloge.heure + 3_600_000, JSON.stringify({ daemon: { boucleId: boucleA } }));
      const params = await preparerMergeDaemon(montage.db, montage.premier.id, {
        type: 'daemon',
        boucleId: boucleA,
        tete: montage.premier.tete,
      });

      // A part, et s'arrête dans la lecture de la déclaration de main.
      const lecture = suspendreProchaineLecture();
      const issueA = executerMergeDaemon(montage.db, params).then(
        () => null,
        (erreur: unknown) => erreur,
      );
      await lecture.entree;

      // Pendant ce temps : le VPS rejuge la même tête en rouge, et la boucle B le lit aux
      // conditions, puis le persiste.
      montage.publier('failure', '2026-12-18T10:30:00.000Z');
      const sujetB = sujetMemeTete(montage);
      await bouclePrete(montage, sujetB, 'boucle-b');
      const service = creerService(montage, montage.modeVps(), horloge);
      await service.tic();
      const etapeB = lireDerniere(montage.db, sujetB.id)!.etat.etapes.at(-1)!;
      expect(etapeB.conditionsMerge?.find(({ nom }) => nom === 'ci')).toMatchObject({
        vraie: false,
        valeur: { lecture: 'lu', verdict: { conclusion: 'failure' } },
      });
      // Témoin : A n'a pas été touchée par le tic de B, et attend toujours.
      expect(lire(montage.db, boucleA)!.etat.phase).toBe('merge_en_cours');
      expect(appelsMerge(montage.appels())).toEqual([]);

      // A est relâchée : son vert de 10:20 est plus ancien que le maximum partagé (10:30).
      lecture.relacher();
      expect(await issueA).toMatchObject({ status: 409, message: DERNIER_CONTROLE });
      expect(appelsMerge(montage.appels())).toEqual([]);
      expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
      expect(lire(montage.db, boucleA)!.etat).not.toHaveProperty('mergeLance');
    }, 60_000);
  },
);

/*
 * Mini-passage final 77.6.3a (tri-final-b.md), D77.6-av : dans le daemon, une carte en mémoire
 * `<id du dépôt>/<tête>` → `juge_le` le plus récent authentifié, partagée par toutes les boucles
 * du processus. `memoriser` la met d'abord à jour (sans jamais reculer), puis tente la
 * persistance SQLite ; en échec, la lecture en cours reste `illisible`, la carte garde la valeur
 * et la persistance est réessayée à la prochaine mémorisation ou au prochain contrôle du couple.
 * `controlerRejeu` et le dernier contrôle de D77.6-ap prennent le maximum de la base ET de la
 * carte ; une lecture SQLite en erreur dans le dernier contrôle refuse le merge (409 au texte
 * fixe de D77.6-ap).
 *
 * Choix du testeur :
 * - la panne d'écriture est injectée dans SQLite même, sur la connexion de la base du daemon :
 *   deux déclencheurs TEMP (BEFORE INSERT et BEFORE UPDATE sur `verdicts_vps_lus`) appellent une
 *   fonction SQL du test qui ne répond « panne » qu'UNE fois ; le déclencheur fait alors échouer
 *   l'instruction (RAISE ABORT). Une seule écriture échoue donc : la première écriture du
 *   maximum persisté après l'armement, qui est la mémorisation du rouge par B (A est suspendue,
 *   rien d'autre n'écrit ce maximum entre-temps). SQLite est ensuite rétabli (déclencheurs
 *   supprimés). Témoin : la panne a bien servi. Contrat imposé : la persistance du maximum
 *   reste la table `verdicts_vps_lus` (cle, juge_le) de la base du daemon ;
 * - le « maximum persisté » est lu directement dans cette table, et non par `maximumVerdictLu`,
 *   qui pourrait légitimement y ajouter la carte ;
 * - « finit par valoir le rouge » : après le 409 de A, la ref de verdict est remise sur le vert
 *   de A (rejeu par quelqu'un qui peut écrire `refs/aid-ci/*`), puis B, remise en livraison, le
 *   relit aux conditions. C'est un contrôle suivant du couple qui ne relit PAS le rouge : il ne
 *   peut le connaître que par la carte. Attendus : ci illisible avec RAISON_REJEU, aucun merge,
 *   et le maximum persisté vaut le rouge. Le moment exact de la persistance (dernier contrôle de
 *   A, mémorisation ou contrôle de B) reste libre ;
 * - la lecture de B pendant la panne reste `illisible` (vraie fausse), sans texte imposé ;
 * - la panne de LECTURE du dernier contrôle est injectée dans la base passée à
 *   `executerMergeDaemon` (une enveloppe de la connexion) : armée pendant la suspension de A,
 *   donc après toutes ses lectures du verdict, elle fait échouer une seule fois la première
 *   lecture (`get`, `all` ou `iterate`) d'une requête SELECT sur `verdicts_vps_lus` par une
 *   SqliteError SQLITE_IOERR. Attendu : 409 au texte fixe de D77.6-ap, ni marque ni merge ;
 * - la carte vit le temps du processus, donc du fichier de test : les `juge_le` de ces cas
 *   (19 et 20 décembre) sont postérieurs à tous ceux des autres cas du fichier, pour qu'une
 *   valeur laissée par un autre cas sur une même tête ne puisse jamais changer leur issue.
 */

const RAISON_REJEU = 'Verdict plus ancien que le dernier lu.';

/** Le maximum persisté de `cle`, lu dans la table du daemon (sans la carte en mémoire). */
function maximumPersiste(db: Db, cle: string): string | null {
  const ligne = db.prepare('SELECT juge_le FROM verdicts_vps_lus WHERE cle = ?').get(cle) as
    { juge_le: string } | undefined;
  return ligne?.juge_le ?? null;
}

/**
 * Arme une panne d'écriture unique du maximum persisté : la prochaine écriture (INSERT ou
 * UPDATE) de `verdicts_vps_lus` échoue, les suivantes passent. `retablir` supprime les
 * déclencheurs.
 */
function panneEcritureUnique(db: Db) {
  const etat = { restantes: 1, declenchees: 0 };
  db.function('aid_test_panne_ecriture', () => {
    if (etat.restantes === 0) return 0;
    etat.restantes--;
    etat.declenchees++;
    return 1;
  });
  for (const evenement of ['INSERT', 'UPDATE'])
    db.exec(
      `CREATE TEMP TRIGGER aid_test_panne_${evenement.toLowerCase()} BEFORE ${evenement} ON main.verdicts_vps_lus
       WHEN aid_test_panne_ecriture() BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    );
  return {
    etat,
    retablir() {
      db.exec('DROP TRIGGER IF EXISTS temp.aid_test_panne_insert');
      db.exec('DROP TRIGGER IF EXISTS temp.aid_test_panne_update');
    },
  };
}

/**
 * La base du daemon, enveloppée : une fois armée, la première lecture d'une requête SELECT sur
 * `verdicts_vps_lus` lève une SqliteError, une seule fois. Tout le reste est délégué.
 */
function avecPanneLecture(db: Db) {
  const panne = { armee: false, declenchees: 0 };
  const lectures = new Set<PropertyKey>(['get', 'all', 'iterate']);
  const envelopper = (instruction: Database.Statement): Database.Statement => {
    const enveloppe: Database.Statement = new Proxy(instruction, {
      get(cible, propriete) {
        const valeur = Reflect.get(cible, propriete, cible) as unknown;
        if (typeof valeur !== 'function') return valeur;
        return (...args: unknown[]) => {
          if (panne.armee && lectures.has(propriete)) {
            panne.armee = false;
            panne.declenchees++;
            throw new Database.SqliteError('disk I/O error', 'SQLITE_IOERR');
          }
          const resultat = (valeur as (...a: unknown[]) => unknown).apply(cible, args);
          return resultat === cible ? enveloppe : resultat;
        };
      },
    });
    return enveloppe;
  };
  const base = new Proxy(db, {
    get(cible, propriete) {
      if (propriete === 'prepare')
        return (sql: string) => {
          const instruction = cible.prepare(sql);
          return /^\s*SELECT\b/i.test(sql) && /\bverdicts_vps_lus\b/.test(sql)
            ? envelopper(instruction)
            : instruction;
        };
      const valeur = Reflect.get(cible, propriete, cible) as unknown;
      return typeof valeur === 'function' ? (valeur as () => unknown).bind(cible) : valeur;
    },
  });
  return { base, panne };
}

/** La boucle B, refusée, remise en livraison : son prochain tic repart des conditions. */
function remettreEnLivraison(montage: Montage, sujet: Sujet) {
  const boucle = lireDerniere(montage.db, sujet.id)!;
  boucle.etat.phase = 'livraison_prete';
  delete boucle.etat.escalade;
  delete boucle.etat.constats;
  enregistrer(montage.db, boucle);
}

/** La boucle A au merge, protégée du tic des autres par une demande PDA ouverte et non échue. */
async function boucleAProtegee(montage: Montage, horloge: { heure: number }, db: Db = montage.db) {
  const boucleA = boucleAuMerge(montage, montage.modeVps(), montage.premier, 'boucle-a');
  montage.db
    .prepare(
      `INSERT INTO pda_demandes (id, action, sujet, h_demande, numero, echeance, etat, cree_a, params)
       VALUES ('dem-a', 'merge', 'merge', 'h', '1236', ?, 'ouverte', 'date', ?)`,
    )
    .run(horloge.heure + 3_600_000, JSON.stringify({ daemon: { boucleId: boucleA } }));
  const params = await preparerMergeDaemon(db, montage.premier.id, {
    type: 'daemon',
    boucleId: boucleA,
    tete: montage.premier.tete,
  });
  return { boucleA, params };
}

describe.skipIf(!sshKeygenDisponible)(
  'maximum de sécurité en mémoire si la persistance échoue (D77.6-av)',
  () => {
    test('A suspendue ; B authentifie un rouge plus récent mais l’écriture SQLite de sa mémorisation échoue une fois, puis SQLite est rétabli ; A relâchée : 409 au texte fixe, aucun merge ; le maximum persisté finit par valoir le rouge', async () => {
      const horloge = { heure: Date.parse('2026-12-22T12:00:00.000Z') };
      const montage = await preparerMontage();
      const cle = `${ID}/${montage.premier.tete}`;
      const VERT = '2026-12-19T10:20:00.000Z';
      const ROUGE = '2026-12-19T10:30:00.000Z';
      const vert = montage.publier('success', VERT).commit;
      const { boucleA, params } = await boucleAProtegee(montage, horloge);

      // A part, et s'arrête dans la lecture de la déclaration de main.
      const lecture = suspendreProchaineLecture();
      const issueA = executerMergeDaemon(montage.db, params).then(
        () => null,
        (erreur: unknown) => erreur,
      );
      await lecture.entree;
      // Témoin : le vert de A est le maximum persisté.
      expect(maximumPersiste(montage.db, cle)).toBe(VERT);

      // Le VPS rejuge la même tête en rouge ; B l'authentifie aux conditions, mais l'écriture
      // SQLite de sa mémorisation échoue (une fois).
      montage.publier('failure', ROUGE);
      const sujetB = sujetMemeTete(montage);
      await bouclePrete(montage, sujetB, 'boucle-b');
      const service = creerService(montage, montage.modeVps(), horloge);
      const panne = panneEcritureUnique(montage.db);
      try {
        await service.tic();
      } finally {
        // SQLite est rétabli.
        panne.retablir();
      }
      // Témoin : l'injection a bien fait échouer une écriture, une seule.
      expect(panne.etat.declenchees).toBe(1);
      const etapeB = lireDerniere(montage.db, sujetB.id)!.etat.etapes.at(-1)!;
      expect(etapeB.conditionsMerge?.find(({ nom }) => nom === 'ci')).toMatchObject({
        vraie: false,
        valeur: { source: 'vps', lecture: 'illisible', verdict: null },
      });
      expect(lire(montage.db, boucleA)!.etat.phase).toBe('merge_en_cours');
      expect(appelsMerge(montage.appels())).toEqual([]);

      // A est relâchée : la carte en mémoire connaît le rouge de 10:30, plus récent que son vert.
      lecture.relacher();
      expect(await issueA).toMatchObject({ status: 409, message: DERNIER_CONTROLE });
      expect(appelsMerge(montage.appels())).toEqual([]);
      expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
      expect(lire(montage.db, boucleA)!.etat).not.toHaveProperty('mergeLance');

      // Contrôle suivant du couple, sans relire le rouge : la ref est remise sur le vert de A,
      // et B, remise en livraison, le relit aux conditions.
      sh(montage.origin, 'update-ref', `refs/aid-ci/${montage.premier.tete}`, vert);
      remettreEnLivraison(montage, sujetB);
      horloge.heure += 5 * 60_000;
      await service.tic();
      const relue = lireDerniere(montage.db, sujetB.id)!.etat.etapes.at(-1)!;
      expect(relue.tentative).toBeGreaterThan(etapeB.tentative);
      expect(relue.conditionsMerge?.find(({ nom }) => nom === 'ci')).toMatchObject({
        vraie: false,
        valeur: { source: 'vps', lecture: 'illisible', verdict: null, raison: RAISON_REJEU },
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
      // La persistance a été réessayée : le maximum persisté vaut le rouge.
      expect(maximumPersiste(montage.db, cle)).toBe(ROUGE);
    }, 60_000);

    test('lecture SQLite du maximum en erreur dans le dernier contrôle : 409 au texte fixe, ni marque ni merge', async () => {
      const horloge = { heure: Date.parse('2026-12-22T12:00:00.000Z') };
      const montage = await preparerMontage();
      montage.publier('success', '2026-12-20T10:20:00.000Z');
      const { base, panne } = avecPanneLecture(montage.db);
      const { boucleA, params } = await boucleAProtegee(montage, horloge, base);

      // A lit son verdict, puis s'arrête dans la lecture de la déclaration de main ; la panne
      // n'est armée qu'ensuite : seule la lecture du dernier contrôle peut la rencontrer.
      const lecture = suspendreProchaineLecture();
      const issueA = executerMergeDaemon(base, params).then(
        () => null,
        (erreur: unknown) => erreur,
      );
      await lecture.entree;
      expect(panne.declenchees).toBe(0);
      panne.armee = true;

      lecture.relacher();
      const erreur = await issueA;
      // Témoin : la lecture du maximum a bien échoué, une fois.
      expect(panne.declenchees).toBe(1);
      expect(erreur).toMatchObject({ status: 409, message: DERNIER_CONTROLE });
      expect(appelsMerge(montage.appels())).toEqual([]);
      expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
      expect(lire(montage.db, boucleA)!.etat).not.toHaveProperty('mergeLance');
    }, 60_000);
  },
);
