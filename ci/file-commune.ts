export interface Candidat {
  readonly fil: string;
  readonly cle: string;
}

export interface Etat {
  readonly active: Candidat | null;
  readonly aReessayerApres: ReadonlyMap<string, number>;
  readonly terminees: ReadonlySet<string>;
  /**
   * Par fil : sa clé courante et l'instant où elle y a été vue la première fois (ancienneté
   * d'alarme) ; `ordre`, s'il existe, remplace `depuis` pour l'ordonnancement (D77.5-x).
   */
  readonly vus: ReadonlyMap<
    string,
    { readonly cle: string; readonly depuis: number; readonly ordre?: number }
  >;
}

type Action = Candidat & { type: 'annuler' | 'juger' };

export function etatInitial(): Etat {
  return { active: null, terminees: new Set(), aReessayerApres: new Map(), vus: new Map() };
}

export function decider(
  etat: Etat,
  candidats: readonly Candidat[],
  maintenant: number,
): { etat: Etat; actions: Action[] } {
  // Reconstruite à chaque tour : un fil absent est oublié, un fil qui change de clé est revu.
  const vus = new Map<string, { cle: string; depuis: number; ordre?: number }>();
  for (const { fil, cle } of candidats) {
    const avant = etat.vus.get(fil);
    vus.set(fil, avant?.cle === cle ? avant : { cle, depuis: maintenant });
  }

  const actions: Action[] = [];
  const { active, terminees, aReessayerApres } = etat;
  if (active && candidats.some((c) => c.fil === active.fil && c.cle === active.cle)) {
    return { etat: { ...etat, vus }, actions };
  }
  if (active) actions.push({ type: 'annuler', ...active });

  const suivant = [...candidats]
    .sort((a, b) => {
      const vuA = vus.get(a.fil)!.ordre ?? vus.get(a.fil)!.depuis;
      const vuB = vus.get(b.fil)!.ordre ?? vus.get(b.fil)!.depuis;
      if (vuA !== vuB) return vuA < vuB ? -1 : 1;
      // D77.5-ac : à rang égal, une tête reportée (avec `ordre`) passe derrière une non reportée.
      const reporteA = vus.get(a.fil)!.ordre !== undefined;
      if (reporteA !== (vus.get(b.fil)!.ordre !== undefined)) return reporteA ? 1 : -1;
      return a.fil.localeCompare(b.fil, 'en', { numeric: true });
    })
    .find(
      ({ cle }) => !terminees.has(cle) && maintenant >= (aReessayerApres.get(cle) ?? -Infinity),
    );
  if (suivant) actions.push({ type: 'juger', ...suivant });
  return { etat: { ...etat, active: suivant ? { ...suivant } : null, vus }, actions };
}

/**
 * Ramène `terminees` et `aReessayerApres` aux clés encore candidates (plus celle en jugement).
 * Un service qui tourne des mois ne doit pas accumuler des clés disparues, et une tête purgée
 * puis repoussée doit être jugée de nouveau au lieu de rester « terminée ».
 */
export function restreindre(etat: Etat, cles: ReadonlySet<string>): Etat {
  const terminees = new Set([...etat.terminees].filter((cle) => cles.has(cle)));
  const aReessayerApres = new Map([...etat.aReessayerApres].filter(([cle]) => cles.has(cle)));
  return { ...etat, terminees, aReessayerApres };
}

export function terminer(etat: Etat, cle: string): Etat {
  if (etat.active?.cle !== cle) return etat;
  const aReessayerApres = new Map(etat.aReessayerApres);
  aReessayerApres.delete(cle);
  return { ...etat, active: null, terminees: new Set([...etat.terminees, cle]), aReessayerApres };
}

export function reporter(etat: Etat, cle: string, date: number, ordre?: number): Etat {
  if (etat.active?.cle !== cle) return etat;
  // Avec `ordre`, la clé reportée repasse derrière les candidats déjà en attente (D77.5-x).
  const vu = etat.vus.get(etat.active.fil);
  if (ordre !== undefined && vu?.cle === cle) {
    const vus = new Map(etat.vus).set(etat.active.fil, { ...vu, ordre });
    return reporter({ ...etat, vus }, cle, date);
  }
  return { ...etat, active: null, aReessayerApres: new Map(etat.aReessayerApres).set(cle, date) };
}
