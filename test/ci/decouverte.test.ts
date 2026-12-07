import { expect, it } from 'vitest';
import { tetesAJuger } from '../../ci/decouverte.js';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const c = 'c'.repeat(40);

it('retient uniquement les têtes présentes sur une branche du dépôt, par numéro de PR', () => {
  const sortie = [
    `${a}\trefs/pull/12/head`,
    `${b}\trefs/pull/2/head`,
    `${c}\trefs/pull/3/head`,
    `${a}\trefs/pull/4/merge`,
    `${c}\trefs/tags/version`,
    `${a}\trefs/heads/sujet/a`,
    `${b}\trefs/heads/sujet/b`,
    `${c} refs/heads/fork`,
    `${a}\trefs/pull/5/head\tchamp-en-trop`,
    `${a}\trefs/pull/invalide/head`,
    `${a}\trefs/pull/6/head/suite`,
    `${b.slice(1)}\trefs/pull/7/head`,
    'ligne mal formée',
    '',
  ].join('\n');

  expect(tetesAJuger(sortie)).toEqual([
    { pr: 2, sha: b },
    { pr: 12, sha: a },
  ]);
}, 1000);

it('ne découvre rien dans une sortie vide', () => {
  expect(tetesAJuger('')).toEqual([]);
}, 1000);
