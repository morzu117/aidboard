import { maskSecrets } from '../src/daemon/secrets.js';

export const LIMITE_JOURNAL = 65_535;
const MARQUE_COUPE = '[Début du journal tronqué]\n';

export function finJournal(texte: string): string {
  const masque = maskSecrets(texte);
  if (masque.length <= LIMITE_JOURNAL) return masque;
  let debut = masque.length - LIMITE_JOURNAL + MARQUE_COUPE.length;
  const code = masque.charCodeAt(debut);
  if (code >= 0xdc00 && code <= 0xdfff) debut += 1;
  return MARQUE_COUPE + masque.slice(debut);
}
