import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { findMigrationsDir, migrate, openDb } from '../../src/daemon/db.js';
import { seedTopic } from '../helpers/daemon.js';

it('fait évoluer une base 040 avec ses boucles et ses étapes', () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-merge-migration-'));
  try {
    const origine = findMigrationsDir();
    const migrations040 = join(dossier, 'migrations');
    mkdirSync(migrations040);
    for (const fichier of readdirSync(origine)) {
      if (/^\d{3}_.+\.sql$/.test(fichier) && Number(fichier.slice(0, 3)) <= 40) {
        copyFileSync(join(origine, fichier), join(migrations040, fichier));
      }
    }
    const fichier = join(dossier, 'etat.db');
    const db040 = openDb(fichier, migrations040);
    const tete = 'a'.repeat(40);
    const lireBoucles = (db: typeof db040) => db.prepare('SELECT * FROM boucles ORDER BY id').all();
    const lireEtapes = (db: typeof db040) =>
      db.prepare('SELECT * FROM boucle_etapes ORDER BY boucle_id, position').all();
    const bouclesAvant = [];
    const etapesAvant = [];
    try {
      expect(db040.pragma('user_version', { simple: true })).toBe(40);
      seedTopic(db040);
      const insererBoucle = db040.prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)');
      insererBoucle.run('boucle-ancienne', 'tp_1', 'arretee', tete, '{"plan":"ancien"}');
      insererBoucle.run('boucle-active', 'tp_1', 'revue', tete, '{"plan":"courant"}');
      const insererEtape = db040.prepare('INSERT INTO boucle_etapes VALUES (?, ?, ?, ?, ?)');
      insererEtape.run('boucle-ancienne', 0, 'plan', 1, '{"issue":"pass"}');
      insererEtape.run(
        'boucle-active',
        0,
        'gate',
        1,
        JSON.stringify({ issue: 'pass', teteArrivee: tete }),
      );
      insererEtape.run('boucle-active', 1, 'revue', 1, '{"issue":null}');
      bouclesAvant.push(...lireBoucles(db040));
      etapesAvant.push(...lireEtapes(db040));
    } finally {
      db040.close();
    }

    const db = openDb(fichier, migrations040);
    try {
      migrate(db);
      expect(lireBoucles(db)).toEqual(bouclesAvant);
      expect(lireEtapes(db)).toEqual(etapesAvant);
      expect(db.pragma('foreign_key_check')).toEqual([]);

      const changerPhase = db.prepare("UPDATE boucles SET phase = ? WHERE id = 'boucle-active'");
      expect(() => changerPhase.run('merge_en_cours')).not.toThrow();
      const ajouterMerge = db.prepare(
        "INSERT INTO boucle_etapes VALUES ('boucle-active', 2, ?, 1, ?)",
      );
      expect(() => ajouterMerge.run('merge', '{"sousEtat":"attente","issue":null}')).not.toThrow();
      expect(() => changerPhase.run('mergee')).not.toThrow();
      expect(() => changerPhase.run('inconnue')).toThrow(/CHECK constraint failed/);
      expect(() => ajouterMerge.run('inconnu', '{}')).toThrow(/CHECK constraint failed/);

      // Une boucle mergée libère le sujet pour un nouveau lancement.
      expect(() =>
        db
          .prepare('INSERT INTO boucles VALUES (?, ?, ?, ?, ?)')
          .run('boucle-suivante', 'tp_1', 'plan', tete, '{}'),
      ).not.toThrow();
    } finally {
      db.close();
    }
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
