import type { Tete } from './decouverte.js';

interface Etat {
  readonly active: Tete | null;
  readonly aReessayerApres: ReadonlyMap<string, number>;
  readonly terminees: ReadonlySet<string>;
}

type Action = Tete & { type: 'annuler' | 'juger' };

export function etatInitial(): Etat {
  return { active: null, terminees: new Set(), aReessayerApres: new Map() };
}

export function decider(
  etat: Etat,
  tetes: readonly Tete[],
  maintenant = -Infinity,
): { etat: Etat; actions: Action[] } {
  const actions: Action[] = [];
  const { active, terminees } = etat;
  if (active && tetes.some(({ pr, sha }) => pr === active.pr && sha === active.sha)) {
    return { etat, actions };
  }
  if (active) actions.push({ type: 'annuler', ...active });

  const suivante = [...tetes]
    .sort((a, b) => a.pr - b.pr)
    .find(
      ({ sha }) =>
        !terminees.has(sha) && maintenant >= (etat.aReessayerApres.get(sha) ?? -Infinity),
    );
  if (suivante) actions.push({ type: 'juger', ...suivante });
  return { etat: { ...etat, active: suivante ? { ...suivante } : null }, actions };
}

export function terminer(etat: Etat, sha: string): Etat {
  if (etat.active?.sha !== sha) return etat;
  const aReessayerApres = new Map(etat.aReessayerApres);
  aReessayerApres.delete(sha);
  return { active: null, terminees: new Set([...etat.terminees, sha]), aReessayerApres };
}

export function reporter(etat: Etat, sha: string, date: number): Etat {
  if (etat.active?.sha !== sha) return etat;
  return { ...etat, active: null, aReessayerApres: new Map(etat.aReessayerApres).set(sha, date) };
}
