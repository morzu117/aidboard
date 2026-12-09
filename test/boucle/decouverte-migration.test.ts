import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { findMigrationsDir, migrate, openDb } from '../../src/daemon/db.js';
import { seedTopic } from '../helpers/daemon.js';

test('la migration conserve les boucles et les étapes de la base 043 et accepte découverte dans les deux tables', () => {
  const racine = mkdtempSync(join(tmpdir(), 'aid-decouverte-migration-'));
  try {
    const origine = findMigrationsDir();
    const migrations043 = join(racine, 'migrations');
    mkdirSync(migrations043);
    for (const fichier of readdirSync(origine)) {
      if (/^\d{3}_.+\.sql$/.test(fichier) && Number(fichier.slice(0, 3)) <= 43) {
        copyFileSync(join(origine, fichier), join(migrations043, fichier));
      }
    }
    const fichier = join(racine, 'etat.db');
    const db = openDb(fichier, migrations043);
    const tete = 'a'.repeat(40);
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(43);
      seedTopic(db);
      const insererBoucle = db.prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)');
      insererBoucle.run('ancienne', 'tp_1', 'arretee', tete, '{"plan":"Ancien"}');
      insererBoucle.run('courante', 'tp_1', 'plan', tete, '{"demande":"Un carnet."}');
      const insererEtape = db.prepare('INSERT INTO boucle_etapes VALUES (?, ?, ?, ?, ?)');
      insererEtape.run('ancienne', 0, 'plan', 1, '{"issue":"pass"}');
      insererEtape.run('courante', 0, 'plan', 1, '{"issue":null}');
      const lireBoucles = () => db.prepare('SELECT * FROM boucles ORDER BY id').all();
      const lireEtapes = () =>
        db.prepare('SELECT * FROM boucle_etapes ORDER BY boucle_id, position').all();
      const boucles = lireBoucles();
      const etapes = lireEtapes();

      migrate(db);
      expect(lireBoucles()).toEqual(boucles);
      expect(lireEtapes()).toEqual(etapes);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect.soft(db.pragma('user_version', { simple: true })).toBeGreaterThan(43);

      expect
        .soft(() =>
          db.prepare("UPDATE boucles SET phase = 'decouverte' WHERE id = 'courante'").run(),
        )
        .not.toThrow();
      expect
        .soft(() =>
          db
            .prepare('INSERT INTO boucle_etapes VALUES (?, ?, ?, ?, ?)')
            .run('courante', 1, 'decouverte', 1, '{"issue":null}'),
        )
        .not.toThrow();
      expect(() => insererBoucle.run('concurrente', 'tp_1', 'plan', tete, '{}')).toThrow(
        /UNIQUE constraint failed/,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(racine, { recursive: true, force: true });
  }
});

test('la migration 044 accepte et conserve une boucle en attente_decouverte', () => {
  const racine = mkdtempSync(join(tmpdir(), 'aid-attente-decouverte-migration-'));
  try {
    const origine = findMigrationsDir();
    for (const fichier of readdirSync(origine)) {
      if (/^\d{3}_.+\.sql$/.test(fichier) && Number(fichier.slice(0, 3)) <= 44) {
        copyFileSync(join(origine, fichier), join(racine, fichier));
      }
    }
    const db = openDb(join(racine, 'etat.db'), racine);
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(44);
      seedTopic(db);
      db.prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)').run(
        'boucle-fictive',
        'tp_1',
        'attente_decouverte',
        'a'.repeat(40),
        '{}',
      );
      expect(db.prepare('SELECT phase FROM boucles').get()).toEqual({
        phase: 'attente_decouverte',
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(racine, { recursive: true, force: true });
  }
});
