import {
  OUTCOMES,
  appartient,
  estJson,
  clesAdmises,
  estObjet,
  extraireBloc,
  lireJson,
  tailleAdmise,
  type RefusSchema,
} from './aid-handoff.js';

export const SCHEMA_PASSAGE = 'aid-passage/1';
export const ACTIONS_PASSAGE = [
  'aid.decouverte.rendre',
  'aid.plan.rendre',
  'aid.acceptation.livrer',
  'aid.acceptation.arreter',
  'aid.dev.livrer',
  'aid.dev.arreter',
  'aid.gate.rendre',
  'aid.revue.rendre',
  'aid.triage.router',
  'aid.merge.fusionner',
  'aid.boucle.escalader',
] as const;
export const ETAPES_PASSAGE = [
  'decouverte',
  'plan',
  'acceptation',
  'dev',
  'gate',
  'revue',
  'triage',
  'merge',
  'escalade',
] as const;
export const TYPES_ARTEFACT = ['page', 'commit', 'diff', 'rapport_gate', 'preuve'] as const;

type ValeurJson = null | boolean | number | string | ValeurJson[] | ObjetJson;
interface ObjetJson {
  [cle: string]: ValeurJson;
}

interface ArtefactPassage {
  type: (typeof TYPES_ARTEFACT)[number];
  ref: string;
  revision?: number;
}

export interface AidPassage {
  schema: typeof SCHEMA_PASSAGE;
  id: string;
  action: (typeof ACTIONS_PASSAGE)[number];
  tache: string;
  etape: (typeof ETAPES_PASSAGE)[number];
  tentative: number;
  outcome: (typeof OUTCOMES)[number];
  tete: string;
  evidence: string;
  artefacts: ArtefactPassage[];
  aid: ObjetJson;
}

export type ResultatPassage = { ok: true; passage: AidPassage } | RefusSchema;

const CHAMPS_PASSAGE = [
  'id',
  'action',
  'tache',
  'etape',
  'tentative',
  'outcome',
  'tete',
  'evidence',
  'artefacts',
  'aid',
];
const UUID_CANONIQUE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function estEntierPositif(valeur: unknown): valeur is number {
  return typeof valeur === 'number' && Number.isSafeInteger(valeur) && valeur > 0;
}

function estArtefact(valeur: unknown): valeur is ArtefactPassage {
  return (
    estObjet(valeur) &&
    clesAdmises(valeur, ['type', 'ref', 'revision']) &&
    appartient(valeur.type, TYPES_ARTEFACT) &&
    typeof valeur.ref === 'string' &&
    valeur.ref.trim().length > 0 &&
    (valeur.revision === undefined || estEntierPositif(valeur.revision))
  );
}

const JETONS_TETE = {
  'aid.dev.livrer': 'built-head',
  'aid.acceptation.livrer': 'built-head',
  'aid.gate.rendre': 'validated-head',
  'aid.revue.rendre': 'validated-head',
} satisfies Partial<Record<AidPassage['action'], string>>;

function validerPassage(donnees: unknown): ResultatPassage {
  if (!estObjet(donnees) || !clesAdmises(donnees, CHAMPS_PASSAGE)) {
    return { ok: false, raison: 'Champs du passage invalides' };
  }
  const { id, action, tache, etape, tentative, outcome, tete, evidence, artefacts, aid } = donnees;
  if (
    typeof id !== 'string' ||
    id.length !== 36 ||
    !UUID_CANONIQUE.test(id) ||
    !appartient(action, ACTIONS_PASSAGE) ||
    typeof tache !== 'string' ||
    !/^[^/\s]+\/[^/\s]+$/.test(tache) ||
    !appartient(etape, ETAPES_PASSAGE) ||
    !action.startsWith(`aid.${etape === 'escalade' ? 'boucle' : etape}.`) ||
    !estEntierPositif(tentative) ||
    !appartient(outcome, OUTCOMES) ||
    typeof tete !== 'string' ||
    tete.length !== 40 ||
    !/^[a-f0-9]{40}$/.test(tete) ||
    typeof evidence !== 'string' ||
    [...evidence].length > 4000 ||
    !Array.isArray(artefacts) ||
    !artefacts.every(estArtefact) ||
    !estObjet(aid)
  ) {
    return { ok: false, raison: 'Valeurs du passage invalides' };
  }

  const jeton: string | undefined = (JETONS_TETE as Partial<Record<typeof action, string>>)[action];
  if (jeton && !new RegExp(`(?<![\\w-])${jeton}=${tete}(?![\\w-])`).test(evidence)) {
    return { ok: false, raison: 'Jeton de tête absent ou différent de la tête du passage' };
  }

  if (!estJson(donnees)) return { ok: false, raison: 'Données JSON du passage invalides' };
  const passage = { schema: SCHEMA_PASSAGE, ...donnees } as AidPassage;
  if (!tailleAdmise(JSON.stringify(passage))) {
    return { ok: false, raison: 'Passage trop volumineux' };
  }
  return { ok: true, passage };
}

export function construirePassage(donnees: unknown): ResultatPassage {
  try {
    return validerPassage(donnees);
  } catch {
    return { ok: false, raison: 'Données JSON du passage invalides' };
  }
}

export function lirePassage(texte: string): ResultatPassage {
  if (!tailleAdmise(texte)) return { ok: false, raison: 'Texte du passage trop volumineux' };

  let donnees: unknown;
  try {
    donnees = lireJson(extraireBloc(texte, SCHEMA_PASSAGE) ?? texte);
  } catch {
    return { ok: false, raison: 'JSON de passage invalide' };
  }
  if (!estObjet(donnees) || donnees.schema !== SCHEMA_PASSAGE) {
    return { ok: false, raison: 'Schéma de passage invalide' };
  }
  const champs = { ...donnees };
  delete champs.schema;
  return construirePassage(champs);
}
