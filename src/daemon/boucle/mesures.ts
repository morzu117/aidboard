import type { ConversationEvent, UsageTour } from '../../shared/conversation.js';
import type { Tentative } from './etat.js';

type Compteur = { somme: number | null; inconnues: number };
type Jetons = Record<keyof UsageTour, Compteur | null>;
type Quota = Extract<ConversationEvent, { type: 'quota' }>;
type Quotas = Partial<
  Record<Quota['statut'], Record<string, { nombre: number; resetsAt: number | null }>>
>;
type FinTour = Pick<
  Extract<ConversationEvent, { type: 'turn_end' }>,
  'usage' | 'costUsd' | 'durationMs'
>;

export interface MesuresEtape {
  dureeMs: number | null;
  preemptionMs?: number;
  tours: number | null;
  tempsActifMs: { cli: number | null; daemon: number | null } | null;
  jetons: Jetons | null;
  coutUsd: Compteur | null;
  quotas: Quotas | null;
  echeancesQuotaVues?: Partial<Record<Quota['statut'], Record<string, number[]>>>;
}

export function mesuresPubliques(mesures: MesuresEtape) {
  const publiques = { ...mesures };
  delete publiques.echeancesQuotaVues;
  return publiques;
}

export interface ChronologieBoucle {
  attenteDepuis?: number;
  attentes: [debut: number, fin: number][];
  fin?: number;
  bornesMonotones?: [debut: number, fin: number];
}

const TYPES_QUOTA = new Set([
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'overage',
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
  'usageLimitExceeded',
  'rateLimitExceeded',
]);

export function collecter<T>(mesurer: () => T): T | undefined {
  try {
    return mesurer();
  } catch {
    console.warn('Boucle : collecte de mesure impossible');
  }
}

function nombre(valeur: unknown): number | null {
  if (valeur == null) return null;
  if (typeof valeur === 'number' && Number.isFinite(valeur) && valeur >= 0) return valeur;
  throw new Error('Mesure numérique invalide');
}

function additionner(total: number | null | undefined, valeur: number | null) {
  return valeur === null ? (total ?? null) : nombre((total ?? 0) + valeur);
}

function cumuler(
  precedent: Compteur | null | undefined,
  valeur: number | null,
  tours: number,
): Compteur {
  return {
    somme: additionner(precedent?.somme, valeur),
    inconnues: (precedent?.inconnues ?? tours) + Number(valeur === null),
  };
}

export function mesuresVides(type: Tentative['type']): MesuresEtape {
  const agent = type !== 'gate' && type !== 'triage';
  return {
    dureeMs: null,
    tours: agent ? 0 : null,
    tempsActifMs: agent ? { cli: null, daemon: null } : null,
    jetons: null,
    coutUsd: null,
    quotas: agent ? {} : null,
  };
}

function cumulerJetons(mesures: MesuresEtape, usage: UsageTour | null | undefined, tours: number) {
  return {
    inputTokens: cumuler(mesures.jetons?.inputTokens, nombre(usage?.inputTokens), tours),
    outputTokens: cumuler(mesures.jetons?.outputTokens, nombre(usage?.outputTokens), tours),
    cacheReadInputTokens: cumuler(
      mesures.jetons?.cacheReadInputTokens,
      nombre(usage?.cacheReadInputTokens),
      tours,
    ),
    cacheWriteInputTokens: cumuler(
      mesures.jetons?.cacheWriteInputTokens,
      nombre(usage?.cacheWriteInputTokens),
      tours,
    ),
  };
}

export function ajouterTour(
  mesures: MesuresEtape,
  evenement: FinTour,
  dureeDaemon: number | null,
): MesuresEtape {
  const tours = mesures.tours ?? 0;
  const actif = mesures.tempsActifMs;
  const cli = collecter(() => nombre(evenement.durationMs)) ?? null;
  const jetons = collecter(() => cumulerJetons(mesures, evenement.usage, tours));
  return {
    ...mesures,
    tours: tours + 1,
    tempsActifMs: {
      cli: additionner(actif?.cli, cli),
      daemon: additionner(actif?.daemon, cli === null ? dureeDaemon : null),
    },
    jetons: jetons ?? (mesures.jetons && cumulerJetons(mesures, null, tours)),
    coutUsd: cumuler(
      mesures.coutUsd ?? undefined,
      collecter(() => nombre(evenement.costUsd)) ?? null,
      tours,
    ),
  };
}

export function ajouterQuota(
  mesures: MesuresEtape,
  { statut, kind, resetsAt }: Quota,
): MesuresEtape {
  if (statut !== 'allowed_warning' && statut !== 'rejected')
    throw new Error('Statut de quota invalide');
  const type = kind !== null && TYPES_QUOTA.has(kind) ? kind : 'inconnu';
  const parStatut = mesures.quotas?.[statut];
  const precedent = parStatut?.[type];
  const echeance = nombre(resetsAt);
  // -1 représente un signal sans échéance, hors du domaine des dates validées.
  const cle = echeance ?? -1;
  const vuesParStatut = mesures.echeancesQuotaVues?.[statut];
  const vues = vuesParStatut?.[type] ?? (precedent ? [precedent.resetsAt ?? -1] : []);
  if (vues.includes(cle)) return mesures;
  return {
    ...mesures,
    echeancesQuotaVues: {
      ...mesures.echeancesQuotaVues,
      [statut]: { ...vuesParStatut, [type]: [...vues, cle] },
    },
    quotas: {
      ...mesures.quotas,
      [statut]: {
        ...parStatut,
        [type]: {
          nombre: (precedent?.nombre ?? 0) + 1,
          resetsAt: echeance ?? precedent?.resetsAt ?? null,
        },
      },
    },
  };
}

export function lireMesuresBoucle(etapes: Tentative[], chronologie: ChronologieBoucle | undefined) {
  const debut = etapes[0]?.debut;
  const derniere = etapes.at(-1);
  const fin = chronologie?.fin ?? derniere?.fin ?? derniere?.debut;
  const reprisesParEtape: Record<string, number> = {};
  let machine: Compteur = { somme: null, inconnues: 0 };
  for (const etape of etapes) {
    if (etape.issue !== null && etape.type !== 'triage') {
      machine = cumuler(machine, etape.mesures?.dureeMs ?? null, 0);
    }
    if (etape.type === 'gate') continue;
    const reprises = Number(etape.tentative > 1) + Number(etape.relance === true);
    if (reprises) reprisesParEtape[etape.type] = (reprisesParEtape[etape.type] ?? 0) + reprises;
  }
  const bornes = chronologie?.bornesMonotones;
  const duree = bornes
    ? bornes[1] - bornes[0]
    : debut === undefined || fin === undefined
      ? null
      : fin - debut;
  return {
    tempsTotalMs: duree === null ? null : Math.max(0, duree),
    attenteHumaineMs:
      chronologie?.attentes.reduce((total, [debut, fin]) => total + Math.max(0, fin - debut), 0) ??
      0,
    tempsMachineMs: machine.inconnues ? machine : (machine.somme ?? 0),
    reprisesParEtape,
  };
}
