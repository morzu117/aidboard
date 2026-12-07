export const nomsConditions = [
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
] as const;

export const tete = 'a'.repeat(40);
export const base = 'b'.repeat(40);
export const shaMerge = 'c'.repeat(40);

export const conditions = nomsConditions.map((nom) => ({ nom, vraie: true, valeur: true }));
export const preuve = {
  repo: 'exemple/depot',
  head: tete,
  base,
  patch_id: 'd'.repeat(40),
  rows: nomsConditions,
  outcomes: nomsConditions.map(() => true),
  closers: { merge: 'daemon' },
  relationship: 'not-author',
  aid: {
    go: { commit: base, heure: '2026-12-02T10:00:00Z' },
    acceptation: ['71.5'],
    gate: { codeSortie: 0 },
    interventionsHumaines: 1,
  },
};

export const etapeMerge = {
  type: 'merge',
  tentative: 1,
  agentId: null,
  debut: 1000,
  fin: 2000,
  echeance: null,
  teteDepart: tete,
  teteArrivee: tete,
  issue: 'pass',
  preuve,
};

export const routeBoucle = '/api/topics/tp_1/boucle';
export const vueMergee = {
  phase: 'mergee',
  livraison: 'preuves',
  etapeCourante: null,
  historique: [etapeMerge],
  plan: null,
  escalade: null,
  conditions,
  shaMerge,
  mesures: { tempsParEtapeMs: {}, interventionsHumaines: 1, redevs: 0 },
};
