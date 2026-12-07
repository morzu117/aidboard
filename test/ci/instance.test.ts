import { describe, expect, it } from 'vitest';
import { lireInstance, nomInstance, nomUnite, UNITE_RE } from '../../ci/instance.js';

const sha = 'a'.repeat(40);
const cles = ['contrat-cli', 'isolation', 'gate-22', 'gate-24', 'labo', 'e2e'] as const;
const instance = `${sha}-gate-22`;

describe('noms d’instance et d’unité (DM123)', () => {
  it.each(cles)(
    'construit et relit le nom %s',
    (cle) => {
      const texte = nomInstance(sha, cle);
      expect(texte).toBe(`${sha}-${cle}`);
      expect(lireInstance(texte)).toEqual({ sha, cle });
      expect(nomUnite(texte)).toBe(`aid-ci-job@${texte}.service`);
      expect(UNITE_RE.test(nomUnite(texte))).toBe(true);
    },
    1000,
  );

  it.each([
    `${sha.slice(1)}-gate-22`,
    `${sha.toUpperCase()}-gate-22`,
    `${sha}-inconnu`,
    `${instance} `,
    `${instance}\n`,
    `${instance}..`,
    `${instance}/`,
    `@${instance}`,
    `${instance}.service`,
    `aid-ci-job@${instance}`,
  ])(
    'refuse l’instance %j',
    (texte) => {
      expect(lireInstance(texte)).toBeNull();
    },
    1000,
  );

  it('utilise l’expression exacte de DM123 pour le nom complet', () => {
    expect(UNITE_RE.source).toBe(/^aid-ci-job@[0-9a-f]{40}-[a-z0-9-]+\.service$/.source);
  }, 1000);

  it.each([
    `autre@${instance}.service`,
    `aid-ci-job@${instance}.timer`,
    `aid-ci-job@@${instance}.service`,
    `aid-ci-job@${instance} .service`,
    `aid-ci-job@${instance}.service\n`,
    `aid-ci-job@${instance}/.service`,
    `aid-ci-job@${instance}...service`,
    `aid-ci-job@${sha.slice(1)}-gate-22.service`,
    `aid-ci-job@${sha.toUpperCase()}-gate-22.service`,
  ])(
    'refuse l’unité %j',
    (texte) => {
      expect(UNITE_RE.test(texte)).toBe(false);
    },
    1000,
  );
});
