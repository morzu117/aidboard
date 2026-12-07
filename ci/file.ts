import type { Tete } from './decouverte.js';

interface Etat {
  readonly active: Tete | null;
  readonly terminees: ReadonlySet<string>;
}

type Action = Tete & { type: 'annuler' | 'juger' };

export function etatInitial(): Etat {
  return { active: null, terminees: new Set() };
}

export function decider(etat: Etat, tetes: readonly Tete[]): { etat: Etat; actions: Action[] } {
  const actions: Action[] = [];
  const { active, terminees } = etat;
  if (active && tetes.some(({ pr, sha }) => pr === active.pr && sha === active.sha)) {
    return { etat, actions };
  }
  if (active) actions.push({ type: 'annuler', ...active });

  const suivante = [...tetes].sort((a, b) => a.pr - b.pr).find(({ sha }) => !terminees.has(sha));
  if (suivante) actions.push({ type: 'juger', ...suivante });
  return { etat: { active: suivante ? { ...suivante } : null, terminees }, actions };
}

export function terminer(etat: Etat, sha: string): Etat {
  if (etat.active?.sha !== sha) return etat;
  return { active: null, terminees: new Set([...etat.terminees, sha]) };
}
