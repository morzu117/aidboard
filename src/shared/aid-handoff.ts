export const SCHEMA_HANDOFF = 'aid-handoff/1';
export const OUTCOMES = ['pass', 'fail', 'cannot_evaluate', 'skipped'] as const;
export const CATEGORIES_ARRET = ['test_faux', 'conception', 'perimetre', 'environnement'] as const;
export const ETATS_POINT = ['couvert', 'non_testable'] as const;

const TAILLE_MAX_PAGE = 256 * 1024;
const CLES_INTERDITES = new Set(['__proto__', 'constructor', 'prototype']);

interface EcartHandoff {
  point: string;
  description: string;
  justification: string;
}

interface ArretHandoff {
  categorie: (typeof CATEGORIES_ARRET)[number];
  question: string;
}

type PointHandoff = { point: string } & (
  { etat: 'couvert'; raison?: string } | { etat: 'non_testable'; raison: string }
);

export type AidHandoff = {
  schema: typeof SCHEMA_HANDOFF;
  ecarts?: EcartHandoff[];
  laisse_de_cote?: string[];
  raisonnement?: string;
  points?: PointHandoff[];
} & (
  | { outcome: 'fail'; arret: ArretHandoff }
  | { outcome: Exclude<(typeof OUTCOMES)[number], 'fail'>; arret?: ArretHandoff }
);

export type RefusSchema = { ok: false; raison: string };
export type ResultatHandoff = { ok: true; handoff: AidHandoff } | RefusSchema;

export function tailleAdmise(texte: string): boolean {
  return texte.length <= TAILLE_MAX_PAGE && Buffer.byteLength(texte) <= TAILLE_MAX_PAGE;
}

export function extraireBloc(texte: string, balise: string): string | undefined {
  let cloture: string | undefined;
  let debut: number | undefined;
  let bloc: string | undefined;

  for (const ligne of texte.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm)) {
    const [bordure, marque = '', suffixe = ''] = ligne;
    if (cloture) {
      if (!marque.startsWith(cloture) || suffixe.trim()) continue;
      if (debut !== undefined) {
        bloc = texte.slice(debut, ligne.index);
        debut = undefined;
      }
      cloture = undefined;
      continue;
    }
    if (marque.startsWith('`') && suffixe.includes('`')) continue;
    cloture = marque;
    if (marque.startsWith('`') && suffixe.trim() === balise) {
      if (bloc !== undefined) return undefined;
      debut = ligne.index + bordure.length;
    }
  }
  return cloture === undefined ? bloc : undefined;
}

export function estObjet(valeur: unknown): valeur is Record<string, unknown> {
  if (typeof valeur !== 'object' || valeur === null) return false;
  const prototype: unknown = Object.getPrototypeOf(valeur);
  return prototype === Object.prototype || prototype === null;
}

export function clesAdmises(objet: Record<string, unknown>, cles: readonly string[]): boolean {
  return Object.keys(objet).every((cle) => cles.includes(cle));
}

function cleInterdite(cle: string): boolean {
  return CLES_INTERDITES.has(cle);
}

export function estJson(valeur: unknown, ancetres = new Set<object>()): boolean {
  if (valeur === null || typeof valeur === 'string' || typeof valeur === 'boolean') return true;
  if (typeof valeur === 'number') return Number.isFinite(valeur);
  if (!estObjet(valeur) && !Array.isArray(valeur)) return false;
  if (ancetres.has(valeur)) return false;

  ancetres.add(valeur);
  const entrees = Object.entries(valeur);
  const valide =
    (!Array.isArray(valeur) ||
      (entrees.length === valeur.length &&
        entrees.every(([cle], index) => cle === String(index)))) &&
    entrees.every(([cle, enfant]) => !cleInterdite(cle) && estJson(enfant, ancetres));
  ancetres.delete(valeur);
  return valide;
}

export function appartient<T extends string>(valeur: unknown, choix: readonly T[]): valeur is T {
  return choix.some((element) => element === valeur);
}

export function lireJson(texte: string): unknown {
  return JSON.parse(texte, (cle, valeur: unknown) => {
    if (cleInterdite(cle)) throw new Error('Clé interdite');
    return valeur;
  });
}

function estEcart(valeur: unknown): valeur is EcartHandoff {
  return (
    estObjet(valeur) &&
    clesAdmises(valeur, ['point', 'description', 'justification']) &&
    typeof valeur.point === 'string' &&
    typeof valeur.description === 'string' &&
    typeof valeur.justification === 'string'
  );
}

function estArret(valeur: unknown): valeur is ArretHandoff {
  return (
    estObjet(valeur) &&
    clesAdmises(valeur, ['categorie', 'question']) &&
    appartient(valeur.categorie, CATEGORIES_ARRET) &&
    typeof valeur.question === 'string'
  );
}

function estPoint(valeur: unknown): valeur is PointHandoff {
  return (
    estObjet(valeur) &&
    clesAdmises(valeur, ['point', 'etat', 'raison']) &&
    typeof valeur.point === 'string' &&
    appartient(valeur.etat, ETATS_POINT) &&
    (typeof valeur.raison === 'string' ||
      (valeur.etat === 'couvert' && valeur.raison === undefined))
  );
}

function validerHandoff(donnees: unknown): ResultatHandoff {
  if (
    !estObjet(donnees) ||
    !clesAdmises(donnees, [
      'outcome',
      'ecarts',
      'laisse_de_cote',
      'arret',
      'raisonnement',
      'points',
    ])
  ) {
    return { ok: false, raison: 'Champs du handoff invalides' };
  }
  const { outcome, ecarts, laisse_de_cote, arret, raisonnement, points } = donnees;
  if (
    !appartient(outcome, OUTCOMES) ||
    (ecarts !== undefined && !(Array.isArray(ecarts) && ecarts.every(estEcart))) ||
    (laisse_de_cote !== undefined &&
      !(
        Array.isArray(laisse_de_cote) && laisse_de_cote.every((texte) => typeof texte === 'string')
      )) ||
    (arret === undefined ? outcome === 'fail' : !estArret(arret)) ||
    (raisonnement !== undefined && typeof raisonnement !== 'string') ||
    (points !== undefined && !(Array.isArray(points) && points.every(estPoint)))
  ) {
    return { ok: false, raison: 'Valeurs du handoff invalides' };
  }
  if (!estJson(donnees)) return { ok: false, raison: 'Données JSON du handoff invalides' };
  const handoff = { schema: SCHEMA_HANDOFF, ...donnees } as AidHandoff;
  if (!tailleAdmise(JSON.stringify(handoff))) {
    return { ok: false, raison: 'Handoff trop volumineux' };
  }
  return { ok: true, handoff };
}

export function construireHandoff(donnees: unknown): ResultatHandoff {
  try {
    return validerHandoff(donnees);
  } catch {
    return { ok: false, raison: 'Données JSON du handoff invalides' };
  }
}

export function lireHandoff(page: string): ResultatHandoff {
  if (!tailleAdmise(page)) return { ok: false, raison: 'Page de handoff trop volumineuse' };

  const bloc = extraireBloc(page, 'json');
  if (bloc === undefined) return { ok: false, raison: 'Un seul bloc JSON de handoff est attendu' };

  let donnees: unknown;
  try {
    donnees = lireJson(bloc);
  } catch {
    return { ok: false, raison: 'JSON de handoff invalide' };
  }
  if (!estObjet(donnees) || donnees.schema !== SCHEMA_HANDOFF) {
    return { ok: false, raison: 'Schéma de handoff invalide' };
  }
  const champs = { ...donnees };
  delete champs.schema;
  return construireHandoff(champs);
}
