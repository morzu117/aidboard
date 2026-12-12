import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../ci/deploiement/montages.py', import.meta.url));
let racine: string;

beforeEach(() => {
  racine = mkdtempSync(join(tmpdir(), 'aid-montages-'));
  mkdirSync(join(racine, 'proc/self'), { recursive: true });
  writeFileSync(join(racine, 'proc/self/mountinfo'), '1 0 8:1 / / rw - ext4 /dev/disque rw\n');
});

afterEach(() => rmSync(racine, { recursive: true, force: true }));

function creerSetuid(chemin: string) {
  writeFileSync(chemin, '');
  chmodSync(chemin, 0o4755);
}

it.each([
  ['FileNotFoundError', 'ENOENT', 21, 0],
  ['NotADirectoryError', 'ENOTDIR', 20, 0],
  ['FileNotFoundError', 'ENOENT', 19, 1],
])('mesure %s (%s) sur %i entrées visitées', (erreur, code, visitees, statut) => {
  const disparu = join(racine, 'disparu');
  mkdirSync(disparu);
  const restant = join(racine, 'restant');
  mkdirSync(restant);
  writeFileSync(
    join(racine, 'proc/self/mountinfo'),
    '1 0 8:1 / / rw - ext4 /dev/disque rw\n2 1 8:2 / /restant rw - ext4 /dev/disque rw\n',
  );
  const outil = join(restant, 'outil');
  creerSetuid(outil);
  // Deux racines, le dossier disparu et l'outil comptent parmi les entrées visitées.
  for (let i = 0; i < visitees - 4; i++) writeFileSync(join(restant, `fichier-${i}`), '');
  const execution = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import errno
import os
import runpy
import sys

script, racine, disparu = sys.argv[1:]
scandir = os.scandir
cible = os.stat(disparu)

def simuler_disparition(dossier):
    infos = os.fstat(dossier)
    if (infos.st_dev, infos.st_ino) == (cible.st_dev, cible.st_ino):
        raise ${erreur}(errno.${code}, os.strerror(errno.${code}))
    return scandir(dossier)

os.scandir = simuler_disparition
sys.argv = [script, racine, str(os.getuid())]
runpy.run_path(script, run_name="__main__")
`,
      script,
      racine,
      disparu,
    ],
    { encoding: 'utf8' },
  );

  expect(execution.status, execution.stderr).toBe(statut);
  expect(execution.stderr).toContain(
    `Inventaire setuid/setgid : ${visitees} visitées, 1 tolérées, 1 retenues\n`,
  );
  if (statut === 1) {
    expect(execution.stderr).toContain('les disparitions dépassent 5 % des entrées visitées');
  }
  expect(execution.stdout).toBe(`${outil}\0`);
});

it.skipIf(process.getuid?.() === 0)('échoue et nomme un sous-dossier illisible', () => {
  const dossier = join(racine, 'illisible');
  mkdirSync(dossier, { mode: 0o000 });
  try {
    const execution = spawnSync('python3', ['-I', script, racine, String(process.getuid?.())], {
      encoding: 'utf8',
    });
    expect(execution.status).toBe(1);
    expect(execution.stderr).toContain(dossier);
    expect(execution.stderr).toContain('[Errno 13]');
  } finally {
    chmodSync(dossier, 0o700);
  }
});

it('échoue et nomme une racine de montage disparue', () => {
  writeFileSync(
    join(racine, 'proc/self/mountinfo'),
    '1 0 8:1 / / rw - ext4 /dev/disque rw\n2 1 8:2 / /disparu rw - ext4 /dev/disque rw\n',
  );
  const execution = spawnSync('python3', ['-I', script, racine, String(process.getuid?.())], {
    encoding: 'utf8',
  });

  expect(execution.status).toBe(1);
  expect(execution.stderr).toContain(join(racine, 'disparu'));
  expect(execution.stderr).toContain('[Errno 2]');
});

it('filtre par uid et ignore un lien symbolique vers un fichier setuid', () => {
  const outil = join(racine, 'outil');
  creerSetuid(outil);
  symlinkSync(outil, join(racine, 'lien'));
  const uid = statSync(outil).uid;
  const inventorier = (proprietaire: number) =>
    spawnSync('python3', ['-I', script, racine, String(proprietaire)], { encoding: 'utf8' });

  const attendu = inventorier(uid);
  expect(attendu.status, attendu.stderr).toBe(0);
  expect(attendu.stdout).toBe(`${outil}\0`);

  const autre = inventorier(uid + 1);
  expect(autre.status, autre.stderr).toBe(0);
  expect(autre.stdout).toBe('');
});
