import { isAbsolute, sep } from 'node:path';
import type { RefusAcceptation } from '../shared/refus-acceptation.js';
import { analyserSource } from './sources.js';

interface EntreeDiff {
  fichier: string;
  mode: string;
  ancienBlob: string;
  blob: string;
}

function lireDiff(diff: string): EntreeDiff[] {
  const champs = diff.split('\0');
  champs.pop();
  const entrees: EntreeDiff[] = [];
  for (let i = 0; i < champs.length; i += 2) {
    const meta = /^:[0-7]{6} ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) [ADMT]$/.exec(champs[i]!);
    const fichier = champs[i + 1];
    if (!meta || !fichier) throw new Error('Diff post-dev illisible');
    entrees.push({ fichier, mode: meta[1]!, ancienBlob: meta[2]!, blob: meta[3]! });
  }
  return entrees;
}

async function lienSortant(
  depot: string,
  fichier: string,
  cible: string,
  lireLien: (fichier: string) => Promise<string | undefined>,
) {
  const position = fichier.split('/').slice(0, -1);
  const segments = (chemin: string) =>
    chemin.split(sep).filter((partie) => partie !== '' && partie !== '.');
  const racine = segments(depot);
  let reste: string[] = [];
  let liensSuivis = 0;
  function suivre(lien: string) {
    const parties = segments(lien);
    if (isAbsolute(lien)) {
      if (!racine.every((partie, i) => partie === parties[i])) return false;
      position.length = 0;
      parties.splice(0, racine.length);
    }
    reste = [...parties, ...reste];
    return true;
  }
  if (!suivre(cible)) return true;
  while (reste.length) {
    const partie = reste.shift()!;
    if (partie === '..') {
      if (position.pop() === undefined) return true;
      continue;
    }
    position.push(partie);
    const intermediaire = await lireLien(position.join('/'));
    if (intermediaire === undefined) continue;
    if (++liensSuivis > 40) return false;
    position.pop();
    if (!suivre(intermediaire)) return true;
  }
  return false;
}

export async function verifierBarrieres({
  depot,
  base,
  tete,
  fichiers,
  chemins,
  lireGit,
}: {
  depot: string;
  base: string;
  tete: string;
  fichiers: readonly string[];
  chemins: readonly string[];
  lireGit: (depot: string, args: string[]) => Promise<string>;
}): Promise<RefusAcceptation | undefined> {
  const diff = lireDiff(
    await lireGit(depot, [
      'diff',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      base,
      tete,
      '--',
    ]),
  );
  const lireBlob = (blob: string) => lireGit(depot, ['cat-file', 'blob', blob]);
  const lireFichier = (fichier: string) => lireBlob(`${tete}:${fichier}`);
  const touches = new Map(diff.map((entree) => [entree.fichier, entree]));
  const prefixes = chemins.map((chemin) => chemin.replace(/\/+$/, '') + '/');

  let liens: Map<string, string> | undefined;
  for (const { fichier, mode, blob } of diff) {
    if (mode !== '120000') continue;
    if (!liens) {
      liens = new Map();
      const arbre = await lireGit(depot, ['ls-tree', '-rz', tete]);
      for (const entree of arbre.split('\0')) {
        const lien = /^120000 blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entree);
        if (lien) liens.set(lien[2]!, lien[1]!);
      }
    }
    const arbreLiens = liens;
    if (
      await lienSortant(depot, fichier, await lireBlob(blob), async (chemin) => {
        const objet = arbreLiens.get(chemin);
        return objet && lireBlob(objet);
      })
    )
      return { raison: 'lien_hors_worktree', fichier };
  }

  for (const fichier of fichiers) {
    const touche = touches.get(fichier);
    if (touche?.mode === '000000') return { raison: 'test_supprime', fichier };
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(fichier) || (touche && !touche.mode.startsWith('100')))
      continue;
    const actuel = analyserSource(await lireFichier(fichier));
    if (actuel.raison) return { raison: actuel.raison, fichier };
    if (touche) {
      const precedent = analyserSource(await lireBlob(touche.ancienBlob));
      if ([...precedent.cas].some(([titre, compte]) => (actuel.cas.get(titre) ?? 0) < compte))
        return { raison: 'test_supprime', fichier };
    }
  }
  const modification = diff.find(
    ({ fichier }) =>
      fichiers.includes(fichier) || prefixes.some((prefixe) => fichier.startsWith(prefixe)),
  );
  if (modification) return { raison: 'tests_modifies', fichier: modification.fichier };
}
