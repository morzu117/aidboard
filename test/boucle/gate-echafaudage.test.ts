import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as controles from '../../src/daemon/boucle/controles.js';
import { lancerGate } from '../../src/daemon/boucle/gate.js';
import { environnementGate } from '../../src/daemon/boucle/git.js';
import type { PasPlan } from '../../src/daemon/boucle/plan-structure.js';
import * as isolation from '../../src/daemon/isolation/lanceur.js';
import { commitFile, sh } from '../helpers/git.js';

let depot: string;

beforeEach(() => {
  depot = mkdtempSync(join(tmpdir(), 'aid-gate-echafaudage-'));
  const domicile = join(depot, 'domicile');
  mkdirSync(domicile);
  vi.stubEnv('HOME', domicile);
  sh(depot, 'init', '-q');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(depot, { recursive: true, force: true });
});

function pas(nom: string, id = '76.3', apres: string[] = []): PasPlan {
  return {
    id,
    titre: 'Construire le carnet',
    type: 'echafaudage',
    commande: 'npm run ' + nom,
    effort: 'leger',
    perimetre: ['note.md'],
    apres,
  };
}

function scripts(valeurs: Record<string, string>) {
  commitFile(depot, 'package.json', JSON.stringify({ scripts: valeurs }));
  return sh(depot, 'rev-parse', 'HEAD');
}

function lancer(
  go: string,
  planStructure?: PasPlan[],
  options: Partial<Parameters<typeof lancerGate>[0]> = {},
) {
  const configuration = {
    depot,
    go,
    planStructure,
    tete: sh(depot, 'rev-parse', 'HEAD'),
    commande: 'printf "gate\\n" > ordre',
    delaiMs: 4_000,
    listerProcessus: async () => [],
    ...options,
  };
  return lancerGate(configuration);
}

function verifierPas(resultat: unknown, sorties: Array<[string, number | null]>) {
  expect(resultat).toMatchObject({
    echafaudages: sorties.map(([id, codeSortie]) => ({
      id,
      codeSortie,
      dureeMs: expect.any(Number),
    })),
  });
  const { echafaudages } = resultat as { echafaudages: Array<{ dureeMs: number }> };
  for (const { dureeMs } of echafaudages) {
    expect(Number.isFinite(dureeMs)).toBe(true);
    expect(dureeMs).toBeGreaterThan(0);
  }
}

const ecrire = (texte: string) => `printf "%s\\n" "${texte}" >> ordre`;
const ecrireTemoin = 'touch lance';

test('exécute les pas dans l’ordre gelé après le gate et conserve leurs résultats', async () => {
  const go = scripts({ premier: ecrire('premier'), dernier: ecrire('dernier') });
  const resultat = await lancer(go, [pas('premier', '76.4'), pas('dernier', '76.3', ['76.4'])]);
  expect(resultat.issue).toBe('pass');
  expect(readFileSync(join(depot, 'ordre'), 'utf8')).toBe('gate\npremier\ndernier\n');
  verifierPas(resultat, [
    ['76.4', 0],
    ['76.3', 0],
  ]);
});

test('un gate rouge ne lance aucun pas', async () => {
  const go = scripts({ carnet: ecrireTemoin });
  const resultat = await lancer(go, [pas('carnet')], { commande: 'exit 7' });
  expect(resultat).toMatchObject({ issue: 'fail', codeSortie: 7 });
  expect(existsSync(join(depot, 'lance'))).toBe(false);
});

const pasCode: PasPlan = {
  id: '76.2',
  type: 'code',
  titre: 'Écrire la note',
  critere: 'La note contient son titre.',
  effort: 'leger',
  perimetre: ['note.md'],
  apres: [],
};

test.each([
  { cas: 'sans plan structuré', structure: undefined },
  { cas: 'avec un plan de code seul', structure: [pasCode] },
])('conserve le gate $cas', async ({ structure }) => {
  const go = scripts({ carnet: ecrireTemoin });
  const resultat = await lancer(go, structure, { commande: 'printf "gate seul"' });
  expect(resultat).toMatchObject({ issue: 'pass', codeSortie: 0, journal: 'gate seul' });
  expect(existsSync(join(depot, 'lance'))).toBe(false);
});

test('le premier échec nomme le pas, conserve son code et arrête la suite', async () => {
  const go = scripts({ premier: 'echo "carnet incomplet"; exit 17', dernier: ecrireTemoin });
  const resultat = await lancer(go, [pas('premier'), pas('dernier', '76.4', ['76.3'])]);
  expect.soft(resultat.issue).toBe('fail');
  expect.soft(resultat.journal).toMatch(/pas 76\.3\s*:/i);
  expect.soft(resultat.journal).toContain('carnet incomplet');
  expect.soft(existsSync(join(depot, 'lance'))).toBe(false);
  verifierPas(resultat, [['76.3', 17]]);
});

test.each(['a', 'b', 'c'])('relit le script %s à la tête avant toute exécution', async (nom) => {
  const avant = { a: ecrireTemoin + ' && npm run b', b: 'npm run c', c: 'true' };
  const go = scripts(avant);
  scripts({ ...avant, [nom]: avant[nom as keyof typeof avant] + ' && touch modifie' });
  const resultat = await lancer(go, [pas('a')]);
  expect.soft(existsSync(join(depot, 'lance'))).toBe(false);
  expect.soft(existsSync(join(depot, 'modifie'))).toBe(false);
  expect.soft(resultat.issue).toBe('fail');
  expect(resultat.journal).toMatch(
    new RegExp(`pas 76\\.3\\s*:.*(?:script|package\\.json).*\\b${nom}\\b`, 'i'),
  );
});

test.each([
  [undefined, 'audit=false\n'],
  ['audit=false\n', undefined],
  ['audit=false\n', 'audit=true\n'],
  ['audit=false\n', 'audit=false\n\n'],
] as const)('refuse une différence de .npmrc entre GO et tête (%j, %j)', async (avant, apres) => {
  let go = scripts({ carnet: ecrireTemoin });
  if (avant !== undefined) {
    commitFile(depot, '.npmrc', avant);
    go = sh(depot, 'rev-parse', 'HEAD');
  }
  if (apres !== undefined) commitFile(depot, '.npmrc', apres);
  else {
    sh(depot, 'rm', '.npmrc');
    sh(depot, 'commit', '-qm', 'Retirer la configuration npm');
  }
  const resultat = await lancer(go, [pas('carnet')]);
  expect.soft(existsSync(join(depot, 'lance'))).toBe(false);
  expect.soft(resultat.issue).toBe('fail');
  expect(resultat.journal).toMatch(/pas 76\.3\s*:.*\.npmrc/i);
});

test.each([
  ['ScRiPt-ShElL', '/bin/sh', /script[-_]shell/i],
  ['npm_config_NODE_OPTIONS', '--no-warnings', /node[-_]options/i],
  ['WoRkSpAcE', 'temoin', /clé workspace interdite/i],
  ['WoRkSpAcEs', 'true', /clé workspaces interdite/i],
  ['NpM_CoNfIg_WoRkSpAcE', 'temoin', /clé workspace interdite/i],
  ['npm_config_WORKSPACES', 'true', /clé workspaces interdite/i],
] as const)(
  'refuse à l’exécution la clé %s, même avec un .npmrc identique au GO',
  async (cle, valeur, diagnostic) => {
    scripts({ carnet: ecrireTemoin });
    commitFile(depot, '.npmrc', `${cle}=${valeur}\n`);
    const resultat = await lancer(sh(depot, 'rev-parse', 'HEAD'), [pas('carnet')]);
    expect.soft(existsSync(join(depot, 'lance'))).toBe(false);
    expect.soft(resultat.issue).toBe('fail');
    expect.soft(resultat.journal).toMatch(/pas 76\.3\s*:/i);
    expect(resultat.journal).toMatch(diagnostic);
  },
);

test('accepte un .npmrc ordinaire inchangé et un script modifié hors fermeture', async () => {
  scripts({ carnet: ecrireTemoin, horsFermeture: 'exit 0' });
  commitFile(depot, '.npmrc', 'audit=false\n');
  const go = sh(depot, 'rev-parse', 'HEAD');
  scripts({ carnet: ecrireTemoin, horsFermeture: 'exit 1' });
  const resultat = await lancer(go, [pas('carnet')]);
  expect(resultat.issue, resultat.journal).toBe('pass');
  expect(existsSync(join(depot, 'lance'))).toBe(true);
});

test('npm réel lance le script demandé et écarte ses deux hooks', async () => {
  const go = scripts({ precarnet: 'touch avant', carnet: ecrireTemoin, postcarnet: 'touch apres' });
  expect(execFileSync('npm', ['--version'], { cwd: depot, encoding: 'utf8' })).toMatch(/^\d+\./);
  const resultat = await lancer(go, [pas('carnet')]);
  expect(resultat.issue).toBe('pass');
  expect.soft(existsSync(join(depot, 'lance')), 'Le script demandé doit tourner').toBe(true);
  expect.soft(existsSync(join(depot, 'avant'))).toBe(false);
  expect(existsSync(join(depot, 'apres'))).toBe(false);
});

test('le script ne reçoit ni les réglages npm hérités ni NODE_OPTIONS', async () => {
  const heritees = [
    'npm_config_script_shell',
    'npm_config_node_options',
    'npm_config_temoingate',
    'NPM_CONFIG_TEMOINGATE_MAJUSCULE',
    'NODE_OPTIONS',
  ];
  const remplacees = ['npm_config_userconfig', 'npm_config_globalconfig'];
  for (const nom of [...heritees, ...remplacees]) vi.stubEnv(nom, 'valeur-heritee');
  commitFile(
    depot,
    'observer.cjs',
    `const { writeFileSync, readFileSync, statSync } = require('node:fs');
const heritees = ${JSON.stringify(heritees)};
const remplacees = ${JSON.stringify(remplacees)};
writeFileSync('environnement.json', JSON.stringify({
  heritees: heritees.map(nom => process.env[nom] ?? null),
  remplacees: remplacees.map(nom => {
    const chemin = process.env[nom];
    return {
      chemin,
      vide: Boolean(chemin && statSync(chemin, { throwIfNoEntry: false })?.isFile()
        && readFileSync(chemin).length === 0),
    };
  }),
}));`,
  );
  const go = scripts({ carnet: 'node observer.cjs' });
  const resultat = await lancer(go, [pas('carnet')]);
  expect(resultat.issue, resultat.journal).toBe('pass');
  const chemin = join(depot, 'environnement.json');
  expect(existsSync(chemin), 'Le script doit enregistrer son environnement').toBe(true);
  const env = JSON.parse(readFileSync(chemin, 'utf8'));
  expect(env.heritees).toEqual(heritees.map(() => null));
  for (const config of env.remplacees) {
    expect(config.chemin).toEqual(expect.any(String));
    expect(config.chemin).not.toBe('valeur-heritee');
    expect(config.vide).toBe(true);
  }
  expect(env.remplacees).toHaveLength(2);
});

test('utilise le même profil d’isolation et un argv npm direct', async () => {
  const profil = {
    worktree: depot,
    gitCommun: join(depot, '.git'),
    home: join(depot, 'domicile'),
    aidHome: depot,
    spool: depot,
    piecesJointes: depot,
  };
  const bac = { bwrapBin: 'bwrap-fictif', profil };
  const envelopper = vi
    .spyOn(isolation, 'envelopperCommande')
    .mockImplementation((_bac, file, args, env) => ({ file, args, env, nettoyer: () => {} }));
  const go = scripts({ carnet: ecrireTemoin });
  const resultat = await lancer(go, [pas('carnet')], { isolation: bac });
  expect(resultat.issue, resultat.journal).toBe('pass');
  expect(envelopper.mock.calls.map(([bacUtilise, file, args]) => [bacUtilise, file, args])).toEqual(
    [
      [bac, '/bin/sh', ['-c', 'printf "gate\\n" > ordre']],
      [bac, expect.any(String), ['run', '--ignore-scripts', 'carnet']],
    ],
  );
  expect(isAbsolute(envelopper.mock.calls[1]![1])).toBe(true);
  expect(existsSync(join(depot, 'lance'))).toBe(true);
});

test('un échafaudage ne reçoit que le reste du délai du gate', async () => {
  const go = scripts({
    carnet: 'touch lance; sleep 1.55; touch termine',
  });
  const resultat = await lancer(go, [pas('carnet')], {
    commande: 'sleep 1.5',
    delaiMs: 2_700,
    graceMs: 100,
  });
  expect.soft(existsSync(join(depot, 'lance'))).toBe(true);
  expect.soft(existsSync(join(depot, 'termine'))).toBe(false);
  expect(resultat.issue).not.toBe('pass');
  verifierPas(resultat, [['76.3', null]]);
});

test('borne le journal cumulé du gate et d’un échafaudage', async () => {
  const go = scripts({ carnet: 'touch lance; echo carnet; yes é | head -c 4096' });
  const resultat = await lancer(go, [pas('carnet')], {
    commande: 'printf "gate\\n"; yes é | head -c 120',
    journalMaxOctets: 256,
  });
  expect.soft(existsSync(join(depot, 'lance'))).toBe(true);
  expect.soft(resultat.journal).toContain('gate');
  expect.soft(resultat.journal).toMatch(/pas 76\.3\s*:/i);
  expect.soft(resultat.journal).toContain('carnet');
  expect(Buffer.byteLength(resultat.journal)).toBeLessThanOrEqual(256);
});

test.each([
  ['modification', 'printf modifie > note.md'],
  ['suppression', 'rm note.md'],
  ['modification indexée', 'printf modifie > note.md; git add note.md'],
])('refuse une %s suivie après le premier pas et arrête la suite', async (_cas, commande) => {
  commitFile(depot, 'note.md', 'Note fictive');
  const go = scripts({ carnet: commande, dernier: 'printf restauration > note.md; touch lance' });
  const verifier = vi.fn().mockResolvedValue({ ok: true, points: {}, fautes: [] });
  const produire = vi.fn().mockResolvedValue([]);
  const resultat = await lancer(go, [pas('carnet'), pas('dernier', '76.4', ['76.3'])], {
    acceptation: { base: go, chemins: [], lancer: {}, verifier, produire },
  });
  expect.soft(resultat.issue).toBe('fail');
  expect.soft(resultat.journal).toContain("pas 76.3 : l'échafaudage a modifié des fichiers suivis");
  expect.soft(existsSync(join(depot, 'lance'))).toBe(false);
  expect.soft(verifier).not.toHaveBeenCalled();
  expect(produire).not.toHaveBeenCalled();
});

test('accepte un fichier non suivi écrit par le pas et lance l’acceptation', async () => {
  const go = scripts({ carnet: ecrireTemoin });
  const verifier = vi.fn().mockResolvedValue({ ok: true, points: {}, fautes: [] });
  const produire = vi
    .fn()
    .mockResolvedValue([{ preuve: { head: go, outcome: 'pass' }, fautes: [] }]);
  const resultat = await lancer(go, [pas('carnet')], {
    acceptation: { base: go, chemins: [], lancer: {}, verifier, produire },
  });
  expect(resultat.issue).toBe('pass');
  expect(existsSync(join(depot, 'lance'))).toBe(true);
  expect(produire).toHaveBeenCalledOnce();
});

test('retire les entrées vides et relatives du PATH du gate', () => {
  const absolu = join(depot, 'bin');
  vi.stubEnv('PATH', `:.:${absolu}:bin:`);
  expect(environnementGate().PATH).toBe(absolu);
});

test.each([true, false])(
  'ignore npm à la racine du dépôt (npm disponible : %s)',
  async (disponible) => {
    const go = scripts({ carnet: ecrireTemoin });
    writeFileSync(join(depot, 'npm'), '#!/bin/sh\n: > faux-npm\n', { mode: 0o700 });
    if (disponible) {
      vi.stubEnv('PATH', ':.:' + (process.env.PATH ?? ''));
    } else {
      const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const bin = join(depot, 'bin');
      mkdirSync(bin);
      symlinkSync(git, join(bin, 'git'));
      vi.stubEnv('PATH', ':.:' + bin);
    }
    const resultat = await lancer(go, [pas('carnet')]);
    expect.soft(existsSync(join(depot, 'faux-npm'))).toBe(false);
    expect.soft(existsSync(join(depot, 'lance'))).toBe(disponible);
    expect.soft(resultat.issue).toBe(disponible ? 'pass' : 'fail');
    if (!disponible) expect(resultat.journal).toMatch(/pas 76\.3 :.*npm introuvable/i);
  },
);

test.each(['gate', 'échafaudage'] as const)(
  'vérifie les métadonnées avant tout Git après le %s',
  async (origine) => {
    const fichier = '.git/info/attributes';
    const chemin = join(depot, fichier);
    const commande = `printf '# témoin inerte\\n' > ${fichier}`;
    const go = scripts({ premier: commande });
    const gitApresEcriture: string[][] = [];
    const gitSujet = controles.gitSujet;
    vi.spyOn(controles, 'gitSujet').mockImplementation((racine, args) => {
      if (existsSync(chemin)) gitApresEcriture.push(args);
      return gitSujet(racine, args);
    });
    const verifierDepot = vi.fn(async () => (existsSync(chemin) ? [fichier] : []));
    const options = {
      ...(origine === 'gate' && { commande }),
      verifierDepot,
    };

    const resultat = await lancer(go, origine === 'gate' ? [] : [pas('premier')], options);

    expect(existsSync(chemin)).toBe(true);
    expect.soft(gitApresEcriture).toEqual([]);
    expect.soft(verifierDepot).toHaveBeenCalledTimes(origine === 'gate' ? 1 : 2);
    expect(resultat).toMatchObject({
      issue: 'cannot_evaluate',
      journal: expect.stringContaining(fichier),
    });
  },
);
