import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { ConfigError, DEFAULT_CONFIG, loadConfig, parseConfig } from '../src/daemon/config.js';
import { ensureHome, resolvePaths } from '../src/daemon/paths.js';
import {
  creerCle,
  ecrireSignataires,
  ligneSignataire,
  sshKeygenDisponible,
} from './helpers/verdict-signe.js';

/*
 * 77.6.3a : `garde` par dépôt (D77.6-p, D77.6-u) et `github.signataires` (D77.6-q).
 *
 * Choix du testeur :
 * - `garde` s'écrit `ruleset`, ou `{ type: aid, jusqu_au: 'AAAA-MM-JJ' }` ; absent = ruleset.
 *   La valeur lue est rendue telle qu'écrite : absente, `'ruleset'`, ou
 *   `{ type: 'aid', jusqu_au: 'AAAA-MM-JJ' }`. Aucune autre clé dans l'objet.
 * - `garde` n'existe qu'en mode vps : toute valeur avec `ci: gh` est refusée, `ruleset` compris.
 * - `jusqu_au` : une vraie date du calendrier, au plus le 2027-01-08 (fin de l'exception au
 *   piège, §7). Une date déjà passée au chargement est acceptée : la condition `protection`
 *   devient fausse (D77.6-u).
 * - `github.signataires` : chemin absolu d'un fichier `allowedSigners`, gardé tel quel dans
 *   `config.github.signataires`, absent par défaut (DEFAULT_CONFIG.github inchangé). Le
 *   fichier est lu au chargement : une seule ligne utile `<principal> namespaces="git"
 *   ssh-ed25519 <clé>`, commentaires (`#`) et lignes vides ignorés.
 * - Les erreurs nomment `github.depots` (garde) ou `github.signataires`.
 */

const dossiers: string[] = [];
afterEach(() => {
  for (const dossier of dossiers.splice(0)) rmSync(dossier, { recursive: true, force: true });
});

function dossier() {
  const chemin = mkdtempSync(join(tmpdir(), 'aid-cfg-garde-'));
  dossiers.push(chemin);
  return chemin;
}

/** Un fichier allowedSigners valide, à une entrée ed25519. */
function signatairesValides() {
  const ici = dossier();
  return ecrireSignataires(join(ici, 'allowed_signers'), creerCle(ici, 'vps'));
}

const yaml = (depot: string, signataires?: string) =>
  [
    'github:',
    ...(signataires === undefined ? [] : [`  signataires: ${JSON.stringify(signataires)}`]),
    '  depots:',
    `    ${depot}`,
    '',
  ].join('\n');

describe.skipIf(!sshKeygenDisponible)('github.depots.*.garde (D77.6-p, D77.6-u)', () => {
  test('absent : la garde vaut ruleset, rien n’est ajouté à l’entrée', () => {
    const signataires = signatairesValides();
    const config = parseConfig(yaml('exemple/depot: { ci: vps, id: mon-depot }', signataires));
    expect(config.github.depots['exemple/depot']).toEqual({ ci: 'vps', id: 'mon-depot' });
    expect(config.github.depots['exemple/depot']).not.toHaveProperty('garde', expect.anything());
  });

  test('ruleset, écrit explicitement', () => {
    const config = parseConfig(
      yaml('exemple/depot: { ci: vps, id: mon-depot, garde: ruleset }', signatairesValides()),
    );
    expect(config.github.depots['exemple/depot']).toEqual({
      ci: 'vps',
      id: 'mon-depot',
      garde: 'ruleset',
    });
  });

  test.each([
    ['date entre guillemets', "'2027-01-05'", '2027-01-05'],
    ['date nue (YAML 1.2 : un texte)', '2027-01-05', '2027-01-05'],
    ['le dernier jour permis', "'2027-01-08'", '2027-01-08'],
    ['une date déjà passée', "'2026-12-01'", '2026-12-01'],
  ])('garde aid, %s', (_cas, ecrite, lue) => {
    const config = parseConfig(
      yaml(
        `exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: ${ecrite} } }`,
        signatairesValides(),
      ),
    );
    expect(config.github.depots['exemple/depot']).toEqual({
      ci: 'vps',
      id: 'mon-depot',
      garde: { type: 'aid', jusqu_au: lue },
    });
  });

  test.each([
    ['aid en mode gh', "exemple/depot: { ci: gh, garde: { type: aid, jusqu_au: '2027-01-05' } }"],
    ['ruleset en mode gh', 'exemple/depot: { ci: gh, garde: ruleset }'],
    ['aid en texte nu, sans date', 'exemple/depot: { ci: vps, id: mon-depot, garde: aid }'],
    ['une valeur inconnue', 'exemple/depot: { ci: vps, id: mon-depot, garde: humain }'],
    [
      'un type inconnu',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: humain, jusqu_au: '2027-01-05' } }",
    ],
    ['ruleset en objet', 'exemple/depot: { ci: vps, id: mon-depot, garde: { type: ruleset } }'],
    ['aid sans jusqu_au', 'exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid } }'],
    [
      'une clé inconnue',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '2027-01-05', par: operateur } }",
    ],
    [
      'une date au-delà du 2027-01-08',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '2027-01-09' } }",
    ],
    [
      'une date bien au-delà',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '2027-06-01' } }",
    ],
    [
      'une date impossible',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '2026-02-30' } }",
    ],
    [
      'une date mal formée',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '5/1/2027' } }",
    ],
    [
      'une date avec heure',
      "exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: '2027-01-05T00:00:00Z' } }",
    ],
    [
      'une date non textuelle',
      'exemple/depot: { ci: vps, id: mon-depot, garde: { type: aid, jusqu_au: 20270105 } }',
    ],
  ])('refuse %s, avec une erreur qui nomme github.depots', (_cas, entree) => {
    const texte = yaml(entree, signatairesValides());
    expect(() => parseConfig(texte)).toThrow(ConfigError);
    expect(() => parseConfig(texte)).toThrow(/github\.depots/);
  });
});

describe.skipIf(!sshKeygenDisponible)('github.signataires (D77.6-q)', () => {
  test('par défaut : absent, et github reste { bin, depots }', () => {
    expect(DEFAULT_CONFIG.github).toEqual({ bin: '', depots: {} });
    expect(parseConfig('github:\n  bin: /opt/gh\n').github).toEqual({ bin: '/opt/gh', depots: {} });
  });

  test('sans dépôt en vps, aucun fichier n’est exigé', () => {
    expect(parseConfig(yaml('exemple/depot: { ci: gh }')).github).toEqual({
      bin: '',
      depots: { 'exemple/depot': { ci: 'gh' } },
    });
  });

  test('exigé dès qu’un dépôt est en vps', () => {
    const texte = yaml('exemple/depot: { ci: vps, id: mon-depot }');
    expect(() => parseConfig(texte)).toThrow(ConfigError);
    expect(() => parseConfig(texte)).toThrow(/github\.signataires/);
    // Un dépôt en vps parmi d'autres en gh suffit.
    expect(() =>
      parseConfig(
        'github:\n  depots:\n    exemple/a: { ci: gh }\n    exemple/b: { ci: vps, id: b }\n',
      ),
    ).toThrow(/github\.signataires/);
  });

  test('un fichier valide, à une entrée ed25519 : le chemin est gardé tel quel', () => {
    const signataires = signatairesValides();
    const config = parseConfig(yaml('exemple/depot: { ci: vps, id: mon-depot }', signataires));
    expect(config.github.signataires).toBe(signataires);
    expect(config.github.depots).toEqual({ 'exemple/depot': { ci: 'vps', id: 'mon-depot' } });
  });

  test('accepté aussi sans dépôt en vps, et validé', () => {
    const signataires = signatairesValides();
    expect(parseConfig(yaml('exemple/depot: { ci: gh }', signataires)).github.signataires).toBe(
      signataires,
    );
    const vide = join(dossier(), 'vide');
    writeFileSync(vide, '');
    expect(() => parseConfig(yaml('exemple/depot: { ci: gh }', vide))).toThrow(
      /github\.signataires/,
    );
  });

  test('se lit depuis ~/.aid/config.yaml', () => {
    const paths = resolvePaths(dossier());
    ensureHome(paths);
    const signataires = signatairesValides();
    writeFileSync(paths.config, yaml('exemple/depot: { ci: vps, id: mon-depot }', signataires));
    const config = loadConfig(paths);
    expect(config.github.signataires).toBe(signataires);
    expect(config.github.depots).toEqual({ 'exemple/depot': { ci: 'vps', id: 'mon-depot' } });
  });

  function refuse(fichier: string) {
    const texte = yaml('exemple/depot: { ci: vps, id: mon-depot }', fichier);
    expect(() => parseConfig(texte)).toThrow(ConfigError);
    expect(() => parseConfig(texte)).toThrow(/github\.signataires/);
  }

  test('refuse un fichier absent', () => {
    refuse(join(dossier(), 'absent'));
  });

  test('refuse un chemin relatif, même vers un fichier valide', () => {
    refuse('allowed_signers');
  });

  test('refuse un fichier vide, ou fait seulement de commentaires', () => {
    const ici = dossier();
    writeFileSync(join(ici, 'vide'), '');
    refuse(join(ici, 'vide'));
    writeFileSync(join(ici, 'commentaires'), '# rien\n\n   \n# toujours rien\n');
    refuse(join(ici, 'commentaires'));
  });

  test('refuse un fichier à deux entrées, même deux clés ed25519', () => {
    const ici = dossier();
    const fichier = join(ici, 'deux');
    writeFileSync(
      fichier,
      `${ligneSignataire(creerCle(ici, 'vps'))}\n${ligneSignataire(creerCle(ici, 'vps2'), 'aid-ci-2')}\n`,
    );
    refuse(fichier);
    // La même entrée deux fois compte aussi pour deux.
    const cle = creerCle(ici, 'vps3');
    writeFileSync(fichier, `${ligneSignataire(cle)}\n${ligneSignataire(cle)}\n`);
    refuse(fichier);
  });

  test('refuse une clé RSA', () => {
    const ici = dossier();
    const fichier = join(ici, 'rsa');
    writeFileSync(fichier, `${ligneSignataire(creerCle(ici, 'rsa', 'rsa'))}\n`);
    refuse(fichier);
  });

  test.each([
    ['sans namespaces="git"', (cle: string) => `aid-ci ${cle}`],
    ['un autre namespace', (cle: string) => `aid-ci namespaces="file" ${cle}`],
    ['sans principal', (cle: string) => `namespaces="git" ${cle}`],
    ['une clé ed25519 tronquée', (cle: string) => `aid-ci namespaces="git" ${cle.slice(0, 30)}`],
  ])('refuse une entrée %s', (_cas, ligne) => {
    const ici = dossier();
    const cle = creerCle(ici, 'vps');
    const fichier = join(ici, 'entree');
    writeFileSync(fichier, `${ligne(cle.publique)}\n`);
    refuse(fichier);
  });

  test('refuse une valeur non textuelle', () => {
    expect(() =>
      parseConfig('github:\n  signataires: 42\n  depots:\n    exemple/depot: { ci: vps, id: d }\n'),
    ).toThrow(/github\.signataires/);
  });
});

// Relecture du lab sur la #254 (tri-lab-254.md, D77.6-bd). Choix du testeur : l'empreinte de la
// clé est lue une fois au chargement et gardée dans `config.github.empreinteCle` (`SHA256:…`,
// celle de `ssh-keygen -l`) ; le fichier changé ensuite ne la change pas.
describe.skipIf(!sshKeygenDisponible)('github.signataires : l’empreinte figée (D77.6-bd)', () => {
  test('D77.6-bd l’empreinte de la clé est lue au chargement et figée', () => {
    const ici = dossier();
    const vps = creerCle(ici, 'vps');
    const autre = creerCle(ici, 'autre');
    const signataires = ecrireSignataires(join(ici, 'allowed_signers'), vps);
    const config = parseConfig(yaml('exemple/depot: { ci: vps, id: mon-depot }', signataires));
    const github = config.github as Record<string, unknown>;
    expect(github.signataires).toBe(signataires);
    expect(github.empreinteCle).toBe(vps.empreinte);

    ecrireSignataires(signataires, autre);
    expect(github.empreinteCle).toBe(vps.empreinte);
  });

  test('D77.6-bd se lit aussi depuis ~/.aid/config.yaml', () => {
    const paths = resolvePaths(dossier());
    ensureHome(paths);
    const ici = dossier();
    const vps = creerCle(ici, 'vps');
    const signataires = ecrireSignataires(join(ici, 'allowed_signers'), vps);
    writeFileSync(paths.config, yaml('exemple/depot: { ci: vps, id: mon-depot }', signataires));
    expect((loadConfig(paths).github as Record<string, unknown>).empreinteCle).toBe(vps.empreinte);
  });
});
