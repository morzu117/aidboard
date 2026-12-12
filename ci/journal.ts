import { maskSecrets } from '../src/daemon/secrets.js';

export const LIMITE_JOURNAL = 65_535;
const MARQUE_COUPE = '[Début du journal tronqué]\n';

export function finJournal(texte: string): string {
  const masque = maskSecrets(texte);
  if (Buffer.byteLength(masque, 'utf8') <= LIMITE_JOURNAL) return masque;
  const octets = Buffer.from(masque, 'utf8');
  let debut = octets.length - LIMITE_JOURNAL + Buffer.byteLength(MARQUE_COUPE, 'utf8');
  // Les octets de continuation UTF-8 commencent par les bits 10.
  while ((octets[debut]! & 0xc0) === 0x80) debut += 1;
  return MARQUE_COUPE + octets.toString('utf8', debut);
}
