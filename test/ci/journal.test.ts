import { expect, it } from 'vitest';
import { finJournal } from '../../ci/journal.js';
import { MASK, maskSecrets } from '../../src/daemon/secrets.js';

const limite = 65_535;
const dernierMessage = '\nfin du job';
const marqueCoupe = '[Début du journal tronqué]\n';

it('garde la fin exacte d’un journal multioctet dans la limite en octets', () => {
  const texte = '✓'.repeat(100_000) + dernierMessage;
  const journal = finJournal(texte);
  const budget = limite - Buffer.byteLength(marqueCoupe) - Buffer.byteLength(dernierMessage);
  const suffixe = '✓'.repeat(Math.floor(budget / 3)) + dernierMessage;
  expect(Buffer.byteLength(journal)).toBeLessThanOrEqual(limite);
  expect(journal).toBe(marqueCoupe + suffixe);
});

it('garde intact un journal ASCII juste sous la limite', () => {
  const texte = 'x'.repeat(limite - 1);
  expect(finJournal(texte)).toBe(texte);
});

it('écarte l’émoji entier quand la coupe tombe au milieu de son encodage', () => {
  const suite = 'x'.repeat(limite - Buffer.byteLength(marqueCoupe) - 3);
  const journal = finJournal('x'.repeat(100) + '😀' + suite);
  expect(journal).toBe(marqueCoupe + suite);
  expect(Buffer.from(journal, 'utf8').toString('utf8')).toBe(journal);
});

it('garde un texte court sans marque de coupe, en masquant ses secrets', () => {
  expect(finJournal(dernierMessage)).toBe(dernierMessage);
  const texte = 'https://compte:mot-fictif@example.com';
  expect(finJournal(texte)).toBe(maskSecrets(texte));
}, 1000);

it('garde la fin d’un long journal avec une marque incluse dans la limite', () => {
  const texte = 'début à retirer\n' + 'x'.repeat(limite) + dernierMessage;
  const journal = finJournal(texte);
  expect(journal.length).toBeLessThanOrEqual(limite);
  expect(journal).toMatch(/x{64000,}\nfin du job$/);
  const marque = journal.replace(/x+\nfin du job$/, '');
  expect(marque.trim()).not.toBe('');
  expect(texte).not.toContain(marque);
}, 1000);

it('masque le jeton entier avant une coupe qui tomberait au milieu de sa charge utile', () => {
  const prefixe = ['gh', 'p', '_'].join('');
  const gauche = 'M'.repeat(1024);
  const droite = 'Q'.repeat(1024);
  const jeton = prefixe + gauche + droite;
  const suffixe =
    '\n' + 'x'.repeat(limite - droite.length - 1 - dernierMessage.length) + dernierMessage;
  const texte = 'x'.repeat(limite) + '\n' + jeton + suffixe;
  expect(texte.slice(-limite)).toBe(droite + suffixe);
  expect(maskSecrets(texte)).toContain(prefixe + MASK);

  const journal = finJournal(texte);
  expect(journal.length).toBeLessThanOrEqual(limite);
  expect(journal).not.toContain(jeton);
  expect(journal).not.toMatch(/M{2,}|Q{2,}/);
  expect(journal).toBe(finJournal(maskSecrets(texte)));
  expect(journal.endsWith(dernierMessage)).toBe(true);
}, 1000);

it('masque une clé entière dont le BEGIN précède la coupe', () => {
  const debut = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const fin = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const corps = 'corps-de-cle-factice';
  const suffixe = '\n' + 'x'.repeat(limite - 1024) + dernierMessage;
  const texte =
    'x'.repeat(limite) +
    '\n' +
    debut +
    '\n' +
    'x'.repeat(2048) +
    '\n' +
    corps +
    '\n' +
    fin +
    suffixe;
  expect(texte.slice(-limite)).not.toContain(debut);
  expect(texte.slice(-limite)).toContain(corps);
  expect(maskSecrets(texte)).toContain(MASK);

  const journal = finJournal(texte);
  expect(journal.length).toBeLessThanOrEqual(limite);
  expect(journal).not.toContain(corps);
  expect(journal).not.toContain(fin);
  expect(journal).toBe(finJournal(maskSecrets(texte)));
  expect(journal.endsWith(dernierMessage)).toBe(true);
}, 1000);
