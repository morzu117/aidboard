export const CHEMIN_DECLARATION = '.aid/ci.json';
export const TAILLE_MAX_DECLARATION = 65536;

export const IMAGES_DECLARABLES = [
  'node20',
  'node22',
  'node24',
  'node22-uv-playwright',
  'python3.10',
  'python3.11',
  'python3.12',
  'python3.13',
  'python3.14',
] as const;

const IMAGES_DECLARABLES_ENSEMBLE: ReadonlySet<string> = new Set(IMAGES_DECLARABLES);

export type ImageDeclarable = (typeof IMAGES_DECLARABLES)[number];

export interface JobDeclare {
  readonly nom: string;
  readonly image: ImageDeclarable;
  readonly etapes: readonly string[];
  readonly delaiMinutes: number;
}

export interface Declaration {
  readonly schema: 'aid-ci-declaration/1';
  readonly jobs: readonly JobDeclare[];
}

export type ResultatDeclaration =
  { readonly declaration: Declaration } | { readonly raison: string };

const CHAMPS_DECLARATION = ['schema', 'jobs'] as const;
const CHAMPS_JOB = ['nom', 'image', 'etapes', 'delaiMinutes'] as const;

const NOM_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** `bilan.json` porte le bilan de tête : un job de ce nom écraserait sa propre preuve. */
const NOM_JOB_RESERVE = 'bilan';

const NOM_LONGUEUR_MAX = 32;
const JOBS_MIN = 1;
const JOBS_MAX = 12;
const ETAPES_MIN = 1;
const ETAPES_MAX = 32;
const ETAPE_LONGUEUR_MAX = 2000;
const DELAI_MIN = 1;
const DELAI_MAX = 60;

function contientCaractereControle(texte: string): boolean {
  return [...texte].some((caractere) => {
    const code = caractere.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function estObjet(valeur: unknown): valeur is Record<string, unknown> {
  return typeof valeur === 'object' && valeur !== null && !Array.isArray(valeur);
}

function clesExactes(objet: Record<string, unknown>, attendues: readonly string[]): boolean {
  return (
    Object.keys(objet).length === attendues.length &&
    attendues.every((cle) => Object.hasOwn(objet, cle))
  );
}

function validerJob(brut: unknown, nomsVus: Set<string>): JobDeclare | { raison: string } {
  if (!estObjet(brut) || !clesExactes(brut, CHAMPS_JOB)) {
    return { raison: 'Un job de la déclaration a des champs invalides.' };
  }
  const { nom, image, etapes, delaiMinutes } = brut;

  if (
    typeof nom !== 'string' ||
    nom.length > NOM_LONGUEUR_MAX ||
    !NOM_RE.test(nom) ||
    nomsVus.has(nom)
  ) {
    return { raison: 'Le nom d’un job de la déclaration est invalide.' };
  }

  if (nom === NOM_JOB_RESERVE) {
    return { raison: 'Le nom de job « bilan » est réservé au bilan de tête.' };
  }

  if (typeof image !== 'string' || !IMAGES_DECLARABLES_ENSEMBLE.has(image)) {
    return { raison: 'L’image d’un job de la déclaration n’est pas dans la liste fermée.' };
  }

  if (!Array.isArray(etapes) || etapes.length < ETAPES_MIN || etapes.length > ETAPES_MAX) {
    return { raison: 'Les étapes d’un job de la déclaration sont invalides.' };
  }
  for (const etape of etapes) {
    if (
      typeof etape !== 'string' ||
      etape.length < 1 ||
      etape.length > ETAPE_LONGUEUR_MAX ||
      contientCaractereControle(etape)
    ) {
      return { raison: 'Une étape d’un job de la déclaration est invalide.' };
    }
  }

  if (
    typeof delaiMinutes !== 'number' ||
    !Number.isInteger(delaiMinutes) ||
    delaiMinutes < DELAI_MIN ||
    delaiMinutes > DELAI_MAX
  ) {
    return { raison: 'Le délai d’un job de la déclaration est invalide.' };
  }

  nomsVus.add(nom);
  return Object.freeze({
    nom,
    image: image as ImageDeclarable,
    etapes: Object.freeze([...etapes]),
    delaiMinutes,
  });
}

export function validerDeclaration(entree: unknown): ResultatDeclaration {
  if (!estObjet(entree) || !clesExactes(entree, CHAMPS_DECLARATION)) {
    return {
      raison: 'La déclaration doit être un objet avec uniquement les champs schema et jobs.',
    };
  }

  const { schema, jobs } = entree;
  if (schema !== 'aid-ci-declaration/1') {
    return { raison: 'Le schéma de la déclaration est inconnu.' };
  }

  if (!Array.isArray(jobs) || jobs.length < JOBS_MIN || jobs.length > JOBS_MAX) {
    return { raison: 'Le nombre de jobs de la déclaration est hors limites.' };
  }

  const nomsVus = new Set<string>();
  const jobsValides: JobDeclare[] = [];
  for (const brut of jobs) {
    const resultat = validerJob(brut, nomsVus);
    if ('raison' in resultat) return resultat;
    jobsValides.push(resultat);
  }

  return {
    declaration: Object.freeze({
      schema: 'aid-ci-declaration/1',
      jobs: Object.freeze(jobsValides),
    }),
  };
}

export function analyserDeclaration(texte: string): ResultatDeclaration {
  if (Buffer.byteLength(texte, 'utf8') > TAILLE_MAX_DECLARATION) {
    return { raison: 'Le texte de la déclaration dépasse la taille maximale autorisée.' };
  }

  let entree: unknown;
  try {
    entree = JSON.parse(texte);
  } catch {
    return { raison: 'Le texte de la déclaration n’est pas un JSON valide.' };
  }

  return validerDeclaration(entree);
}
