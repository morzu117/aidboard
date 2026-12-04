CREATE TABLE boucle_preparation (
  sujet_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  tentatives INTEGER NOT NULL DEFAULT 0 CHECK (tentatives >= 0),
  brouillon TEXT,
  tete_base TEXT CHECK (length(tete_base) = 40),
  temps_agent_ms INTEGER NOT NULL DEFAULT 0 CHECK (temps_agent_ms >= 0),
  mesures TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mesures)),
  raison_arret TEXT,
  designe_le TEXT NOT NULL,
  modifie_le TEXT NOT NULL
);

CREATE UNIQUE INDEX boucle_preparation_unique ON boucle_preparation ((1));

CREATE TRIGGER boucle_preparation_sujet_inactif
AFTER UPDATE OF state ON topics
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  DELETE FROM boucle_preparation WHERE sujet_id = NEW.id;
END;

CREATE TRIGGER boucle_preparation_boucle_lancee
AFTER INSERT ON boucles
WHEN NEW.phase = 'plan'
BEGIN
  DELETE FROM boucle_preparation WHERE sujet_id = NEW.sujet_id;
END;
