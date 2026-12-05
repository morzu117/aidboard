import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { migrate } from '../src/daemon/db.js';

const migrations = readdirSync('migrations')
  .filter((nom) => /^\d{3}_/.test(nom))
  .sort();

test('027 : montée depuis 026, réglages préservés et migration idempotente', () => {
  const db = new Database(':memory:');
  try {
    for (const f of migrations.filter((f) => f < '027'))
      db.exec(readFileSync(join('migrations', f), 'utf8'));
    db.pragma('user_version = 26');
    const avant = db.prepare('SELECT * FROM confirmations_reglage').all();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(
      Number(migrations.at(-1)!.slice(0, 3)),
    );
    expect(db.prepare('SELECT * FROM confirmations_reglage').all()).toEqual(avant);
    db.prepare('INSERT INTO swairm_etats (projet, sujet, etat, vu_a) VALUES (?, ?, ?, ?)').run(
      'exemple/depot',
      '41',
      'planned',
      '2026-01-01',
    );
    migrate(db);
    expect(db.prepare('SELECT projet, sujet, etat FROM swairm_etats').all()).toEqual([
      { projet: 'exemple/depot', sujet: '41', etat: 'planned' },
    ]);
  } finally {
    db.close();
  }
});

test('73.3 : la migration conserve les données Swairm historiques et la ligne des cartes en vol', () => {
  const db = new Database(':memory:');
  try {
    for (const fichier of migrations.filter((nom) => Number(nom.slice(0, 3)) <= 42)) {
      db.exec(readFileSync(join('migrations', fichier), 'utf8'));
    }
    db.pragma('user_version = 42');
    db.exec(`
      INSERT INTO swairm_etats (projet, sujet, etat, vu_a)
      VALUES ('exemple/depot', '41', 'merged', '2026-01-01');
      INSERT INTO swairm_propositions (mesh, projet, sujet, etat, titre, carte, cree_a)
      VALUES ('principal', 'exemple/depot', '41', 'merged', 'Sujet', 17, '2026-01-01');
      INSERT INTO cartes_en_vol (mesh, ligne_swairm, projet, etat, depuis)
      VALUES ('principal', 'Swairm: exemple/depot#41', 17, 'en-vol', '2026-01-01');
    `);
    const tables = ['swairm_etats', 'swairm_propositions', 'cartes_en_vol'] as const;
    const lire = () => tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const avant = lire();

    migrate(db);

    expect(lire()).toEqual(avant);
  } finally {
    db.close();
  }
});
