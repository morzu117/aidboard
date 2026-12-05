import { expect, test } from 'vitest';
import { construirePreuve } from '../../src/daemon/boucle/mergeur.js';

test('aid-preuve/1 sérialise les acteurs effectifs et les changements dans leur ordre', () => {
  const sha = 'a'.repeat(40);
  const trace = {
    dev: { fournisseur: 'codex', modele: 'codex-modele-servi' },
    revue: { fournisseur: 'claude', modele: 'claude-modele-servi' },
    changements: [
      { etape: 'dev', raison: 'echelle', rang: 2, fournisseur: 'codex', modele: null },
      { etape: 'revue', raison: 'revue_independante', fournisseur: 'claude', modele: null },
    ],
  };
  // Le dernier paramètre est ajouté par le 73.4.
  const preuve = Reflect.apply(construirePreuve, undefined, [
    'exemple/depot',
    sha,
    sha,
    sha,
    [],
    sha,
    1,
    ['73.4'],
    0,
    1,
    trace,
  ]);
  expect(JSON.parse(JSON.stringify(preuve))).toMatchObject({ aid: { version: 1, ...trace } });
});
