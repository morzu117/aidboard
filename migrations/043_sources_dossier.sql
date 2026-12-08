CREATE TABLE structural_commits (
  worktree TEXT NOT NULL,
  moteur TEXT NOT NULL,
  sha TEXT,
  PRIMARY KEY (worktree, moteur)
);

CREATE TABLE memory_reindex (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  termine_le TEXT NOT NULL
);
