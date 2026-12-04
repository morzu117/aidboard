import type { MesuresSujet } from '../daemon/boucle/mesures-sujet.js';
import type { MesuresEtape } from '../daemon/boucle/mesures.js';

type Valeur = number | MesuresEtape['coutUsd'] | undefined;

function afficherMesure(valeur: Valeur, unite = ''): string {
  const somme = typeof valeur === 'number' ? valeur : valeur?.somme;
  if (somme == null) return '—';
  const inconnues = typeof valeur === 'number' ? 0 : valeur?.inconnues;
  const quantite = unite === 'ms' ? (inconnues ? Math.floor(somme) : Math.round(somme)) : somme;
  const nombre = quantite.toLocaleString('fr-FR', {
    useGrouping: false,
    maximumSignificantDigits: 15,
  });
  const texte = unite ? `${nombre} ${unite}` : nombre;
  return inconnues ? `≥ ${texte} (${inconnues} inconnue${inconnues > 1 ? 's' : ''})` : texte;
}

function lignesUsage(
  mesures: Partial<Pick<MesuresEtape, 'jetons' | 'coutUsd' | 'quotas'>> & {
    tours?: Valeur;
    tempsActifMs?: { cli: Valeur; daemon: Valeur } | null;
  },
): [string, string][] {
  const quotas = Object.entries(mesures.quotas ?? {}).flatMap(([statut, types]) =>
    Object.entries(types).map(([type, { nombre, resetsAt }]) => {
      const remise =
        resetsAt == null
          ? ''
          : ` (remise à zéro ${new Date(resetsAt * 1000).toLocaleString('fr-FR')})`;
      return `${statut === 'rejected' ? 'Refus' : 'Avertissement'} · ${type} × ${nombre}${remise}`;
    }),
  );
  return [
    ['Tours', afficherMesure(mesures.tours)],
    ['Temps actif (CLI)', afficherMesure(mesures.tempsActifMs?.cli, 'ms')],
    ['Temps actif (daemon)', afficherMesure(mesures.tempsActifMs?.daemon, 'ms')],
    ['Jetons en entrée', afficherMesure(mesures.jetons?.inputTokens)],
    ['Jetons en sortie', afficherMesure(mesures.jetons?.outputTokens)],
    ['Lecture du cache', afficherMesure(mesures.jetons?.cacheReadInputTokens)],
    ['Écriture du cache', afficherMesure(mesures.jetons?.cacheWriteInputTokens)],
    ['Coût (équivalent API)', afficherMesure(mesures.coutUsd, 'USD')],
    ['Quotas', mesures.quotas == null ? '—' : quotas.join(', ') || 'Aucun signal'],
  ];
}

export function lignesEtape(mesures: MesuresEtape | null | undefined): [string, string][] {
  return [['Durée', afficherMesure(mesures?.dureeMs, 'ms')], ...lignesUsage(mesures ?? {})];
}

export function lignesCycle(mesures: {
  tempsTotalMs?: Valeur;
  attenteHumaineMs?: Valeur;
  tempsMachineMs?: Valeur;
  reprisesParEtape?: Record<string, number>;
}): [string, string][] {
  return [
    ['Temps total', afficherMesure(mesures.tempsTotalMs, 'ms')],
    ['Attente humaine', afficherMesure(mesures.attenteHumaineMs, 'ms')],
    ['Temps machine', afficherMesure(mesures.tempsMachineMs, 'ms')],
    ...Object.entries(mesures.reprisesParEtape ?? {}).map(([type, nombre]): [string, string] => [
      `Reprises (${type})`,
      afficherMesure(nombre),
    ]),
  ];
}

export function lignesSujet({ cumul, etats }: MesuresSujet): [string, string][] {
  const lignes: [string, string][] = [
    ['Boucles livrées', String(etats.livrees)],
    ['Boucles arrêtées', String(etats.arretees)],
    ['Boucles en escalade', String(etats.escalades)],
  ];
  if (cumul.tempsMachineMs) {
    lignes.push(...lignesCycle(cumul), ...lignesUsage(cumul));
  }
  return lignes;
}

export function afficherTempsAgent(ms: number): string {
  const secondes = Math.floor(ms / 1000);
  const minutes = Math.floor(secondes / 60);
  if (!minutes) return `${secondes} s`;
  const reste = secondes % 60;
  return reste ? `${minutes} min ${reste} s` : `${minutes} min`;
}
