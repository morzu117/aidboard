import { createHash } from 'node:crypto';

// D77.6-q : `<principal> namespaces="git" ssh-ed25519 <clé>`, sans autre option ni commentaire.
const ENTREE = /^\S+ namespaces="git" ssh-ed25519 ([A-Za-z0-9+/]+={0,2})$/;

/**
 * 77.6.3a (D77.6-q) : l'empreinte `SHA256:…` de l'unique clé ed25519 d'un fichier
 * `allowedSigners`, telle que `ssh-keygen -l` la rend, ou `null` si le fichier n'a pas
 * exactement une entrée utile conforme. Les lignes vides et les commentaires (`#`) sont ignorés.
 */
export function empreinteSignataires(texte: string): string | null {
  const lignes = texte
    .split(/\r?\n/)
    .map((ligne) => ligne.trim())
    .filter((ligne) => ligne !== '' && !ligne.startsWith('#'));
  if (lignes.length !== 1) return null;
  const cle = ENTREE.exec(lignes[0]!)?.[1];
  if (!cle) return null;
  const blob = Buffer.from(cle, 'base64');
  // Le blob d'une clé ed25519 : la chaîne `ssh-ed25519`, puis 32 octets de clé publique.
  if (
    blob.toString('base64') !== cle ||
    blob.length !== 51 ||
    blob.readUInt32BE(0) !== 11 ||
    blob.subarray(4, 15).toString('latin1') !== 'ssh-ed25519' ||
    blob.readUInt32BE(15) !== 32
  )
    return null;
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}
