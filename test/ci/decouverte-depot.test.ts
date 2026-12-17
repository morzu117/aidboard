import { describe, expect, it } from 'vitest';
import { tetesDepot } from '../../ci/decouverte.js';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const c = 'c'.repeat(40);
const d = 'd'.repeat(40);

describe('têtes à juger d’un dépôt inscrit (D77.4-j)', () => {
  it('rend main=null et branches=[] pour une sortie vide', () => {
    expect(tetesDepot('', 'aid/')).toEqual({ main: null, branches: [] });
  }, 1000);

  it('retient le SHA de main et les branches du préfixe, triées par nom', () => {
    const sortie = [
      `${a}\trefs/heads/main`,
      `${b}\trefs/heads/aid/beta`,
      `${c}\trefs/heads/aid/alpha`,
    ].join('\n');

    expect(tetesDepot(sortie, 'aid/')).toEqual({
      main: a,
      branches: [
        { branche: 'aid/alpha', sha: c },
        { branche: 'aid/beta', sha: b },
      ],
    });
  }, 1000);

  it('rend main=null quand refs/heads/main est absent', () => {
    const sortie = `${b}\trefs/heads/aid/beta`;
    expect(tetesDepot(sortie, 'aid/')).toEqual({
      main: null,
      branches: [{ branche: 'aid/beta', sha: b }],
    });
  }, 1000);

  it('ignore les branches hors du préfixe', () => {
    const sortie = [`${a}\trefs/heads/main`, `${b}\trefs/heads/sujet/b`].join('\n');
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: a, branches: [] });
  }, 1000);

  it('ignore un nom de branche égal au seul préfixe', () => {
    const sortie = `${b}\trefs/heads/aid/`;
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: null, branches: [] });
  }, 1000);

  it('n’inclut jamais main dans les branches, même si le préfixe la couvrirait', () => {
    const sortie = [`${a}\trefs/heads/main`, `${b}\trefs/heads/main2`].join('\n');
    expect(tetesDepot(sortie, 'm')).toEqual({ main: a, branches: [{ branche: 'main2', sha: b }] });
  }, 1000);

  it('ignore les refs hors de refs/heads/ (tags, pull)', () => {
    const sortie = [
      `${a}\trefs/heads/main`,
      `${b}\trefs/tags/aid/version`,
      `${c}\trefs/pull/3/head`,
    ].join('\n');
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: a, branches: [] });
  }, 1000);

  it('ignore un SHA invalide (mauvaise longueur ou majuscules)', () => {
    const sortie = [
      `${a.slice(1)}\trefs/heads/main`,
      `${b.toUpperCase()}\trefs/heads/aid/beta`,
    ].join('\n');
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: null, branches: [] });
  }, 1000);

  it('ignore les lignes malformées (champ en trop, vide, mal séparée)', () => {
    const sortie = [
      `${a}\trefs/heads/main\tsurplus`,
      `${b}\trefs/heads/aid/beta\tsurplus`,
      `${c} refs/heads/aid/gamma`,
      '',
      'ligne mal formée',
    ].join('\n');
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: null, branches: [] });
  }, 1000);

  it('rejette un nom de branche qui échoue la validation de nom (comme brancheValide)', () => {
    const sortie = [
      `${a}\trefs/heads/main`,
      `${b}\trefs/heads/aid/sujet.`,
      `${c}\trefs/heads/aid/.sujet`,
      `${d}\trefs/heads/aid/su jet`,
    ].join('\n');
    expect(tetesDepot(sortie, 'aid/')).toEqual({ main: a, branches: [] });
  }, 1000);

  it('avec un préfixe vide, rend toutes les branches valides sauf main (DM158)', () => {
    const sortie = [
      `${a}\trefs/heads/main`,
      `${b}\trefs/heads/feat/x`,
      `${c}\trefs/heads/fix/y`,
      `${d}\trefs/tags/v1`,
    ].join('\n');
    expect(tetesDepot(sortie, '')).toEqual({
      main: a,
      branches: [
        { branche: 'feat/x', sha: b },
        { branche: 'fix/y', sha: c },
      ],
    });
  }, 1000);
});
