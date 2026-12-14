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
  ['FileNotFoundError', 'ENOENT', 21, 0, 'autre uid'],
  ['NotADirectoryError', 'ENOTDIR', 20, 0, 'autre uid'],
  ['FileNotFoundError', 'ENOENT', 19, 1, 'autre uid'],
  ['FileNotFoundError', 'ENOENT', 21, 1, 'sans sticky'],
  ['NotADirectoryError', 'ENOTDIR', 20, 1, 'sans sticky'],
  ['FileNotFoundError', 'ENOENT', 20, 0, 'sticky'],
])('%s (%s), %i entrées, statut %i, %s', (erreur, code, visitees, statut, parent) => {
  const disparu = join(racine, 'disparu');
  mkdirSync(disparu);
  if (parent === 'sticky') chmodSync(racine, 0o1700);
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
      '-B',
      '-c',
      `
import errno
import os
import runpy
import sys
from types import SimpleNamespace

script, racine, autre_uid = sys.argv[1:]
ouvrir = os.open
fstat = os.fstat
infos_racine = os.stat(racine)

def simuler_ouverture(nom, flags, *, dir_fd=None):
    if nom == b"disparu" and dir_fd is not None:
        raise ${erreur}(errno.${code}, os.strerror(errno.${code}))
    return ouvrir(nom, flags, dir_fd=dir_fd)

def simuler_fstat(dossier):
    infos = fstat(dossier)
    if autre_uid == "1" and (infos.st_dev, infos.st_ino) == (infos_racine.st_dev, infos_racine.st_ino):
        return SimpleNamespace(st_mode=infos.st_mode, st_dev=infos.st_dev, st_uid=os.getuid() + 1)
    return infos

os.open = simuler_ouverture
os.fstat = simuler_fstat
sys.argv = [script, racine, str(os.getuid())]
runpy.run_path(script, run_name="__main__")
`,
      script,
      racine,
      parent === 'autre uid' ? '1' : '0',
    ],
    { encoding: 'utf8' },
  );

  expect(execution.status, execution.stderr).toBe(statut);
  if (parent === 'sans sticky') {
    expect(execution.stderr).toContain(disparu);
    expect(execution.stderr).not.toContain('Disparition tolérée sous');
    expect(execution.stdout).toBe('');
    return;
  }
  expect(execution.stderr).toContain(`Disparition tolérée sous ${racine}\n`);
  expect(execution.stderr).toContain(
    `Inventaire setuid/setgid : ${visitees} visitées, 1 tolérées, 1 retenues\n`,
  );
  if (statut === 1) {
    expect(execution.stderr).toContain('les disparitions dépassent 5 % des entrées visitées');
  }
  expect(execution.stdout).toBe(`${outil}\0`);
});

it.each([
  ['frontière sans montage', false, false, 'frontière de périphérique sans montage'],
  ['montage nosuid', true, false, ''],
  ['changement à l’ouverture', false, true, "périphérique changé à l'ouverture"],
])('traite un autre périphérique (%s)', (_, montage, apresOuverture, message) => {
  const dossier = join(racine, 'autre-peripherique');
  mkdirSync(dossier);
  creerSetuid(join(dossier, 'outil-masque-par-nosuid'));
  const outil = join(racine, 'outil');
  creerSetuid(outil);
  if (montage) {
    writeFileSync(
      join(racine, 'proc/self/mountinfo'),
      '1 0 8:1 / / rw - ext4 /dev/disque rw\n2 1 8:2 / /autre-peripherique rw,nosuid - ext4 /dev/disque rw\n',
    );
  }

  const execution = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      `
import os
import runpy
import sys
from contextlib import contextmanager
from types import SimpleNamespace

script, racine, dossier = sys.argv[1:]
scandir = os.scandir
fstat = os.fstat
cible = os.stat(dossier)

def changer_peripherique(infos):
    if (infos.st_dev, infos.st_ino) == (cible.st_dev, cible.st_ino):
        return SimpleNamespace(st_mode=infos.st_mode, st_dev=infos.st_dev + 1, st_uid=infos.st_uid)
    return infos

class Entree:
    def __init__(self, entree):
        self.entree = entree
        self.name = entree.name

    def stat(self, *, follow_symlinks):
        return changer_peripherique(self.entree.stat(follow_symlinks=follow_symlinks))

@contextmanager
def simuler_scandir(dossier):
    with scandir(dossier) as entrees:
        yield (Entree(entree) for entree in entrees)

if ${apresOuverture ? 'True' : 'False'}:
    os.fstat = lambda dossier: changer_peripherique(fstat(dossier))
else:
    os.scandir = simuler_scandir
sys.argv = [script, racine, str(os.getuid())]
runpy.run_path(script, run_name="__main__")
`,
      script,
      racine,
      dossier,
    ],
    { encoding: 'utf8' },
  );

  expect(execution.status, execution.stderr).toBe(montage ? 0 : 1);
  if (montage) {
    expect(execution.stdout).toBe(`${outil}\0`);
  } else {
    expect(execution.stderr).toContain(message);
    expect(execution.stderr).toContain(dossier);
  }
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

function inventorierAvecEntreeDisparue(code: 'ENOENT' | 'ENOTDIR', memeUid: boolean) {
  return spawnSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      `
import errno
import os
import runpy
import sys
from contextlib import contextmanager

script, racine, code, decalage_uid = sys.argv[1:]
scandir = os.scandir
numero = getattr(errno, code)

class EntreeDisparue:
    name = "outil"

    def stat(self, *, follow_symlinks):
        raise OSError(numero, os.strerror(numero))

@contextmanager
def simuler_disparition(dossier):
    with scandir(dossier) as entrees:
        yield (EntreeDisparue() if entree.name == "outil" else entree for entree in entrees)

os.scandir = simuler_disparition
sys.argv = [script, racine, str(os.getuid() + int(decalage_uid))]
runpy.run_path(script, run_name="__main__")
`,
      script,
      racine,
      code,
      memeUid ? '0' : '1',
    ],
    { encoding: 'utf8' },
  );
}

function preparerEntreeDisparue() {
  const outil = join(racine, 'outil');
  creerSetuid(outil);
  // Une disparition sur 20 entrées reste dans le seuil de tolérance.
  for (let i = 0; i < 18; i++) writeFileSync(join(racine, `fichier-${i}`), '');
  return outil;
}

it.each(['ENOENT', 'ENOTDIR'] as const)(
  'échoue et nomme une entrée disparue dans un dossier du propriétaire sans bit sticky (%s)',
  (code) => {
    const outil = preparerEntreeDisparue();
    const execution = inventorierAvecEntreeDisparue(code, true);

    expect(execution.status, execution.stderr).toBe(1);
    expect(execution.stderr).toContain(outil);
  },
);

it('tolère une entrée disparue dans un dossier du propriétaire tant que le bit sticky est présent', () => {
  const outil = preparerEntreeDisparue();
  chmodSync(racine, 0o1700);
  const executionSticky = inventorierAvecEntreeDisparue('ENOENT', true);
  expect(executionSticky.status, executionSticky.stderr).toBe(0);
  expect(executionSticky.stderr).toContain(`Disparition tolérée sous ${racine}\n`);
  expect(executionSticky.stderr).toContain('20 visitées, 1 tolérées, 0 retenues');

  chmodSync(racine, 0o700);
  const executionSansSticky = inventorierAvecEntreeDisparue('ENOENT', true);
  expect(executionSansSticky.status, executionSansSticky.stderr).toBe(1);
  expect(executionSansSticky.stderr).toContain(outil);
});

it("tolère une entrée disparue dans un dossier d'un autre uid", () => {
  preparerEntreeDisparue();
  const execution = inventorierAvecEntreeDisparue('ENOTDIR', false);

  expect(execution.status, execution.stderr).toBe(0);
  expect(execution.stderr).toContain('20 visitées, 1 tolérées, 0 retenues');
});
