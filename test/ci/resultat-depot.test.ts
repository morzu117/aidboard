import { expect, it } from 'vitest';
import { LIMITE_JOURNAL } from '../../ci/journal.js';
import { validerResultatDepot } from '../../ci/resultat-depot.js';

const resultat = {
  schema: 'aid-ci-resultat-depot/1',
  depot: 'mon-depot',
  tete: 'a'.repeat(40),
  main: 'b'.repeat(40),
  empreinte: 'c'.repeat(40),
  job: 'gate-24',
  conclusion: 'success',
  raison: 'sortie 0',
  debut: '2026-01-01T00:00:00.000Z',
  fin: '2026-01-01T00:01:00.000Z',
  invocation: 'd'.repeat(32),
  journal: 'fin du job',
};

it.each(['success', 'failure', 'cancelled', 'action_required'])(
  'accepte la conclusion %s',
  (conclusion) => {
    const donnees = {
      ...resultat,
      conclusion,
      invocation: conclusion === 'success' ? resultat.invocation : null,
    };
    expect(validerResultatDepot(donnees)).toEqual(donnees);
  },
  1000,
);

it('accepte une durée nulle et un job au format le plus long autorisé', () => {
  const donnees = { ...resultat, fin: resultat.debut, depot: 'd'.repeat(32), job: 'j'.repeat(32) };
  expect(validerResultatDepot(donnees)).toEqual(donnees);
}, 1000);

it('accepte un journal à la limite', () => {
  const donnees = { ...resultat, journal: 'x'.repeat(LIMITE_JOURNAL) };
  expect(validerResultatDepot(donnees)).toEqual(donnees);
}, 1000);

it('rend une copie, pas le même objet', () => {
  const valide = validerResultatDepot(resultat);
  expect(valide).toEqual(resultat);
  expect(valide).not.toBe(resultat);
}, 1000);

it.each([
  ['schema', 'aid-ci-resultat/1'],
  ['depot', 'Mon-Depot'],
  ['depot', 'd'.repeat(33)],
  ['depot', '-mon-depot'],
  ['depot', 'mon-depot-'],
  ['job', 'Gate-24'],
  ['job', 'j'.repeat(33)],
  ['tete', 'a'.repeat(39)],
  ['tete', 'A'.repeat(40)],
  ['main', 'b'.repeat(39)],
  ['main', 'B'.repeat(40)],
  ['empreinte', 'c'.repeat(39)],
  ['empreinte', 'C'.repeat(40)],
  ['conclusion', 'neutral'],
  ['conclusion', 'skipped'],
  ['raison', false],
  ['debut', '1 janvier 2026'],
  ['debut', '2026-01-01T00:02:00.000Z'],
  ['fin', 'date illisible'],
  ['invocation', ''],
  ['invocation', 'd'.repeat(31)],
  ['invocation', 'D'.repeat(32)],
  ['journal', 'x'.repeat(65_536)],
  ['journal', []],
  ['inconnu', true],
] as const)(
  'rejette la variante invalide du champ %s',
  (champ, valeur) => {
    expect(validerResultatDepot({ ...resultat, [champ]: valeur })).toBeNull();
  },
  1000,
);

it('rejette invocation=null avec la conclusion success', () => {
  expect(validerResultatDepot({ ...resultat, invocation: null })).toBeNull();
}, 1000);

it.each(Object.keys(resultat))(
  'rejette le résultat sans le champ %s',
  (champ) => {
    const incomplet = Object.fromEntries(Object.entries(resultat).filter(([cle]) => cle !== champ));
    expect(validerResultatDepot(incomplet)).toBeNull();
  },
  1000,
);

it.each([null, [], 42, '{}'])(
  'rejette une entrée qui ne représente pas le résultat %j',
  (entree) => {
    expect(validerResultatDepot(entree)).toBeNull();
  },
  1000,
);
