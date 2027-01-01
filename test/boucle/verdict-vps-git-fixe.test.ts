import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { lireVerdictVps } from '../../src/daemon/boucle/verdict-vps.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';
import {
  creerCle,
  ecrireSignataires,
  publierVerdictSigne,
  sshKeygenDisponible,
} from '../helpers/verdict-signe.js';
import { verdictValide } from '../helpers/verdict-vps.js';

/*
 * 77.6.3a, passe 3 : D77.6-ah (tri-codex-7763a-b.md). En mode vps, toute la lecture du
 * verdict passe par le git au chemin fixe, et sa disponibilité est vérifiée à l'ENTRÉE de la
 * lecture, avant tout autre appel : absent, la lecture rend `illisible` avec
 * `Git du verdict introuvable.`, jamais `absent`, même sans ref de verdict.
 *
 * Choix du testeur :
 * - le git fixe est `/usr/bin/git` (D77.6-x). Il est rendu absent pour ce seul chemin, sans
 *   toucher au poste : les copies de node:fs, node:fs/promises et node:child_process le
 *   déclarent inexistant (existsSync, accessSync, statSync, lstatSync, access, stat, lstat) et
 *   tout processus lancé sous ce chemin part sur un chemin inexistant (ENOENT). Le git du PATH,
 *   appelé `git`, reste disponible : c'est lui qu'une lecture fautive consulterait ;
 * - « avant tout autre appel » : pendant la lecture, aucun processus n'est lancé sous un autre
 *   chemin que le git fixe (ni le git du PATH, ni ssh-keygen).
 */

// Des copies configurables permettent d'intercepter les exports ESM de ces modules.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));
vi.mock('node:child_process', { spy: true });
const processusReels =
  await vi.importActual<typeof import('node:child_process')>('node:child_process');

const GIT_FIXE = '/usr/bin/git';
const RAISON_GIT = 'Git du verdict introuvable.';
const INEXISTANT = '/chemin/inexistant/aid-git-fixe';
const id = 'mon-depot';

const nettoyages: Array<() => void> = [];
afterEach(() => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) nettoyer();
  } finally {
    vi.restoreAllMocks();
    // Les fonctions de node:child_process sont des espions du module : elles retrouvent le réel.
    vi.mocked(execFile).mockImplementation(processusReels.execFile);
    vi.mocked(execFileSync).mockImplementation(processusReels.execFileSync);
    vi.mocked(spawn).mockImplementation(processusReels.spawn);
    vi.mocked(spawnSync).mockImplementation(processusReels.spawnSync);
  }
});

const estGitFixe = (chemin: unknown) => String(chemin) === GIT_FIXE;
const enoent = () => Object.assign(new Error(`ENOENT: ${GIT_FIXE}`), { code: 'ENOENT' });

/** Rend le git fixe absent ; rend la liste des chemins de processus lancés depuis. */
function rendreGitFixeAbsent() {
  type Fonction = (...args: unknown[]) => unknown;
  const intercepter = (
    module: object,
    nom: string,
    remplacer: (original: Fonction) => Fonction,
  ) => {
    const original = (module as Record<string, Fonction>)[nom]!;
    vi.spyOn(module as Record<string, Fonction>, nom).mockImplementation(remplacer(original));
  };
  const synchrone =
    (original: Fonction) =>
    (chemin: unknown, ...reste: unknown[]) => {
      if (estGitFixe(chemin)) throw enoent();
      return original(chemin, ...reste);
    };
  const asynchrone =
    (original: Fonction) =>
    async (chemin: unknown, ...reste: unknown[]) => {
      if (estGitFixe(chemin)) throw enoent();
      return original(chemin, ...reste);
    };
  intercepter(fs, 'existsSync', (original) => (chemin) => !estGitFixe(chemin) && original(chemin));
  for (const nom of ['accessSync', 'statSync', 'lstatSync']) intercepter(fs, nom, synchrone);
  for (const nom of ['access', 'stat', 'lstat']) intercepter(fsPromises, nom, asynchrone);
  for (const nom of ['access', 'stat', 'lstat'])
    intercepter(fs, nom, (original) => (chemin, ...reste) => {
      if (!estGitFixe(chemin)) return original(chemin, ...reste);
      const rappel = reste.at(-1);
      if (typeof rappel === 'function') process.nextTick(() => (rappel as Fonction)(enoent()));
      return undefined;
    });
  const lances: string[] = [];
  const rediriger =
    (original: Fonction) =>
    (fichier: unknown, ...reste: unknown[]) => {
      lances.push(String(fichier));
      return original(estGitFixe(fichier) ? INEXISTANT : fichier, ...reste);
    };
  vi.mocked(execFile).mockImplementation(rediriger(processusReels.execFile as Fonction) as never);
  vi.mocked(execFileSync).mockImplementation(
    rediriger(processusReels.execFileSync as Fonction) as never,
  );
  vi.mocked(spawn).mockImplementation(rediriger(processusReels.spawn as Fonction) as never);
  vi.mocked(spawnSync).mockImplementation(rediriger(processusReels.spawnSync as Fonction) as never);
  return lances;
}

function preparer() {
  const dossier = fs.mkdtempSync(join(tmpdir(), 'aid-verdict-git-fixe-'));
  nettoyages.push(() => fs.rmSync(dossier, { recursive: true, force: true }));
  const { origin, clone } = makeOriginAndClone(dossier);
  const tete = sh(clone, 'rev-parse', 'HEAD');
  const cles = join(dossier, 'cles');
  fs.mkdirSync(cles);
  const vps = creerCle(cles, 'vps');
  const signataires = ecrireSignataires(join(cles, 'allowed_signers'), vps);
  const lire = () => lireVerdictVps(clone, tete, { id, signataires, empreinteCle: vps.empreinte });
  return { dossier, origin, clone, tete, vps, lire };
}

describe.skipIf(!sshKeygenDisponible)(
  'git fixe vérifié à l’entrée de la lecture (D77.6-ah)',
  () => {
    test('git fixe absent et ref de verdict absente : illisible, jamais absent, sans autre appel', async () => {
      const montage = preparer();
      const lances = rendreGitFixeAbsent();
      // Témoins : le git fixe est absent pour le code lu, le git du PATH ne l'est pas.
      expect(fs.existsSync(GIT_FIXE)).toBe(false);
      expect(spawnSync(GIT_FIXE, ['--version']).error).toMatchObject({ code: 'ENOENT' });
      expect(spawnSync('git', ['--version']).status).toBe(0);
      lances.splice(0);

      await expect(montage.lire()).resolves.toEqual({ etat: 'illisible', raison: RAISON_GIT });
      expect(lances.filter((chemin) => !estGitFixe(chemin))).toEqual([]);

      // De même avec un verdict signé publié : la disponibilité est vérifiée avant de le chercher.
      publierVerdictSigne(
        montage.origin,
        verdictValide({
          depot: id,
          tete: montage.tete,
          main: 'b'.repeat(40),
          empreinte: 'c'.repeat(40),
        }),
        montage.vps,
      );
      lances.splice(0);
      await expect(montage.lire()).resolves.toEqual({ etat: 'illisible', raison: RAISON_GIT });
      expect(lances.filter((chemin) => !estGitFixe(chemin))).toEqual([]);
    });
  },
);
