import { envSshLecture } from './ssh-lecture.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { SHA_RE } from './instance.js';
import type { ConfigLectureDeclaration } from './lecture-declaration.js';
import {
  MAX_CHEMINS_REVUE,
  MAX_OCTETS_CHEMIN_REVUE,
  validerRevue,
  type RevueVerdict,
} from './verdict-depot-schema.js';

/*
 * La règle de diff « oui humain requis » (77.5.1, D77.5-b, B2, B3, §8 réponse 1, D77.5-m).
 * Le diff se lit dans un dépôt nu propre à la revue, par un fetch partiel sans blobs de main et
 * de la tête : ni checkout, ni hook, ni filtre, configuration système et globale neutralisées,
 * PATH contrôlé, comme `lecture-declaration.ts`. Les seuls blobs lus le sont par `cat-file`,
 * bornés en taille. Aucun contenu de la branche n'est exécuté.
 */

const executer = promisify(execFile);

/** La revue d'une tête : `{ chemins, trop_large, illisible }`, clés exactes. */
export type RevueDepot = RevueVerdict;

/** Le fichier `_revue.json`, à côté de `bilan.json` (D77.5-n, D77.5-q). */
export const SCHEMA_REVUE_DEPOT = 'aid-ci-revue-depot/1';

export interface RevueDepotStockee extends RevueVerdict {
  readonly schema: typeof SCHEMA_REVUE_DEPOT;
  readonly depot: string;
  readonly tete: string;
  readonly main: string;
  readonly empreinte: string;
}

const CHAMPS_REVUE_STOCKEE = [
  'schema',
  'depot',
  'tete',
  'main',
  'empreinte',
  'chemins',
  'trop_large',
  'illisible',
] as const satisfies readonly (keyof RevueDepotStockee)[];

export const REVUE_ILLISIBLE: RevueDepot = Object.freeze({
  chemins: Object.freeze([]) as readonly string[],
  trop_large: false,
  illisible: true,
});

const REVUE_TROP_LARGE: RevueDepot = Object.freeze({
  chemins: Object.freeze([]) as readonly string[],
  trop_large: true,
  illisible: false,
});

/** Accepte un `_revue.json` strictement conforme à `aid-ci-revue-depot/1` et en rend une copie. */
export function validerRevueStockee(entree: unknown): RevueDepotStockee | null {
  if (!entree || typeof entree !== 'object' || Array.isArray(entree)) return null;
  if (
    Reflect.ownKeys(entree).length !== CHAMPS_REVUE_STOCKEE.length ||
    !CHAMPS_REVUE_STOCKEE.every((champ) => Object.hasOwn(entree, champ))
  ) {
    return null;
  }
  const { schema, depot, tete, main, empreinte, chemins, trop_large, illisible } = entree as Record<
    string,
    unknown
  >;
  if (
    schema !== SCHEMA_REVUE_DEPOT ||
    typeof depot !== 'string' ||
    typeof tete !== 'string' ||
    !SHA_RE.test(tete) ||
    typeof main !== 'string' ||
    !SHA_RE.test(main) ||
    typeof empreinte !== 'string' ||
    !SHA_RE.test(empreinte)
  ) {
    return null;
  }
  const revue = validerRevue({ chemins, trop_large, illisible });
  if (!revue) return null;
  return { schema, depot, tete, main, empreinte, ...revue };
}

/** Un blob lu au-delà de cette taille compte comme un changement. */
const TAILLE_MAX_BLOB = 1024 * 1024;
const REF_MAIN = 'refs/aid-ci/revue/main';
const REF_TETE = 'refs/aid-ci/revue/tete';

interface OptionsGit {
  readonly timeout?: number;
  readonly maxBuffer?: number;
}

async function git(
  bare: string,
  config: ConfigLectureDeclaration,
  args: string[],
  signal: AbortSignal | undefined,
  options: OptionsGit = {},
): Promise<Buffer> {
  const { stdout } = await executer('git', args, {
    cwd: bare,
    env: {
      ...envSshLecture(config.idPrive),
      PATH: config.chemin,
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'buffer',
    signal,
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  });
  return stdout;
}

type Git = (args: string[], options?: OptionsGit) => Promise<Buffer>;

/** Comment un chemin du diff entre dans la revue : toujours, ou selon son contenu. */
type Regle = 'toujours' | 'package' | 'ini' | 'pyproject';

/**
 * La liste fermée (D77.5-b, §8 réponse 1). Chaque entrée se reconnaît à son nom de base, à la
 * racine comme dans un sous-dossier, sauf `.aid/ci.json`, chemin exact à la racine.
 */
function regle(chemin: string): Regle | null {
  if (chemin === '.aid/ci.json') return 'toujours';
  const nom = chemin.slice(chemin.lastIndexOf('/') + 1);
  if (nom === 'conftest.py' || nom === 'pytest.ini' || nom === '.npmrc') return 'toujours';
  if (/^(?:playwright|vitest|jest)\.config\./.test(nom)) return 'toujours';
  if (nom === 'package.json') return 'package';
  if (nom === 'tox.ini' || nom === 'setup.cfg') return 'ini';
  if (nom === 'pyproject.toml') return 'pyproject';
  return null;
}

/**
 * Un côté d'un fichier comparé : absent, lu, ou autre (lien, sous-module, trop gros). Un blob lu
 * garde ses octets ; son texte vaut `null` s'il n'est pas de l'UTF-8 strict (D77.5-r).
 */
type Cote =
  | { readonly etat: 'absent' }
  | { readonly etat: 'autre' }
  | { readonly etat: 'texte'; readonly octets: Buffer; readonly texte: string | null };

const ABSENT: Cote = { etat: 'absent' };
const AUTRE: Cote = { etat: 'autre' };
const COUPLES_ADMIS = new Set([
  '100644 blob',
  '100755 blob',
  '120000 blob',
  '160000 commit',
  '040000 tree',
]);

/**
 * Lit un chemin à une révision, par `ls-tree` puis `cat-file`, sans checkout. Toute sortie de
 * forme inattendue (D77.5-s) lève, donc rend la revue illisible.
 */
async function lireCote(g: Git, revision: string, chemin: string): Promise<Cote> {
  const entrees = decouper(
    await g(['--literal-pathspecs', 'ls-tree', '-z', revision, '--', chemin]),
  );
  if (entrees.length === 0) return ABSENT;
  const entree = entrees[0]!;
  const tabulation = entree.indexOf(0x09);
  const lue =
    entrees.length === 1 && tabulation !== -1
      ? /^(\d{6}) ([a-z]+) ([0-9a-f]{40})$/.exec(entree.subarray(0, tabulation).toString('latin1'))
      : null;
  if (!lue || !entree.subarray(tabulation + 1).equals(Buffer.from(chemin, 'utf8'))) {
    throw new Error('Sortie de ls-tree illisible');
  }
  const [, mode, type, oid] = lue as unknown as [string, string, string, string];
  // Seuls les couples mode/type de git sont admis ; tout autre rend la revue illisible (D77.5-z).
  if (!COUPLES_ADMIS.has(`${mode} ${type}`)) throw new Error('Sortie de ls-tree illisible');
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) return AUTRE;
  const annonce = (await g(['cat-file', '-s', oid])).toString('latin1');
  if (!/^\d+\n$/.test(annonce)) throw new Error('Taille de blob illisible');
  const taille = Number(annonce.trim());
  if (!Number.isSafeInteger(taille)) throw new Error('Taille de blob illisible');
  if (taille > TAILLE_MAX_BLOB) return AUTRE;
  const contenu = await g(['cat-file', 'blob', oid], { maxBuffer: TAILLE_MAX_BLOB + 1 });
  if (contenu.length !== taille) throw new Error('Blob incomplet');
  return { etat: 'texte', octets: contenu, texte: decoderStrict(contenu) };
}

/** Le texte UTF-8 strict d'un blob, BOM gardé, ou `null` s'il n'en est pas (D77.5-r). */
function decoderStrict(octets: Buffer): string | null {
  try {
    return UTF8_STRICT.decode(octets);
  } catch {
    return null;
  }
}

/** La valeur JSON de `scripts`, ou `null` si le fichier n'est pas un objet JSON lisible. */
function scripts(cote: Cote): { valeur: unknown } | null {
  if (cote.etat !== 'texte') return { valeur: undefined };
  if (cote.texte === null) return null;
  let lu: unknown;
  try {
    lu = JSON.parse(cote.texte);
  } catch {
    return null;
  }
  if (!lu || typeof lu !== 'object' || Array.isArray(lu)) return null;
  return {
    valeur: Object.hasOwn(lu, 'scripts') ? (lu as { scripts: unknown }).scripts : undefined,
  };
}

/** Une en-tête de section pytest, reconnue largement : mieux vaut une revue de trop. */
const SECTION_PYTEST = /^[\uFEFF \t]*\[[ \t]*(?:pytest|tool:pytest)[ \t]*\]/im;

/**
 * `pyproject.toml` sans analyseur TOML (D77.5-p) : une clé TOML ne nomme `pytest` qu'en l'écrivant
 * en clair ou par un échappement. Le fichier compte comme changé dès que ses deux blobs diffèrent
 * et que l'un des côtés contient `pytest` ou une barre oblique inverse, ou n'est pas de l'UTF-8
 * strict. Faux positifs admis, aucun faux négatif.
 */
function pyprojectChange(avant: Cote, apres: Cote): boolean {
  const octets = (cote: Cote) => (cote.etat === 'texte' ? cote.octets : Buffer.alloc(0));
  if (octets(avant).equals(octets(apres))) return false;
  return [avant, apres].some(
    (cote) =>
      cote.etat === 'texte' &&
      (cote.texte === null || cote.octets.includes('pytest') || cote.octets.includes('\\')),
  );
}

async function changement(
  g: Git,
  regleChemin: Exclude<Regle, 'toujours'>,
  base: string,
  tete: string,
  chemin: string,
): Promise<boolean> {
  const avant = await lireCote(g, base, chemin);
  const apres = await lireCote(g, tete, chemin);
  // Un chemin annoncé par le diff et absent des deux côtés rend la revue illisible (D77.5-z).
  if (avant.etat === 'absent' && apres.etat === 'absent') {
    throw new Error('Chemin du diff absent des deux côtés');
  }
  // Un lien, un sous-module ou un blob trop gros compte comme un changement.
  if (avant.etat === 'autre' || apres.etat === 'autre') return true;
  const texte = (cote: Cote) => (cote.etat === 'texte' ? cote.texte : '');
  switch (regleChemin) {
    case 'package': {
      // Un JSON illisible d'un côté ou de l'autre compte comme un changement.
      const a = scripts(avant);
      const b = scripts(apres);
      return !a || !b || !isDeepStrictEqual(a.valeur, b.valeur);
    }
    case 'ini': {
      // Un blob qui n'est pas de l'UTF-8 strict compte comme un changement (D77.5-r).
      const a = texte(avant);
      const b = texte(apres);
      return a === null || b === null || SECTION_PYTEST.test(a) || SECTION_PYTEST.test(b);
    }
    case 'pyproject':
      return pyprojectChange(avant, apres);
  }
}

/** Les éléments d'une sortie `-z`, en octets ; non vide sans NUL final, elle lève (D77.5-s). */
function decouper(sortie: Buffer): Buffer[] {
  const morceaux: Buffer[] = [];
  let debut = 0;
  for (let fin = sortie.indexOf(0); fin !== -1; fin = sortie.indexOf(0, debut)) {
    morceaux.push(sortie.subarray(debut, fin));
    debut = fin + 1;
  }
  if (debut < sortie.length) throw new Error('Sortie -z incomplète');
  return morceaux;
}

// D77.5-r : le BOM fait partie du nom d'un chemin et du contenu d'un blob, il n'est jamais retiré.
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function calculer(g: Git, main: string, tete: string): Promise<RevueDepot> {
  await g(
    [
      'fetch',
      '--filter=blob:none',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      'origin',
      `+${main}:${REF_MAIN}`,
      `+${tete}:${REF_TETE}`,
    ],
    { timeout: 120_000 },
  );
  const base = (await g(['merge-base', REF_MAIN, REF_TETE])).toString('utf8').trim();
  if (!SHA_RE.test(base)) return REVUE_ILLISIBLE;
  // B2 : renommages coupés, chaque côté d'un renommage est un chemin à part entière.
  const sortie = await g(['diff', '--no-renames', '--name-only', '-z', `${base}..${tete}`], {
    maxBuffer: 64 * 1024 * 1024,
  });

  const touches = new Set<string>();
  for (const octets of decouper(sortie)) {
    let chemin: string;
    try {
      chemin = UTF8_STRICT.decode(octets);
    } catch {
      // Un nom qui n'est pas de l'UTF-8 ne se publie pas fidèlement : s'il relève de la liste,
      // la revue est illisible, jamais vide.
      if (regle(octets.toString('utf8')) !== null) return REVUE_ILLISIBLE;
      continue;
    }
    const regleChemin = regle(chemin);
    if (!regleChemin) continue;
    if (regleChemin !== 'toujours' && !(await changement(g, regleChemin, base, tete, chemin))) {
      continue;
    }
    touches.add(chemin);
    // B3 : jamais de troncature.
    if (touches.size > MAX_CHEMINS_REVUE || octets.length > MAX_OCTETS_CHEMIN_REVUE) {
      return REVUE_TROP_LARGE;
    }
  }
  return validerRevue({ chemins: [...touches].sort(), trop_large: false, illisible: false })!;
}

/**
 * La revue de `tete` contre `main` d'un dépôt : les chemins de la liste fermée touchés entre
 * `merge-base(main, tete)` et `tete`. Ne lève jamais : toute panne (dépôt injoignable, base de
 * fusion ou blob introuvable, git en échec, abandon) rend une revue illisible.
 */
export async function lireRevue(
  config: ConfigLectureDeclaration,
  main: string,
  tete: string,
  signal?: AbortSignal,
): Promise<RevueDepot> {
  if (!SHA_RE.test(main) || !SHA_RE.test(tete)) return copie(REVUE_ILLISIBLE);
  let bare: string | undefined;
  try {
    bare = await mkdtemp(join(resolve(config.travail), 'aid-ci-revue-'));
    const dossier = bare;
    await git(dossier, config, ['init', '--quiet', '--bare'], signal);
    await git(dossier, config, ['config', 'remote.origin.url', config.depot], signal);
    return copie(
      await calculer((args, options) => git(dossier, config, args, signal, options), main, tete),
    );
  } catch {
    return copie(REVUE_ILLISIBLE);
  } finally {
    if (bare) await rm(bare, { recursive: true, force: true }).catch(() => undefined);
  }
}

function copie(revue: RevueDepot): RevueDepot {
  return { chemins: [...revue.chemins], trop_large: revue.trop_large, illisible: revue.illisible };
}
