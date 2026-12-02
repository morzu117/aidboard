import { expect, it } from 'vitest';
import { transition, type EtatBoucle, type EvenementBoucle } from '../../src/daemon/boucle/etat.js';

type SousEtat = 'pousser' | 'pr' | 'ci' | 'attente' | 'merger';
type EvenementMerge =
  | { type: 'merge_demarre' | 'merge_termine' }
  | { type: 'merge_avance'; sousEtat: SousEtat }
  | { type: 'merge_refuse'; conditions: { nom: string; vraie: false; valeur: unknown }[] };

const tete = 'a'.repeat(40);
const maintenant = 1000;

function etatLivre(livraison: 'humain' | 'preuves'): EtatBoucle {
  return {
    phase: 'livraison_prete',
    livraison,
    acceptation: true,
    redevCap: 2,
    redevs: 0,
    tete,
    empreintePlan: 'plan-fictif',
    gate: { tete, issue: 'pass' },
    revue: { tete, issue: 'pass' },
    etapes: [],
  } as EtatBoucle;
}

function appliquer(
  etat: EtatBoucle,
  evenement: EvenementBoucle | EvenementMerge,
  date = maintenant,
) {
  // Les événements merge seront ajoutés à l’union lors du développement.
  return transition(etat, evenement as EvenementBoucle, date);
}

function verifierSousEtat(etat: EtatBoucle, sousEtat: SousEtat) {
  expect(etat.phase).toBe('merge_en_cours');
  expect(etat.etapes.at(-1)).toMatchObject({ type: 'merge', sousEtat, issue: null });
}

function atteindre(cible: SousEtat) {
  let { etat } = appliquer(etatLivre('preuves'), { type: 'merge_demarre' });
  verifierSousEtat(etat, 'pousser');
  if (cible === 'pousser') return etat;
  for (const sousEtat of ['pr', 'ci', 'attente', 'merger'] as const) {
    ({ etat } = appliquer(etat, { type: 'merge_avance', sousEtat }));
    verifierSousEtat(etat, sousEtat);
    if (sousEtat === cible) return etat;
  }
  throw new Error('Sous-état de merge introuvable');
}

it('garde livraison_prete terminale en mode humain', () => {
  const etat = etatLivre('humain');
  for (const evenement of ['merge_demarre', 'arreter', 'tic'] as const) {
    expect(appliquer(etat, { type: evenement })).toEqual({ etat, actions: [] });
  }
});

it('parcourt les cinq sous-états en mode preuves puis termine la boucle', () => {
  const { etat } = appliquer(atteindre('merger'), { type: 'merge_termine' });
  expect(etat.phase).toBe('mergee');
  expect(etat.etapes.at(-1)).toMatchObject({ type: 'merge', sousEtat: 'merger', issue: 'pass' });
  for (const evenement of ['arreter', 'tic'] as const) {
    expect(appliquer(etat, { type: evenement })).toEqual({ etat, actions: [] });
  }
});

it('escalade un refus de merge en portant les conditions fausses', () => {
  const conditions = [
    { nom: 'protection', vraie: false as const, valeur: { strict: false } },
    { nom: 'ci', vraie: false as const, valeur: { checks: [] } },
  ];
  const resultat = appliquer(atteindre('ci'), { type: 'merge_refuse', conditions });
  expect(resultat.etat.phase).toBe('escalade');
  expect(resultat.actions).toContainEqual({
    type: 'escalader',
    raison: 'merge_refuse',
    conditions,
  });
});

it('arrête la boucle pendant le délai de merge', () => {
  const resultat = appliquer(atteindre('attente'), { type: 'arreter' });
  expect(resultat.etat.phase).toBe('arretee');
  expect(resultat.etat.etapes.at(-1)).toMatchObject({ type: 'merge', issue: 'skipped' });
});

it('attend avant l’échéance de la CI puis escalade avec ci_delai', () => {
  const etat = atteindre('ci');
  const echeance = maintenant + 60 * 60_000;
  const avecEcheance = {
    ...etat,
    etapes: etat.etapes.map((etape, position) =>
      position === etat.etapes.length - 1 ? { ...etape, echeance } : etape,
    ),
  };
  const attente = appliquer(avecEcheance, { type: 'tic' }, echeance - 1);
  verifierSousEtat(attente.etat, 'ci');
  const resultat = appliquer(attente.etat, { type: 'tic' }, echeance);
  expect(resultat.etat.phase).toBe('escalade');
  expect(resultat.actions).toContainEqual({ type: 'escalader', raison: 'ci_delai' });
});
