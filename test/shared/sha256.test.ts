import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { sha256Hex } from '../../src/shared/sha256.js';

function empreinteNode(texte: string): string {
  return createHash('sha256').update(texte, 'utf8').digest('hex');
}

test.each([
  ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  [
    'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  ],
])('vecteur SHA-256 FIPS 180-2 « %s »', (texte, attendu) => {
  expect(sha256Hex(texte)).toBe(empreinteNode(texte));
  expect(sha256Hex(texte)).toBe(attendu);
});

test.each(Array.from({ length: 131 }, (_, taille) => taille))(
  'empreinte sur %i octets UTF-8',
  (taille) => {
    const texte = 'é'.repeat(Math.floor(taille / 2)) + 'a'.repeat(taille % 2);
    expect(sha256Hex(texte)).toBe(empreinteNode(texte));
  },
);

test('200 chaînes UTF-8 pseudo-aléatoires à graine fixe, jusqu’à 16 000 octets', () => {
  let graine = 0x12345678;
  function suivant(): number {
    graine ^= graine << 13;
    graine ^= graine >>> 17;
    graine ^= graine << 5;
    return graine >>> 0;
  }

  const alphabet = ['a', 'Z', '7', 'é', 'à', '🙂', '📚', '漢', '字'];
  const tailles = [1, 1, 1, 2, 2, 4, 4, 3, 3];
  const encodeur = new TextEncoder();
  for (let i = 0; i < 200; i++) {
    const taille = i === 199 ? 16_000 : 1 + (suivant() % 16_000);
    let reste = taille;
    let texte = '';
    while (reste > 0) {
      const index = suivant() % alphabet.length;
      const octets = tailles[index]!;
      if (octets > reste) continue;
      texte += alphabet[index]!;
      reste -= octets;
    }
    expect(encodeur.encode(texte)).toHaveLength(taille);
    expect(sha256Hex(texte), `chaîne ${i} (${taille} octets)`).toBe(empreinteNode(texte));
  }
});
