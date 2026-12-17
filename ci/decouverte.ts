import { SHA_RE } from './instance.js';

export interface Tete {
  readonly pr: number;
  readonly sha: string;
}

function brancheValide(nom: string): boolean {
  if (!nom || nom.endsWith('.') || nom.includes('..') || nom.includes('@{')) return false;
  if (
    /[\s~^:?*[\\]/u.test(nom) ||
    [...nom].some((caractere) => {
      const code = caractere.charCodeAt(0);
      return code < 32 || code === 127;
    })
  )
    return false;
  return nom
    .split('/')
    .every((partie) => partie && !partie.startsWith('.') && !partie.endsWith('.lock'));
}

export function tetesAJuger(sortie: string): Tete[] {
  const branches = new Set<string>();
  const tetes: Tete[] = [];
  for (const ligne of sortie.split('\n')) {
    const [sha, ref, surplus] = ligne.split('\t');
    if (!sha || !SHA_RE.test(sha) || !ref || surplus !== undefined) continue;
    if (ref.startsWith('refs/heads/') && brancheValide(ref.slice('refs/heads/'.length))) {
      branches.add(sha);
    }
    const correspondance = /^refs\/pull\/([1-9][0-9]*)\/head$/.exec(ref);
    if (!correspondance) continue;
    const pr = Number(correspondance[1]);
    if (Number.isSafeInteger(pr)) tetes.push({ pr, sha });
  }
  return tetes.filter(({ sha }) => branches.has(sha)).sort((a, b) => a.pr - b.pr);
}

export interface BrancheDepot {
  readonly branche: string;
  readonly sha: string;
}

export function tetesDepot(
  sortie: string,
  prefixe: string,
): { main: string | null; branches: BrancheDepot[] } {
  let main: string | null = null;
  const branches: BrancheDepot[] = [];
  for (const ligne of sortie.split('\n')) {
    const [sha, ref, surplus] = ligne.split('\t');
    if (!sha || !SHA_RE.test(sha) || !ref || surplus !== undefined) continue;
    if (!ref.startsWith('refs/heads/')) continue;
    const nom = ref.slice('refs/heads/'.length);
    if (nom === 'main') {
      main = sha;
      continue;
    }
    if (nom.startsWith(prefixe) && nom !== prefixe && brancheValide(nom)) {
      branches.push({ branche: nom, sha });
    }
  }
  return {
    main,
    branches: branches.sort((a, b) => (a.branche < b.branche ? -1 : a.branche > b.branche ? 1 : 0)),
  };
}
