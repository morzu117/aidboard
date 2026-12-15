export interface Candidat {
  readonly fil: string;
  readonly cle: string;
}

interface Etat {
  readonly active: Candidat | null;
  readonly aReessayerApres: ReadonlyMap<string, number>;
  readonly terminees: ReadonlySet<string>;
  readonly vuDepuis: ReadonlyMap<string, number>;
}

type Action = Candidat & { type: 'annuler' | 'juger' };

export function etatInitial(): Etat {
  return { active: null, terminees: new Set(), aReessayerApres: new Map(), vuDepuis: new Map() };
}

export function decider(
  etat: Etat,
  candidats: readonly Candidat[],
  maintenant = -Infinity,
): { etat: Etat; actions: Action[] } {
  let vuDepuis = etat.vuDepuis;
  for (const { cle } of candidats) {
    if (!vuDepuis.has(cle)) vuDepuis = new Map(vuDepuis).set(cle, maintenant);
  }

  const actions: Action[] = [];
  const { active, terminees, aReessayerApres } = etat;
  if (active && candidats.some((c) => c.fil === active.fil && c.cle === active.cle)) {
    return { etat: vuDepuis === etat.vuDepuis ? etat : { ...etat, vuDepuis }, actions };
  }
  if (active) actions.push({ type: 'annuler', ...active });

  const suivant = [...candidats]
    .sort((a, b) => {
      const ecart = vuDepuis.get(a.cle)! - vuDepuis.get(b.cle)!;
      return ecart !== 0 ? ecart : a.fil.localeCompare(b.fil, undefined, { numeric: true });
    })
    .find(
      ({ cle }) => !terminees.has(cle) && maintenant >= (aReessayerApres.get(cle) ?? -Infinity),
    );
  if (suivant) actions.push({ type: 'juger', ...suivant });
  return { etat: { ...etat, active: suivant ? { ...suivant } : null, vuDepuis }, actions };
}

export function terminer(etat: Etat, cle: string): Etat {
  if (etat.active?.cle !== cle) return etat;
  const aReessayerApres = new Map(etat.aReessayerApres);
  aReessayerApres.delete(cle);
  return { ...etat, active: null, terminees: new Set([...etat.terminees, cle]), aReessayerApres };
}

export function reporter(etat: Etat, cle: string, date: number): Etat {
  if (etat.active?.cle !== cle) return etat;
  return { ...etat, active: null, aReessayerApres: new Map(etat.aReessayerApres).set(cle, date) };
}
