import { expect, test } from 'vitest';
import { construirePreuve } from '../../src/daemon/boucle/mergeur.js';

test('aid-preuve/1 conserve le report et les acteurs effectifs du dev et de la revue', () => {
  const sha = 'a'.repeat(40);
  const trace = {
    dev: { fournisseur: 'codex', modele: 'codex-modele-servi' },
    revue: { fournisseur: 'claude', modele: 'claude-modele-servi' },
    changements: [
      { etape: 'dev', raison: 'quota', fournisseur: 'codex' },
      { etape: 'revue', raison: 'revue_independante', fournisseur: 'claude' },
    ],
  };
  // Le discriminant quota n'existe pas encore sur la base.
  const preuve = Reflect.apply(construirePreuve, undefined, [
    'exemple/depot',
    sha,
    sha,
    sha,
    [],
    sha,
    1,
    ['73.5'],
    0,
    0,
    trace,
  ]);
  expect(JSON.parse(JSON.stringify(preuve)).aid).toMatchObject({ version: 1, ...trace });
});
