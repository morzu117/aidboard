import { contientCaractereInvisible } from './demande-boucle.js';
import { texteCommandantValide } from './commandant-texte.js';
import type { ConfirmationAvisMesh, ConfirmationMotionAvis } from './avis-mesh-api.js';
import { RAISON_BASELINE_ABSENT } from './avis-mesh-api.js';
import {
  lireParamsEcriture,
  resumeEcriture,
  type Ecriture,
  type ActionEcriture,
} from './ecritures.js';
import { lireParamsEtat, resumeEtat, type ActionEtat, type Etat } from './etats.js';
import { sha256Hex } from './sha256.js';
export interface ParametresActions {
  boucle: {
    topicId: string;
    commande: 'lancer' | 'go' | 'reponse' | 'arreter' | 'valider_decouverte';
    reponse: string | null;
    demande?: string;
  };
  'mesh.commandant.repondre': {
    mesh: string;
    requestId: number;
    type: 'decision';
    digest: string;
    decision: string;
    question: string;
    options: string[];
  };
  'mesh.avis': { params: ConfirmationAvisMesh };
  'mesh.avis.motion': { params: ConfirmationMotionAvis };
  'mesh.avis.baseline-absent': {
    params: { id: string; canal: string; motion: number; raison: string };
  };
  'mesh.etat': Etat;
  'mesh.ecrire': Ecriture;
  merge: {
    topicId: string;
    depot: string;
    pr: number;
    tete: string;
    strategie: 'squash' | 'merge' | 'rebase';
    supprimerBranche: boolean;
    nettoyer: boolean;
    teteNettoyage: string | null;
    daemon?: { boucleId: string; empreinte: string };
  };
  push: { topicId: string; branche: string; tete: string; distante: string | null };
  nettoyage: {
    topicId: string;
    branche: string;
    tete: string | null;
    etat: string;
    nonFusionnes: number | null;
    sale: 'refuser' | 'stash' | 'force';
  };
  'projet.retirer': { workspaceId: string; racine: string };
  appairage: { appairageId: string; nom: string; hIdentite: string | null; sansIdentite: boolean };
  'pda.activer': { appareilId: string; nom: string; empreinte: string };
  'host.option': { option: 'code' | 'push'; actif: boolean };
  reglage: {
    action: 'merge' | 'push' | 'nettoyage' | 'projet.retirer' | 'mesh.ecrire' | 'mesh.etat';
    actif: false;
  };
  desarmement: Record<string, never>;
  essai: Record<string, never>;
}
export type ActionConfirmee = keyof ParametresActions;
export const ACTIONS_MESH: ReadonlySet<string> = new Set([
  'mesh.commandant.repondre',
  'mesh.ecrire',
  'mesh.etat',
  'mesh.avis',
  'mesh.avis.baseline-absent',
  'mesh.avis.motion',
]);
export type ClasseConfirmation = 'toujours' | 'defaut';
export const CLASSE_ACTION = Object.freeze({
  'mesh.commandant.repondre': 'toujours',
  'mesh.avis': 'toujours',
  'mesh.avis.motion': 'toujours',
  'mesh.avis.baseline-absent': 'toujours',
  'mesh.etat': 'toujours',
  'mesh.ecrire': 'toujours',
  merge: 'defaut',
  push: 'defaut',
  nettoyage: 'defaut',
  'projet.retirer': 'defaut',
  appairage: 'toujours',
  'pda.activer': 'toujours',
  'host.option': 'toujours',
  reglage: 'toujours',
  desarmement: 'toujours',
  boucle: 'toujours',
  essai: 'defaut',
} as const satisfies Record<ActionConfirmee, ClasseConfirmation>);

export type ParamsAction = {
  [A in ActionConfirmee]: { action: A; params: ParametresActions[A] };
}[ActionConfirmee];
export type CorpsDemandeV2 = {
  [A in ActionConfirmee]: {
    v: 2;
    id: string;
    action: A;
    classe: (typeof CLASSE_ACTION)[A];
    params: ParametresActions[A];
    resume: string;
    numero: (typeof CLASSE_ACTION)[A] extends 'toujours' ? null : string;
    echeance: number;
    emise: number;
  };
}[ActionConfirmee];

type Validation = (valeur: unknown) => boolean;
// C0, C1, séparateurs de ligne et marques de direction sont interdits à l'affichage.
// eslint-disable-next-line no-control-regex -- Le schéma refuse explicitement les contrôles C0.
const interdits = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const texte =
  (maximum: number): Validation =>
  (v) =>
    typeof v === 'string' && Array.from(v).length <= maximum && !interdits.test(v);
const motif =
  (expression: RegExp): Validation =>
  (v) =>
    typeof v === 'string' && expression.exec(v)?.[0] === v;
const identifiant = motif(/^[A-Za-z0-9_-]{1,64}$/);
const tete = motif(/^[a-f0-9]{40}$/);
const nullable =
  (valider: Validation): Validation =>
  (v) =>
    v === null || valider(v);
const booleen: Validation = (v) => typeof v === 'boolean';
const choix =
  (...valeurs: unknown[]): Validation =>
  (v) =>
    valeurs.includes(v);
const branche: Validation = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  texte(200)(v) &&
  !/\s/u.test(v) &&
  !v.includes('..') &&
  !/^[-/]/.test(v);
const schemas: Record<ActionConfirmee, Record<string, Validation>> = {
  'mesh.commandant.repondre': {
    mesh: motif(/^[a-z0-9][a-z0-9-]{0,62}$/),
    requestId: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
    type: choix('decision'),
    digest: motif(/^[a-f0-9]{64}$/),
    decision: (v) => texteCommandantValide(v, 1000) && v.length > 0,
    question: (v) => texteCommandantValide(v, 360),
    options: (v) =>
      Array.isArray(v) && v.length <= 6 && v.every((o) => texteCommandantValide(o, 40)),
  },
  'mesh.avis': {
    params: (v) => {
      const p = v as ConfirmationAvisMesh | null;
      return (
        !!p &&
        typeof p.id === 'string' &&
        typeof p.nom === 'string' &&
        p.nom.length <= 80 &&
        Number.isSafeInteger(p.carte) &&
        p.carte > 0 &&
        typeof p.texte === 'string' &&
        Array.from(p.texte).length <= 8100 &&
        Array.isArray(p.sieges) &&
        !!p.echeances &&
        typeof p.echeances.positions === 'string' &&
        typeof p.echeances.rebuttal === 'string' &&
        typeof p.echeances.vote === 'string'
      );
    },
  },
  'mesh.avis.motion': {
    params: (v) => {
      const p = v as ConfirmationMotionAvis | null;
      return (
        !!p &&
        typeof p.id === 'string' &&
        typeof p.canal === 'string' &&
        typeof p.texte === 'string' &&
        !!p.echeances &&
        ['positions', 'rebuttal', 'vote'].every(
          (t) => typeof p.echeances[t as keyof typeof p.echeances] === 'string',
        )
      );
    },
  },
  'mesh.avis.baseline-absent': {
    params: (v) => {
      const p = v as { id?: unknown; canal?: unknown; motion?: unknown; raison?: unknown } | null;
      return (
        !!p &&
        typeof p.id === 'string' &&
        typeof p.canal === 'string' &&
        Number.isSafeInteger(p.motion) &&
        p.raison === RAISON_BASELINE_ABSENT
      );
    },
  },
  'mesh.etat': {
    action: choix('obligation.prendre', 'obligation.refuser', 'obligation.clore', 'carte.deplacer'),
    params: () => true,
  },
  'mesh.ecrire': {
    action: choix('carte.creer', 'carte.note', 'dm.envoyer', 'canal.poster'),
    params: () => true,
  },
  merge: {
    topicId: identifiant,
    depot: (v) =>
      typeof v === 'string' && v.length <= 100 && motif(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)(v),
    pr: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1e9,
    tete,
    strategie: choix('squash', 'merge', 'rebase'),
    supprimerBranche: booleen,
    nettoyer: booleen,
    teteNettoyage: nullable(tete),
  },
  push: { topicId: identifiant, branche, tete, distante: nullable(tete) },
  nettoyage: {
    topicId: identifiant,
    branche,
    tete: nullable(tete),
    etat: texte(60),
    nonFusionnes: nullable(
      (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e6,
    ),
    sale: choix('refuser', 'stash', 'force'),
  },
  'projet.retirer': { workspaceId: identifiant, racine: texte(1024) },
  appairage: {
    appairageId: identifiant,
    nom: (v) => texte(40)(v) && typeof v === 'string' && !/[<>]/.test(v),
    hIdentite: nullable(motif(/^[A-Za-z0-9_-]{43}$/)),
    sansIdentite: booleen,
  },
  'pda.activer': {
    appareilId: identifiant,
    nom: (v) => texte(40)(v) && typeof v === 'string' && !/[<>]/.test(v),
    empreinte: motif(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/),
  },
  'host.option': { option: choix('code', 'push'), actif: booleen },
  reglage: {
    action: choix('merge', 'push', 'nettoyage', 'projet.retirer', 'mesh.ecrire', 'mesh.etat'),
    actif: choix(false),
  },
  desarmement: {},
  boucle: {
    topicId: identifiant,
    commande: choix('lancer', 'go', 'reponse', 'arreter', 'valider_decouverte'),
    reponse: nullable(texte(4096)),
  },
  essai: {},
};

export function validerParamsAction(action: ActionConfirmee, params: unknown): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const schema = schemas[action];
  let p = params as Record<string, unknown>;
  if (action === 'boucle' && Object.hasOwn(p, 'demande')) {
    const { demande, ...base } = p;
    if (
      base.commande !== 'lancer' ||
      typeof demande !== 'string' ||
      !demande ||
      contientCaractereInvisible(demande) ||
      demande.trim() !== demande ||
      [...demande].length > 4000
    )
      return false;
    p = base;
  }
  if (action === 'merge' && Object.hasOwn(p, 'daemon')) {
    const { daemon, ...humain } = p;
    const d = daemon as Record<string, unknown> | null;
    return (
      !!d &&
      typeof d === 'object' &&
      Object.keys(d).length === 2 &&
      identifiant(d.boucleId) &&
      motif(/^[a-f0-9]{64}$/)(d.empreinte) &&
      (p.strategie === 'merge' || p.strategie === 'squash') &&
      p.supprimerBranche === false &&
      p.nettoyer === false &&
      validerParamsAction('merge', humain)
    );
  }
  return (
    (action !== 'mesh.etat' || lireParamsEtat(p.action as ActionEtat, p.params).ok) &&
    (action !== 'mesh.ecrire' || lireParamsEcriture(p.action as ActionEcriture, p.params, '').ok) &&
    (action !== 'merge' || p.nettoyer === true || p.teteNettoyage === null) &&
    (action !== 'mesh.commandant.repondre' ||
      (Array.isArray(p.options) &&
        (p.options.length > 0
          ? p.options.includes(p.decision)
          : typeof p.decision === 'string' && p.decision.trim().length > 0))) &&
    Object.keys(p).length === Object.keys(schema).length &&
    Object.entries(schema).every(([cle, valider]) => Object.hasOwn(p, cle) && valider(p[cle]))
  );
}

export function resumeAction<A extends ActionConfirmee>(
  action: A,
  params: ParametresActions[A],
): string;
export function resumeAction(
  action: ActionConfirmee,
  params: ParametresActions[ActionConfirmee],
): string {
  if (!Object.hasOwn(CLASSE_ACTION, action) || !validerParamsAction(action, params))
    throw new Error('Paramètres invalides');
  const p = { action, params } as ParamsAction;
  let resume: string;
  switch (p.action) {
    case 'mesh.commandant.repondre':
      resume = `Demande #${p.params.requestId} : ${[...p.params.decision].slice(0, 100).join('')}${[...p.params.decision].length > 100 ? '…' : ''}`;
      break;
    case 'mesh.avis':
      resume = `Ouvrir ${p.params.params.nom}, carte ${p.params.params.carte}`;
      break;
    case 'mesh.avis.motion':
      resume = `Ouvrir la motion : ${p.params.params.canal}`;
      break;
    case 'mesh.avis.baseline-absent':
      resume = `Déclarer le baseline absent : ${p.params.params.canal}`;
      break;
    case 'mesh.etat':
      resume = resumeEtat(p.params.action, p.params.params);
      break;
    case 'mesh.ecrire':
      resume = resumeEcriture(p.params.action, p.params.params);
      break;
    case 'merge':
      resume = `Merge de ${p.params.depot}#${p.params.pr} (${p.params.tete.slice(0, 7)}), ${p.params.strategie}, branche supprimée ${p.params.supprimerBranche ? 'oui' : 'non'}${p.params.nettoyer ? ', puis nettoyage' : ''}`;
      break;
    case 'push':
      resume = `Push de ${p.params.branche} (${p.params.tete.slice(0, 7)})`;
      break;
    case 'nettoyage':
      resume = `Nettoyage du sujet ${p.params.branche}${p.params.nonFusionnes ? `, ${p.params.nonFusionnes} commits non fusionnés perdus` : ''}${p.params.sale === 'stash' ? ', modifications locales mises de côté' : p.params.sale === 'force' ? ', modifications locales perdues' : ''}`;
      break;
    case 'projet.retirer': {
      const nom = p.params.racine.replace(/\/+$/, '').split('/').at(-1) ?? '';
      if (!texte(60)(nom)) throw new Error('Nom trop long');
      resume = `Retrait du projet ${nom}`;
      break;
    }
    case 'appairage':
      resume = `Approuver l'appareil ${p.params.nom}`;
      break;
    case 'pda.activer':
      resume = `Activer le PDA ${p.params.nom}, empreinte ${p.params.empreinte}`;
      break;
    case 'host.option':
      resume =
        p.params.option === 'code'
          ? 'Montrer le code aux appareils'
          : 'Notifications push sur les appareils';
      break;
    case 'reglage':
      resume = `Confirmations : ${p.params.action} coupée`;
      break;
    case 'essai':
      resume = "Demande d'essai";
      break;
    case 'boucle':
      resume = `Boucle du sujet ${p.params.topicId} : ${p.params.commande}`;
      if (p.params.demande !== undefined) {
        const empreinte = sha256Hex(p.params.demande).slice(0, 8);
        const prefixe = `${resume} — demande ${empreinte} « `;
        const suffixe = ' »';
        const place = 160 - [...prefixe].length - suffixe.length;
        const extrait = [...p.params.demande.replace(/\r\n|[\r\n\u2028\u2029]/gu, ' ')];
        resume =
          prefixe +
          (extrait.length > place ? extrait.slice(0, place - 1).join('') + '…' : extrait.join('')) +
          suffixe;
      }
      break;
    case 'desarmement':
      resume = 'Désarmer les confirmations';
      break;
  }
  if (Array.from(resume).length > 160) throw new Error('Résumé trop long');
  return resume;
}
