import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  CLASSE_ACTION,
  type ParametresActions,
  resumeAction,
  validerParamsAction,
} from '../src/shared/confirmations.js';

const params = { topicId: 'sujet-1', commande: 'lancer', reponse: null } as const;
const base = 'Boucle du sujet sujet-1 : lancer';

test.each([
  ['longue', 'Note\n' + '📚'.repeat(3995)],
  ['courte', 'Préparer\r\nune note.'],
])('le résumé lie la demande %s à son empreinte', (taille, demande) => {
  const empreinte = createHash('sha256').update(demande).digest('hex').slice(0, 8);
  const resume = resumeAction('boucle', { ...params, demande });

  expect([...resume].length).toBeLessThanOrEqual(160);
  expect(resume).not.toMatch(/[\r\n\u2028\u2029]/u);
  expect(resume.startsWith(`${base} — demande ${empreinte} « `)).toBe(true);
  if (taille === 'longue') expect(resume).toMatch(/« Note .*… »$/u);
  else expect(resume).toBe(`${base} — demande ${empreinte} « Préparer une note. »`);
});

test('le résumé du lancement sans demande est conservé', () => {
  expect(resumeAction('boucle', params)).toBe(base);
});

test('la validation de découverte est une action toujours confirmée et nommée dans le résumé PDA', () => {
  const validation = { topicId: params.topicId, commande: 'valider_decouverte', reponse: null };

  expect(CLASSE_ACTION.boucle).toBe('toujours');
  expect.soft(validerParamsAction('boucle', validation)).toBe(true);
  expect(resumeAction('boucle', validation as ParametresActions['boucle'])).toContain(
    'valider_decouverte',
  );
});
