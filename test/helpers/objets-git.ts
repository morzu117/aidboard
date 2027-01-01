import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect } from 'vitest';

/*
 * 77.6.3a (D77.6-ay, D77.6-bg) : objets libres d'un clone réécrits en place, comme un processus
 * qui peut écrire dans `.git/objects` le ferait. `git cat-file` rend alors le contenu réécrit
 * sous l'oid d'origine, sans erreur.
 */

/** Les octets exacts d'un objet, lus par le git du test (sans `trim`). */
export function octetsObjet(depot: string, type: string, oid: string): Buffer {
  return execFileSync('git', ['cat-file', type, oid], { cwd: depot });
}

/**
 * Réécrit l'objet libre `oid` du clone avec `contenu` sous le type `type` : zlib valide, même
 * chemin, droits d'écriture rétablis le temps de l'écriture. L'empreinte ne correspond plus.
 */
export function reecrireObjetLibre(
  depot: string,
  oid: string,
  type: string,
  contenu: Buffer | string,
) {
  const dossier = join(depot, '.git', 'objects', oid.slice(0, 2));
  const chemin = join(dossier, oid.slice(2));
  const octets = Buffer.isBuffer(contenu) ? contenu : Buffer.from(contenu);
  mkdirSync(dossier, { recursive: true });
  if (existsSync(chemin)) chmodSync(chemin, 0o644);
  writeFileSync(
    chemin,
    deflateSync(Buffer.concat([Buffer.from(`${type} ${octets.length}\0`), octets])),
  );
  chmodSync(chemin, 0o444);
  // Témoin : git rend le contenu réécrit sous l'oid d'origine, sans erreur.
  expect(octetsObjet(depot, type, oid).equals(octets)).toBe(true);
  expect(
    execFileSync('git', ['hash-object', '-t', type, '--stdin'], { cwd: depot, input: octets })
      .toString()
      .trim(),
  ).not.toBe(oid);
}

/** Le chemin de l'objet libre `oid` du clone, qui doit exister (sinon, erreur de montage). */
export function exigerObjetLibre(depot: string, oid: string) {
  const chemin = join(depot, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  expect(existsSync(chemin), `objet libre ${oid} attendu dans le clone`).toBe(true);
}

/**
 * Les octets d'un arbre (format binaire `<mode> <nom>\0<20 octets>`), où l'oid de l'entrée `nom`
 * est remplacé par `oid`. L'entrée doit exister (sinon, erreur de montage).
 */
export function remplacerOidEntree(arbre: Buffer, nom: string, oid: string): Buffer {
  const copie = Buffer.from(arbre);
  let position = 0;
  while (position < copie.length) {
    const espace = copie.indexOf(0x20, position);
    const zero = copie.indexOf(0, espace);
    if (copie.subarray(espace + 1, zero).toString() === nom) {
      Buffer.from(oid, 'hex').copy(copie, zero + 1);
      return copie;
    }
    position = zero + 1 + 20;
  }
  throw new Error(`entrée ${nom} absente de l'arbre`);
}

/**
 * D77.6-bg : fait désigner à `<commit>:.aid/ci.json`, dans le clone, la déclaration `contenu`
 * (écrite dans le clone, bien formée) en réécrivant l'objet libre du sous-arbre `.aid` de
 * `commit`. Rend l'oid du blob de cette déclaration. Témoin : le git du test suit la réécriture.
 */
export function substituerDeclaration(depot: string, commit: string, contenu: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: depot, encoding: 'utf8' }).trim();
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: depot,
    input: contenu,
    encoding: 'utf8',
  }).trim();
  const sousArbre = git('rev-parse', `${commit}:.aid`);
  expect(git('rev-parse', `${commit}:.aid/ci.json`)).not.toBe(blob);
  exigerObjetLibre(depot, sousArbre);
  reecrireObjetLibre(
    depot,
    sousArbre,
    'tree',
    remplacerOidEntree(octetsObjet(depot, 'tree', sousArbre), 'ci.json', blob),
  );
  expect(git('rev-parse', `${commit}:.aid/ci.json`)).toBe(blob);
  return blob;
}
