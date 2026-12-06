export const libellesRefusAcceptation = {
  test_supprime: 'Test supprimé',
  test_inoperant: 'Test inopérant',
  test_echec_attendu: 'Test marqué comme échec attendu',
  test_sans_raison: 'Test sauté sans raison écrite',
  test_sans_assertion: 'Test sans assertion',
  assertion_tautologique: 'Assertion tautologique',
  tests_modifies: 'Fichier d’acceptation modifié',
  lien_hors_worktree: 'Lien symbolique hors du worktree',
} as const;

export type RaisonRefusAcceptation = keyof typeof libellesRefusAcceptation;

export interface RefusAcceptation {
  raison: RaisonRefusAcceptation;
  fichier: string;
}
