// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { Boucle } from '../../web/src/ecrans/Boucle.js';
import {
  conditions,
  etapeMerge,
  routeBoucle,
  shaMerge,
  vueMergee,
} from '../helpers/preuves-boucle.js';
import { json, setup, snapshot } from './helpers.js';

afterEach(cleanup);

async function ouvrir(vue: object) {
  setup(<Boucle sujetId="tp_1" />, snapshot(), '/', {
    [`GET ${routeBoucle}`]: json(200, vue),
  });
  return screen.findByTestId('boucle-phase');
}

test('affiche le mode de livraison en attente du GO', async () => {
  await ouvrir({ ...vueMergee, phase: 'attente_go', historique: [], conditions: [] });
  expect(screen.getByText(/livraison.*preuves/i)).toBeTruthy();
});

test('explique le repli en mode humain en l’absence d’isolation', async () => {
  await ouvrir({
    ...vueMergee,
    phase: 'plan',
    historique: [],
    livraison: 'humain',
    livraisonRepli: 'isolation_inactive',
  });
  const mode = screen.getByText(/livraison.*humain/i);
  const repli = mode.nextElementSibling;
  expect(repli).toBeInstanceOf(HTMLElement);
  expect(
    within(repli as HTMLElement).getByText(
      /(?:sans isolation|isolation.*(?:inactive|désactivée|indisponible|absente))/i,
    ),
  ).toBeTruthy();
});

const enCours = (sousEtat: string, echeance: number | null = null) => ({
  ...vueMergee,
  phase: 'merge_en_cours',
  historique: [],
  etapeCourante: {
    ...etapeMerge,
    sousEtat,
    echeance,
    preuve: undefined,
    fin: undefined,
    issue: null,
  },
});

test.each([
  ['pousser', /pouss/i],
  ['pr', /(?:\bPR\b|pull request)/i],
  ['ci', /\bCI\b/i],
  ['attente', /attente|délai/i],
  ['merger', /fusion|merg/i],
])('affiche le sous-état %s du merge en cours', async (sousEtat, libelle) => {
  await ouvrir(enCours(sousEtat));
  expect(screen.getByTestId('boucle-merge-sous-etat').textContent).toMatch(libelle);
});

test('présente chacune des quatorze conditions avec son état', async () => {
  await ouvrir({
    ...enCours('ci'),
    conditions: conditions.map((condition) => {
      if (condition.nom === 'ci') return { ...condition, vraie: false, raison: 'attendre' };
      if (condition.nom === 'arret') return { ...condition, vraie: false };
      return condition;
    }),
  });
  const liste = within(screen.getByRole('list', { name: /conditions du merge/i }));
  expect(liste.getAllByRole('listitem')).toHaveLength(14);
  const libelles = conditions.map(({ nom }) => {
    const ligne = liste.getByTestId(`boucle-condition-${nom}`);
    expect(ligne.getAttribute('role') ?? ligne.tagName.toLowerCase()).toMatch(/^(listitem|li)$/);
    const etat = nom === 'ci' ? /en attente/i : nom === 'arret' ? /fausse/i : /vraie/i;
    expect(ligne.textContent).toMatch(etat);
    const libelle = ligne.textContent!.replace(etat, '').trim();
    expect(libelle).toMatch(/\p{L}/u);
    return libelle;
  });
  expect(new Set(libelles).size).toBe(14);
});

test('décompte le temps restant avant le merge et garde Arrêter actif', async () => {
  await ouvrir(enCours('attente', Date.now() + 60_000));
  const compteur = screen.getByRole('timer');
  expect(compteur).toBeTruthy();
  const debut = compteur.textContent;
  expect(debut).toMatch(/\d/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Arrêter' }).disabled).toBe(false);
  await waitFor(() => expect(compteur.textContent).not.toBe(debut), { timeout: 2_500 });
});

test('nomme les conditions fausses lorsque le merge est refusé', async () => {
  await ouvrir({
    ...vueMergee,
    phase: 'escalade',
    historique: [],
    conditions: [],
    escalade: {
      raison: 'merge_refuse',
      conditions: [
        { nom: 'ci', vraie: false, valeur: 'FAILURE' },
        { nom: 'base', vraie: false, valeur: 'avancée' },
      ],
    },
  });
  expect(screen.getByText(/\bCI\b/i)).toBeTruthy();
  expect(screen.getByText(/\bbase\b/i)).toBeTruthy();
});

test('affiche le SHA mergé et relie aux preuves de la Livraison', async () => {
  const phase = await ouvrir(vueMergee);
  expect(phase.textContent).toMatch(/mergée|fusionnée/i);
  expect(screen.getByText(shaMerge)).toBeTruthy();
  const lien = screen.getByRole('link', { name: /preuves/i });
  expect(lien.getAttribute('href')).toBe('/sujets/tp_1/livraison#preuves');
  expect(lien.getAttribute('data-node')).toBeTruthy();
});

test('signale l’écart de base même après un merge réussi', async () => {
  await ouvrir({ ...vueMergee, ecart: 'base_ecart' });
  expect(screen.getByText(/écart.*base|base.*écart/i)).toBeTruthy();
});
