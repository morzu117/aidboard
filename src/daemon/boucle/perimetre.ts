import { posix } from 'node:path';

type RaisonPerimetre =
  'perimetre_absent' | 'perimetre_malforme' | 'perimetre_vide' | 'perimetre_trop_large';

type ResultatPerimetre = { ok: true; motifs: string[] } | { ok: false; raison: RaisonPerimetre };

function normaliser(chemin: string) {
  return posix.normalize(chemin).replace(/\/$/, '');
}

export function lirePerimetre(plan: string): ResultatPerimetre {
  const ouvertures = [...plan.matchAll(/^[ \t]*```perimetre[ \t]*\r?$/gm)];
  if (ouvertures.length === 0) return { ok: false, raison: 'perimetre_absent' };
  const bloc = /^[ \t]*```perimetre[ \t]*\r?\n([\s\S]*?)\n[ \t]*```[ \t]*(?:\r?\n\s*)?$/.exec(
    plan.slice(ouvertures[0]!.index),
  );
  if (ouvertures.length !== 1 || !bloc) return { ok: false, raison: 'perimetre_malforme' };

  let motifs: unknown;
  try {
    motifs = JSON.parse(bloc[1]!);
  } catch {
    return { ok: false, raison: 'perimetre_malforme' };
  }

  return verifierMotifs(motifs);
}

export function verifierMotifs(motifs: unknown): ResultatPerimetre {
  if (!Array.isArray(motifs)) return { ok: false, raison: 'perimetre_malforme' };
  if (motifs.length === 0) return { ok: false, raison: 'perimetre_vide' };
  if (motifs.some((motif) => typeof motif !== 'string' || !motif.trim() || motif.includes('\0')))
    return { ok: false, raison: 'perimetre_malforme' };

  const normalises = motifs.map(normaliser);
  if (normalises.some((motif) => !motif || motif === '.' || /^\*+(?:\/\*+)*$/.test(motif)))
    return { ok: false, raison: 'perimetre_trop_large' };
  if (motifs.some((motif) => posix.isAbsolute(motif) || motif.split('/').includes('..')))
    return { ok: false, raison: 'perimetre_malforme' };

  return { ok: true, motifs };
}

const caracteresGit: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '"': '"',
  '\\': '\\',
};

function lireCheminGit(chemin: string) {
  if (!chemin.startsWith('"') || !chemin.endsWith('"')) return chemin;
  // Git encode les octets non ASCII en octal et échappe les séparateurs.
  return chemin.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\([abfnrtv"\\])/g, (suite, caractere) =>
    caractere
      ? caracteresGit[caractere]!
      : Buffer.from(
          suite
            .slice(1)
            .split('\\')
            .map((octet) => parseInt(octet, 8)),
        ).toString('utf8'),
  );
}

export function couvrirDiff(
  diff: string,
  perimetre: readonly string[],
  cheminsAcceptation: readonly string[],
): string[] {
  const motifs = perimetre.map(normaliser);
  const prefixes = cheminsAcceptation.map((chemin) => chemin.replace(/\/+$/, '') + '/');
  return diff
    .split('\n')
    .flatMap((ligne) => ligne.split('\t').slice(1))
    .map(lireCheminGit)
    .filter(
      (chemin) =>
        !prefixes.some((prefixe) => chemin.startsWith(prefixe)) &&
        !motifs.some((motif) => posix.matchesGlob(chemin, motif)),
    );
}
