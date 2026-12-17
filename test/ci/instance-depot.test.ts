import { describe, expect, it } from 'vitest';
import {
  lireInstance,
  lireInstanceDepot,
  LONGUEUR_MAX_UNITE,
  nomInstanceDepot,
  nomUniteDepot,
  UNITE_DEPOT_RE,
} from '../../ci/instance.js';

const tete = 'a'.repeat(40);
const main = 'b'.repeat(40);

describe('noms d’instance et d’unité des dépôts inscrits (DM157, D77.4-c)', () => {
  it.each([
    { depot: 'mon-depot', job: 'gate-22' },
    { depot: 'd'.repeat(32), job: 'j'.repeat(32) },
  ])(
    'construit et relit le nom pour %j',
    ({ depot, job }) => {
      const texte = nomInstanceDepot({ depot, tete, main, job });
      expect(texte).toBe(`${depot}-${tete}-${main}-${job}`);
      expect(lireInstanceDepot(texte)).toEqual({ depot, tete, main, job });
      expect(nomUniteDepot(texte)).toBe(`aid-ci-job@${texte}.service`);
      expect(UNITE_DEPOT_RE.test(nomUniteDepot(texte))).toBe(true);
    },
    1000,
  );

  it('utilise l’expression exacte de DM157 pour le nom complet', () => {
    expect(UNITE_DEPOT_RE.source).toBe(
      /^aid-ci-job@[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{40}-[0-9a-f]{40}-[a-z0-9]+(-[a-z0-9]+)*\.service$/
        .source,
    );
  }, 1000);

  it('fixe la longueur maximale d’unité à 166', () => {
    expect(LONGUEUR_MAX_UNITE).toBe(166);
  }, 1000);

  it.each([
    ['sha tête trop court', `mon-depot-${tete.slice(1)}-${main}-gate-22`],
    ['sha tête trop long', `mon-depot-${tete}a-${main}-gate-22`],
    ['sha tête en majuscules', `mon-depot-${tete.toUpperCase()}-${main}-gate-22`],
    ['sha main trop court', `mon-depot-${tete}-${main.slice(1)}-gate-22`],
    ['sha main trop long', `mon-depot-${tete}-${main}a-gate-22`],
    ['sha main en majuscules', `mon-depot-${tete}-${main.toUpperCase()}-gate-22`],
    ['depot de 33 caractères', `${'d'.repeat(33)}-${tete}-${main}-gate-22`],
    ['job de 33 caractères', `mon-depot-${tete}-${main}-${'j'.repeat(33)}`],
    ['caractère interdit dans le depot', `mon_depot-${tete}-${main}-gate-22`],
    ['caractère interdit dans le job', `mon-depot-${tete}-${main}-gate_22`],
    ['espace', `mon-depot-${tete}-${main}-gate 22`],
    ['tiret initial du depot', `-mon-depot-${tete}-${main}-gate-22`],
    ['tiret final du job', `mon-depot-${tete}-${main}-gate-22-`],
  ])(
    'refuse l’instance invalide : %s',
    (_label, texte) => {
      expect(lireInstanceDepot(texte)).toBeNull();
    },
    1000,
  );

  it('refuse le suffixe .timer', () => {
    expect(UNITE_DEPOT_RE.test(`aid-ci-job@mon-depot-${tete}-${main}-gate-22.timer`)).toBe(false);
  }, 1000);

  it('ne relit pas une ancienne instance <sha>-<job>', () => {
    expect(lireInstanceDepot(`${tete}-gate-22`)).toBeNull();
  }, 1000);

  it('ne relit pas une nouvelle instance avec l’ancienne lireInstance', () => {
    const texte = nomInstanceDepot({ depot: 'mon-depot', tete, main, job: 'gate-22' });
    expect(lireInstance(texte)).toBeNull();
  }, 1000);

  it('lève si l’instance n’est pas relue à l’identique', () => {
    expect(() => nomInstanceDepot({ depot: 'MAJ', tete, main, job: 'gate-22' })).toThrow();
  }, 1000);

  it('lève pour nomUniteDepot sur une instance invalide', () => {
    expect(() => nomUniteDepot(`mon-depot-${tete}-${main}-gate 22`)).toThrow();
  }, 1000);
});
