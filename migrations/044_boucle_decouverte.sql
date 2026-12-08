-- Reconstruire les deux tables dans la transaction de migration, clés étrangères actives.
ALTER TABLE boucle_etapes RENAME TO boucle_etapes_043;
ALTER TABLE boucles RENAME TO boucles_043;
DROP INDEX boucles_sujet_actif;

CREATE TABLE boucles (
  id TEXT PRIMARY KEY NOT NULL,
  sujet_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN (
    'decouverte', 'attente_decouverte', 'plan', 'attente_go', 'acceptation', 'dev', 'gate', 'revue',
    'triage', 'livraison_prete', 'escalade', 'arretee', 'merge_en_cours', 'mergee'
  )),
  tete TEXT NOT NULL CHECK (length(tete) = 40),
  donnees TEXT NOT NULL CHECK (json_valid(donnees)),
  CHECK (length(json_extract(donnees, '$.gate.tete')) = 40),
  CHECK (length(json_extract(donnees, '$.revue.tete')) = 40)
);

CREATE UNIQUE INDEX boucles_sujet_actif
  ON boucles (sujet_id)
  WHERE phase NOT IN ('arretee', 'livraison_prete', 'mergee');

CREATE TABLE boucle_etapes (
  boucle_id TEXT NOT NULL REFERENCES boucles(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('decouverte', 'plan', 'acceptation', 'dev', 'gate', 'revue', 'triage', 'merge')),
  tentative INTEGER NOT NULL CHECK (tentative >= 1),
  donnees TEXT NOT NULL CHECK (json_valid(donnees)),
  CHECK (length(json_extract(donnees, '$.teteDepart')) = 40),
  CHECK (length(json_extract(donnees, '$.teteArrivee')) = 40),
  CHECK (json_extract(donnees, '$.issue') IN (
    'pass', 'fail', 'cannot_evaluate', 'skipped', 'delai_depasse'
  )),
  PRIMARY KEY (boucle_id, type, tentative),
  UNIQUE (boucle_id, position)
);

INSERT INTO boucles (rowid, id, sujet_id, phase, tete, donnees)
  SELECT rowid, id, sujet_id, phase, tete, donnees FROM boucles_043;
INSERT INTO boucle_etapes (boucle_id, position, type, tentative, donnees)
  SELECT boucle_id, position, type, tentative, donnees FROM boucle_etapes_043;

DROP TABLE boucle_etapes_043;
DROP TABLE boucles_043;

-- Réinstaller le déclencheur 042 après la copie des boucles historiques.
CREATE TRIGGER boucle_preparation_boucle_lancee
AFTER INSERT ON boucles
WHEN NEW.phase IN ('decouverte', 'plan')
BEGIN
  DELETE FROM boucle_preparation WHERE sujet_id = NEW.sujet_id;
END;
