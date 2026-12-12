import { expect, it } from 'vitest';
import { finJournal, LIMITE_JOURNAL } from '../../ci/journal.js';
import { validerResultat } from '../../ci/resultat.js';

const resultat = {
  schema: 'aid-ci-resultat/1',
  sha: 'a'.repeat(40),
  cle: 'gate-24',
  nomCheck: 'gate (node 24)',
  conclusion: 'success',
  raison: 'sortie 0',
  debut: '2026-01-01T00:00:00.000Z',
  fin: '2026-01-01T00:01:00.000Z',
  invocation: 'b'.repeat(32),
  journal: 'fin du job',
};

it.each(['success', 'failure', 'cancelled', 'action_required'])(
  'accepte la conclusion %s',
  (conclusion) => {
    const donnees = { ...resultat, conclusion };
    expect(validerResultat(donnees)).toEqual(donnees);
  },
  1000,
);

it('accepte une durée nulle et un journal à la limite', () => {
  const donnees = { ...resultat, fin: resultat.debut, journal: 'é'.repeat(65_535) };
  expect(validerResultat(donnees)).toEqual(donnees);
}, 1000);

it('accepte un ancien journal multioctet et le ramène au plafond de publication', () => {
  const donnees = { ...resultat, journal: '✓'.repeat(65_535) };
  expect(Buffer.byteLength(donnees.journal, 'utf8')).toBeGreaterThan(LIMITE_JOURNAL);
  const valide = validerResultat(donnees);
  expect(valide).toEqual(donnees);
  expect(Buffer.byteLength(finJournal(valide!.journal), 'utf8')).toBeLessThanOrEqual(
    LIMITE_JOURNAL,
  );
});

it.each([
  ['schema', 'aid-ci-resultat/2'],
  ['sha', 'a'.repeat(39)],
  ['sha', 'A'.repeat(40)],
  ['cle', 'inconnu'],
  ['nomCheck', 'gate (node 22)'],
  ['conclusion', 'neutral'],
  ['conclusion', 'skipped'],
  ['raison', false],
  ['debut', '1 janvier 2026'],
  ['debut', '2026-01-01T00:02:00.000Z'],
  ['fin', 'date illisible'],
  ['invocation', ''],
  ['invocation', null],
  ['journal', 'x'.repeat(65_536)],
  ['journal', []],
  ['inconnu', true],
] as const)(
  'rejette la variante invalide du champ %s',
  (champ, valeur) => {
    expect(validerResultat({ ...resultat, [champ]: valeur })).toBeNull();
  },
  1000,
);

it.each(Object.keys(resultat))(
  'rejette le résultat success sans le champ %s',
  (champ) => {
    const incomplet = Object.fromEntries(Object.entries(resultat).filter(([cle]) => cle !== champ));
    expect(validerResultat(incomplet)).toBeNull();
  },
  1000,
);

it.each([null, [], 42, '{}'])(
  'rejette une entrée qui ne représente pas le résultat %j',
  (entree) => {
    expect(validerResultat(entree)).toBeNull();
  },
  1000,
);
