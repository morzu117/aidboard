import { expect, it } from 'vitest';
import { verdictUnite } from '../../ci/verdict.js';

const invocation = 'a'.repeat(32);
const proprietes = {
  Result: 'success',
  ExecMainCode: '1',
  ExecMainStatus: '0',
  InvocationID: invocation,
};
const panne = { ...proprietes, Result: 'exit-code', ExecMainStatus: '86' };

it('rend success pour une sortie 0 prouvée de l’invocation attendue', () => {
  expect(verdictUnite(proprietes, invocation)).toMatchObject({ conclusion: 'success' });
}, 1000);

it('associe action_required au code réservé et à la bonne invocation', () => {
  expect(verdictUnite(panne, invocation)).toMatchObject({
    conclusion: 'action_required',
    raison: expect.stringMatching(/\S/),
  });
}, 1000);

it.each([
  ['une autre invocation', { ...panne, InvocationID: 'b'.repeat(32) }, invocation],
  ['une invocation vide', { ...panne, InvocationID: '' }, ''],
  ['un délai', { ...panne, Result: 'timeout' }, invocation],
  ['un signal', { ...panne, ExecMainCode: '2' }, invocation],
  ['une unité ramassée', { ...panne, ExecMainCode: '0' }, invocation],
] as const)(
  'ferme la panne hôte en failure avec %s',
  (_cas, donnees, attendue) => {
    expect(verdictUnite(donnees, attendue).conclusion).toBe('failure');
  },
  1000,
);

it('distingue les catégories d’échec dans la raison', () => {
  const categories = [
    { ...proprietes, Result: 'exit-code', ExecMainStatus: '7' },
    { ...proprietes, Result: 'signal', ExecMainCode: '2', ExecMainStatus: '9' },
    { ...proprietes, Result: 'timeout' },
    { ...proprietes, ExecMainStatus: '0illisible' },
    { ...proprietes, InvocationID: 'b'.repeat(32) },
    { ...proprietes, ExecMainCode: '0' },
  ];
  const raisons = categories.map((donnees) => {
    const verdict = verdictUnite(donnees, invocation);
    expect(verdict).toMatchObject({ conclusion: 'failure', raison: expect.stringMatching(/\S/) });
    return verdict.raison;
  });
  expect(new Set(raisons).size).toBe(categories.length);
}, 1000);

it.each([
  ['code illisible', { ...proprietes, ExecMainCode: '1illisible' }, invocation],
  ['statut vide', { ...proprietes, ExecMainStatus: '' }, invocation],
  ['sortie non nulle avec Result=success', { ...proprietes, ExecMainStatus: '7' }, invocation],
  ['Result incohérent avec une sortie 0', { ...proprietes, Result: 'exit-code' }, invocation],
  ['signal avec core', { ...proprietes, ExecMainCode: '3' }, invocation],
  ['signal avec Result=success', { ...proprietes, ExecMainCode: '2' }, invocation],
  ['invocation vide des deux côtés', { ...proprietes, InvocationID: '' }, ''],
  ['invocation attendue vide', proprietes, ''],
] as const)(
  'rend failure si les propriétés indiquent %s',
  (_cas, donnees, attendue) => {
    expect(verdictUnite(donnees, attendue)).toMatchObject({
      conclusion: 'failure',
      raison: expect.stringMatching(/\S/),
    });
  },
  1000,
);

it.each(Object.keys(proprietes))(
  'rend failure sans la propriété %s',
  (champ) => {
    const donnees = Object.fromEntries(Object.entries(proprietes).filter(([cle]) => cle !== champ));
    expect(verdictUnite(donnees, invocation)).toMatchObject({
      conclusion: 'failure',
      raison: expect.stringMatching(/\S/),
    });
  },
  1000,
);
