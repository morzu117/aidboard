export const REFUS_CARACTERE_INVISIBLE = {
  erreur: 'demande_refusee',
  classe: 'caractère invisible',
} as const;

export function contientCaractereInvisible(texte: string): boolean {
  return /\p{Cf}/u.test(texte);
}
