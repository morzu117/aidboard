import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  type AidConfig,
  ConfigError,
  DEFAULT_CONFIG,
  loadConfig,
  parseConfig,
} from '../src/daemon/config.js';
import { ensureHome, resolvePaths } from '../src/daemon/paths.js';

// Le type fixé par le brief 77.6.1 (D77.6-e).
type ModeDepot = { ci: 'gh' | 'vps'; id?: string };
const depotsDe = (config: AidConfig): Record<string, ModeDepot> => config.github.depots;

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
      depotsDe(parseConfig(`github:\n  depots:\n    exemple/depot: { ci: vps, id: ${id} }\n`)),
    ).toEqual({ 'exemple/depot': { ci: 'vps', id } });
  });

  test('se lit depuis ~/.aid/config.yaml', () => {
    const paths = resolvePaths(mkdtempSync(join(tmpdir(), 'aid-cfg-depots-')));
    ensureHome(paths);
    writeFileSync(
      paths.config,
      'github:\n  depots:\n    exemple/depot: { ci: vps, id: mon-depot }\n',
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

  test('une clé inconnue sous github reste refusée', () => {
    expect(() => parseConfig('github:\n  depot: {}\n')).toThrow('github.depot');
  });
});
