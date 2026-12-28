import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { lire, lireDerniere } from '../../src/daemon/boucle/depot.js';
import { executerMergeDaemon, preparerMergeDaemon } from '../../src/daemon/boucle/mergeur.js';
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
import { sh } from '../helpers/git.js';
import {
  appelsMerge,
  boucleAuMerge,
  bouclePrete,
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
