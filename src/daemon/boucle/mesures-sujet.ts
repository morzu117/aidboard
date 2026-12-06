import type { lirePourSujet } from './depot.js';
import { lireMesuresBoucle, mesuresPubliques, type MesuresEtape } from './mesures.js';

type Compteur = NonNullable<MesuresEtape['coutUsd']>;
type Valeur = number | Compteur | null | undefined;
type Quotas = NonNullable<MesuresEtape['quotas']>;

function sommer(valeurs: Valeur[]): Compteur {
  const total: Compteur = { somme: null, inconnues: 0 };
  for (const valeur of valeurs) {
    const somme = typeof valeur === 'number' ? valeur : valeur?.somme;
    if (somme != null) total.somme = (total.somme ?? 0) + somme;
    total.inconnues += typeof valeur === 'number' ? 0 : (valeur?.inconnues ?? 1);
  }
  return total;
}

function sommerQuotas(etapes: (MesuresEtape | undefined)[]) {
  const quotas: Quotas = {};
  for (const statut of ['allowed_warning', 'rejected'] as const) {
    for (const etape of etapes) {
      for (const [type, mesure] of Object.entries(etape?.quotas?.[statut] ?? {})) {
        const groupe = (quotas[statut] ??= {});
        const precedent = groupe[type];
        const resetsAt = precedent?.resetsAt ?? null;
        groupe[type] = {
          nombre: (precedent?.nombre ?? 0) + mesure.nombre,
          resetsAt: mesure.resetsAt === null ? resetsAt : Math.max(resetsAt ?? 0, mesure.resetsAt),
        };
      }
    }
  }
  return quotas;
}

export function lireMesuresSujet(enregistrements: ReturnType<typeof lirePourSujet>) {
  const etats = { livrees: 0, arretees: 0, escalades: 0 };
  const boucles = enregistrements.map(({ id, etat }) => {
    if (etat.phase === 'livraison_prete' || etat.phase === 'mergee') etats.livrees++;
    if (etat.phase === 'arretee') etats.arretees++;
    if (etat.phase === 'escalade') etats.escalades++;
    return {
      id,
      phase: etat.phase,
      mesures: lireMesuresBoucle(etat.etapes, etat.chronologie),
      changements: etat.changements ?? [],
      etapes: etat.etapes.map(({ type, tentative, mesures, echelle, modeleServi, acteur }) => ({
        type,
        tentative,
        echelle: echelle ?? null,
        modeleServi: modeleServi ?? null,
        acteur,
        mesures: mesures ? mesuresPubliques(mesures) : null,
      })),
    };
  });
  if (!boucles.length) return { cumul: {}, etats, boucles };

  const etapes = boucles.flatMap(({ etapes }) =>
    etapes
      .filter(({ type }) => type !== 'gate' && type !== 'triage')
      .map(({ mesures }) => mesures ?? undefined),
  );
  const mesures = boucles.map((boucle) => boucle.mesures);
  const reprisesParEtape: Record<string, number> = {};
  for (const mesure of mesures) {
    for (const [type, reprises] of Object.entries(mesure.reprisesParEtape)) {
      reprisesParEtape[type] = (reprisesParEtape[type] ?? 0) + reprises;
    }
  }
  return {
    cumul: {
      tempsTotalMs: sommer(mesures.map((m) => m.tempsTotalMs)),
      attenteHumaineMs: sommer(mesures.map((m) => m.attenteHumaineMs)),
      tempsMachineMs: sommer(mesures.map((m) => m.tempsMachineMs)),
      reprisesParEtape,
      tours: sommer(etapes.map((m) => m?.tours)),
      tempsActifMs: {
        cli: sommer(etapes.map((m) => m?.tempsActifMs?.cli)),
        daemon: sommer(etapes.map((m) => m?.tempsActifMs?.daemon)),
      },
      jetons: {
        inputTokens: sommer(etapes.map((m) => m?.jetons?.inputTokens)),
        outputTokens: sommer(etapes.map((m) => m?.jetons?.outputTokens)),
        cacheReadInputTokens: sommer(etapes.map((m) => m?.jetons?.cacheReadInputTokens)),
        cacheWriteInputTokens: sommer(etapes.map((m) => m?.jetons?.cacheWriteInputTokens)),
      },
      coutUsd: sommer(etapes.map((m) => m?.coutUsd)),
      quotas: sommerQuotas(etapes),
    },
    etats,
    boucles,
  };
}

export type MesuresSujet = ReturnType<typeof lireMesuresSujet>;
