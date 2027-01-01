import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import {
  type AidConfig,
  ConfigError,
  DEFAULT_CONFIG,
  loadConfig,
  parseConfig,
} from '../src/daemon/config.js';
import { ensureHome, resolvePaths } from '../src/daemon/paths.js';
import { creerCle, ecrireSignataires } from './helpers/verdict-signe.js';

// Le type fixé par le brief 77.6.1 (D77.6-e).
type ModeDepot = { ci: 'gh' | 'vps'; id?: string };
const depotsDe = (config: AidConfig): Record<string, ModeDepot> => config.github.depots;

// 77.6.3a (D77.6-q) : un dépôt en vps exige un github.signataires valide.
const dossierCles = mkdtempSync(join(tmpdir(), 'aid-cfg-depots-cles-'));
afterAll(() => rmSync(dossierCles, { recursive: true, force: true }));
const signataires = ecrireSignataires(
  join(dossierCles, 'allowed_signers'),
  creerCle(dossierCles, 'vps'),
);
const GITHUB = `github:\n  signataires: ${JSON.stringify(signataires)}\n`;

describe('github.depots : le mode CI par dépôt (D77.6-e)', () => {
  test('par défaut, aucun dépôt : tout reste en gh', () => {
    expect(DEFAULT_CONFIG.github).toEqual({ bin: '', depots: {} });
    expect(parseConfig('github:\n  bin: /opt/gh\n').github).toEqual({
      bin: '/opt/gh',
      depots: {},
    });
  });

  test('accepte un dépôt en vps avec son id et un dépôt en gh', () => {
    const config = parseConfig(
      [
        'github:',
        `  signataires: ${JSON.stringify(signataires)}`,
        '  depots:',
        '    exemple/depot: { ci: vps, id: mon-depot }',
        '    Autre.Org/autre_depot: { ci: gh }',
        '',
      ].join('\n'),
    );
    expect(depotsDe(config)).toEqual({
      'exemple/depot': { ci: 'vps', id: 'mon-depot' },
      'Autre.Org/autre_depot': { ci: 'gh' },
    });
    expect(config.github.bin).toBe('');
  });

  test('accepte un id de 32 caractères', () => {
    const id = 'a'.repeat(32);
    expect(
      depotsDe(parseConfig(`${GITHUB}  depots:\n    exemple/depot: { ci: vps, id: ${id} }\n`)),
    ).toEqual({ 'exemple/depot': { ci: 'vps', id } });
  });

  test('se lit depuis ~/.aid/config.yaml', () => {
    const paths = resolvePaths(mkdtempSync(join(tmpdir(), 'aid-cfg-depots-')));
    ensureHome(paths);
    writeFileSync(
      paths.config,
      `${GITHUB}  depots:\n    exemple/depot: { ci: vps, id: mon-depot }\n`,
    );
    expect(depotsDe(loadConfig(paths))).toEqual({
      'exemple/depot': { ci: 'vps', id: 'mon-depot' },
    });
  });

  test.each([
    ['id manquant en mode vps', 'exemple/depot: { ci: vps }'],
    ['mode manquant', 'exemple/depot: { id: mon-depot }'],
    ['mode inconnu', 'exemple/depot: { ci: actions, id: mon-depot }'],
    ['clé inconnue dans l’entrée', 'exemple/depot: { ci: gh, mode: vps }'],
    ['clé de dépôt sans propriétaire', 'depot: { ci: gh }'],
    ['clé de dépôt à trois segments', 'exemple/depot/x: { ci: gh }'],
    ['clé de dépôt avec un espace', '"exemple/mon depot": { ci: gh }'],
    ['id en majuscules', 'exemple/depot: { ci: vps, id: Mon-Depot }'],
    ['id avec un tiret final', 'exemple/depot: { ci: vps, id: mon-depot- }'],
    ['id de 33 caractères', `exemple/depot: { ci: vps, id: ${'a'.repeat(33)} }`],
    ['id non textuel', 'exemple/depot: { ci: vps, id: 42 }'],
    ['entrée qui n’est pas un objet', 'exemple/depot: vps'],
  ])('refuse %s', (_cas, entree) => {
    expect(() => parseConfig(`github:\n  depots:\n    ${entree}\n`)).toThrow(ConfigError);
  });

  test.each([
    ['une liste', 'github:\n  depots: [exemple/depot]\n'],
    ['un texte', 'github:\n  depots: vps\n'],
  ])('refuse depots donné sous forme de %s', (_cas, texte) => {
    expect(() => parseConfig(texte)).toThrow(ConfigError);
  });

  test('l’erreur nomme github.depots', () => {
    expect(() => parseConfig('github:\n  depots:\n    exemple/depot: { ci: vps }\n')).toThrow(
      /github\.depots/,
    );
  });

  // §9 d (D77.6-h) : aidboard est jugé par les check runs, sans refs/aid-ci/.
  test('refuse aidboard en vps, avec une erreur qui nomme github.depots', () => {
    // Témoin : la même entrée sous un autre nom passe ; seul le nom aidboard est refusé.
    expect(
      depotsDe(parseConfig(`${GITHUB}  depots:\n    morzu117/autre: { ci: vps, id: aidboard }\n`)),
    ).toEqual({ 'morzu117/autre': { ci: 'vps', id: 'aidboard' } });
    expect(() =>
      parseConfig('github:\n  depots:\n    morzu117/aidboard: { ci: vps, id: aidboard }\n'),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig('github:\n  depots:\n    morzu117/aidboard: { ci: vps, id: aidboard }\n'),
    ).toThrow(/github\.depots/);
  });

  test('refuse en vps tout dépôt nommé aidboard, quel que soit le propriétaire', () => {
    expect(
      depotsDe(parseConfig(`${GITHUB}  depots:\n    exemple/depot: { ci: vps, id: mon-depot }\n`)),
    ).toEqual({ 'exemple/depot': { ci: 'vps', id: 'mon-depot' } });
    expect(() =>
      parseConfig('github:\n  depots:\n    exemple/aidboard: { ci: vps, id: mon-depot }\n'),
    ).toThrow(/github\.depots/);
  });

  test('refuse aidboard en vps depuis ~/.aid/config.yaml', () => {
    const paths = resolvePaths(mkdtempSync(join(tmpdir(), 'aid-cfg-aidboard-')));
    ensureHome(paths);
    writeFileSync(
      paths.config,
      `${GITHUB}  depots:\n    morzu117/autre: { ci: vps, id: aidboard }\n`,
    );
    expect(depotsDe(loadConfig(paths))).toEqual({
      'morzu117/autre': { ci: 'vps', id: 'aidboard' },
    });
    writeFileSync(
      paths.config,
      'github:\n  depots:\n    morzu117/aidboard: { ci: vps, id: aidboard }\n',
    );
    expect(() => loadConfig(paths)).toThrow(/github\.depots/);
  });

  test('accepte aidboard en gh', () => {
    expect(
      depotsDe(parseConfig('github:\n  depots:\n    morzu117/aidboard: { ci: gh }\n')),
    ).toEqual({ 'morzu117/aidboard': { ci: 'gh' } });
  });

  // Re-dev 1, constat 9 : une clé en .git ne correspondrait jamais au dépôt du worktree.
  test.each([
    ['en vps', 'morzu117/AidBoard.git: { ci: vps, id: aidboard }'],
    ['en vps, suffixe en majuscules', 'exemple/depot.GIT: { ci: vps, id: mon-depot }'],
    ['en gh', 'exemple/depot.git: { ci: gh }'],
  ])('refuse une clé de dépôt suffixée .git %s', (_cas, entree) => {
    expect(() => parseConfig(`github:\n  depots:\n    ${entree}\n`)).toThrow(/github\.depots/);
  });

  // Re-dev 1, constat 2 : la recherche ignore la casse ; deux clés égales en minuscules sont refusées.
  test.each([
    ['le propriétaire', 'Exemple/depot: { ci: vps, id: mon-depot }', 'exemple/depot: { ci: gh }'],
    ['le nom', 'exemple/Depot: { ci: gh }', 'exemple/depot: { ci: gh }'],
  ])('refuse deux clés qui ne diffèrent que par la casse de %s', (_cas, une, autre) => {
    expect(() => parseConfig(`github:\n  depots:\n    ${une}\n    ${autre}\n`)).toThrow(
      /github\.depots/,
    );
  });

  test('une clé inconnue sous github reste refusée', () => {
    expect(() => parseConfig('github:\n  depot: {}\n')).toThrow('github.depot');
  });
});

// Relecture du lab sur la #254 (tri-lab-254.md, D77.6-bc) : l'id désigne le dépôt inscrit au VPS
// (la clé `<id>/<tête>` du maximum des verdicts lus) ; deux dépôts ne peuvent pas le partager.
describe('github.depots : un id par dépôt (D77.6-bc)', () => {
  test.each([
    [
      'deux dépôts en vps',
      'exemple/a: { ci: vps, id: mon-depot }',
      'exemple/b: { ci: vps, id: mon-depot }',
    ],
    [
      'un en vps, un en gh',
      'exemple/a: { ci: vps, id: mon-depot }',
      'exemple/b: { ci: gh, id: mon-depot }',
    ],
  ])('D77.6-bc refuse le même id pour %s : ConfigError, une ligne', (_cas, un, autre) => {
    // Témoin : les mêmes entrées avec des id distincts passent.
    expect(
      Object.keys(
        depotsDe(
          parseConfig(
            `${GITHUB}  depots:\n    ${un}\n    ${autre.replace('mon-depot', 'autre')}\n`,
          ),
        ),
      ),
    ).toEqual(['exemple/a', 'exemple/b']);
    const texte = `${GITHUB}  depots:\n    ${un}\n    ${autre}\n`;
    let erreur: unknown;
    try {
      parseConfig(texte);
    } catch (e) {
      erreur = e;
    }
    expect(erreur).toBeInstanceOf(ConfigError);
    const message = (erreur as Error).message;
    expect(message).toMatch(/github\.depots/);
    expect(message).not.toContain('\n');
  });
});
