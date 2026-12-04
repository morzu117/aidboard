import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { findMigrationsDir, migrate, openDb } from '../../src/daemon/db.js';
import { seedTopic } from '../helpers/daemon.js';

it('migre de 041 à 042, conserve les lignes et impose une seule désignation globale', () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-preparation-migration-'));
  try {
    const origine = findMigrationsDir();
    const migrations041 = join(dossier, 'migrations');
    mkdirSync(migrations041);
    for (const fichier of readdirSync(origine)) {
      if (/^\d{3}_.+\.sql$/.test(fichier) && Number(fichier.slice(0, 3)) <= 41) {
        copyFileSync(join(origine, fichier), join(migrations041, fichier));
      }
    }

    const db = openDb(join(dossier, 'etat.db'), migrations041);
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(41);
      seedTopic(db);
      db.prepare(
        `INSERT INTO workspaces (id, name, root, base_branch, worktrees_dir, created_at)
         VALUES ('ws_2', 'autre', ?, 'main', ?, 't0')`,
      ).run(join(dossier, 'autre'), join(dossier, 'worktrees'));
      db.exec(`
        INSERT INTO topics
          SELECT 'tp_2', 'ws_2', 'autre', 'Autre sujet', type, 'feat/autre', base,
                 worktree, state, phase, index_state, created_at, updated_at, pr_number,
                 pr_url, stash_ref
          FROM topics WHERE id = 'tp_1';
      `);
      const tete = 'a'.repeat(40);
      db.prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)').run(
        'boucle-exemple',
        'tp_1',
        'merge_en_cours',
        tete,
        '{"plan":"Plan conservé"}',
      );
      db.prepare('INSERT INTO boucle_etapes VALUES (?, ?, ?, ?, ?)').run(
        'boucle-exemple',
        0,
        'merge',
        1,
        '{"issue":null,"sousEtat":"attente"}',
      );
      const lireLignes = () => ({
        espaces: db.prepare('SELECT * FROM workspaces ORDER BY id').all(),
        sujets: db.prepare('SELECT * FROM topics ORDER BY id').all(),
        executions: db.prepare('SELECT * FROM runs ORDER BY id').all(),
        agents: db.prepare('SELECT * FROM agents ORDER BY id').all(),
        boucles: db.prepare('SELECT * FROM boucles ORDER BY id').all(),
        etapes: db.prepare('SELECT * FROM boucle_etapes ORDER BY boucle_id, position').all(),
      });
      const avant = lireLignes();

      migrate(db, origine);
      expect(db.pragma('user_version', { simple: true })).toBe(42);
      expect(lireLignes()).toEqual(avant);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.prepare('SELECT * FROM boucle_preparation').all()).toEqual([]);

      const ecrire = db.prepare(`
        INSERT INTO boucle_preparation
          (sujet_id, tentatives, brouillon, tete_base, temps_agent_ms, mesures,
           raison_arret, designe_le, modifie_le)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const mesures = JSON.stringify([{ dureeMs: 1200, tours: 2 }]);
      const donnees = [
        2,
        'Brouillon fictif',
        tete,
        1200,
        mesures,
        'quota_inconnu',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:01:00.000Z',
      ] as const;
      ecrire.run('tp_1', ...donnees);
      expect(db.prepare('SELECT * FROM boucle_preparation').get()).toMatchObject({
        sujet_id: 'tp_1',
        tentatives: 2,
        brouillon: donnees[1],
        tete_base: tete,
        temps_agent_ms: 1200,
        mesures,
        raison_arret: 'quota_inconnu',
        designe_le: donnees[6],
        modifie_le: donnees[7],
      });
      const autreDesignation = [
        'tp_2',
        1,
        'Autre brouillon',
        'b'.repeat(40),
        600,
        '[]',
        'isolation_inactive',
        '2026-01-01T00:02:00.000Z',
        '2026-01-01T00:03:00.000Z',
      ] as const;
      expect(() => ecrire.run(...autreDesignation)).toThrow(/UNIQUE constraint failed/);
      expect(db.pragma('index_list(boucle_preparation)')).toContainEqual(
        expect.objectContaining({ unique: 1, origin: 'c' }),
      );

      db.prepare('DELETE FROM boucle_preparation').run();
      expect(() => ecrire.run(...autreDesignation)).not.toThrow();
    } finally {
      db.close();
    }
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
