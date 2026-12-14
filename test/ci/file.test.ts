import { expect, it } from 'vitest';
import { decider, etatInitial, terminer } from '../../ci/file.js';

const premiere = { pr: 2, sha: 'a'.repeat(40) };
const suivante = { pr: 12, sha: 'b'.repeat(40) };
const remplacee = { pr: 2, sha: 'c'.repeat(40) };

it('juge une seule tête à la fois par numéro de PR et ne rejoue aucune tête terminée', () => {
  const tetes = [suivante, premiere];
  const premier = decider(etatInitial(), tetes);
  expect(premier.actions).toEqual([{ type: 'juger', ...premiere }]);

  const attente = decider(premier.etat, tetes);
  expect(attente.actions).toEqual([]);

  const second = decider(terminer(attente.etat, premiere.sha), tetes);
  expect(second.actions).toEqual([{ type: 'juger', ...suivante }]);

  const repos = decider(terminer(second.etat, suivante.sha), []);
  expect(repos.actions).toEqual([]);
  expect(decider(repos.etat, tetes).actions).toEqual([]);
}, 1000);

it('annule la tête remplacée avant de juger la nouvelle, sans la redémarrer au prochain tour', () => {
  const premier = decider(etatInitial(), [premiere, suivante]);
  const remplacement = decider(premier.etat, [suivante, remplacee]);
  expect(remplacement.actions).toEqual([
    { type: 'annuler', ...premiere },
    { type: 'juger', ...remplacee },
  ]);
  expect(decider(remplacement.etat, [remplacee, suivante]).actions).toEqual([]);
}, 1000);

it('annule une PR fermée puis fait passer la suivante', () => {
  const premier = decider(etatInitial(), [premiere, suivante]);
  expect(decider(premier.etat, [suivante]).actions).toEqual([
    { type: 'annuler', ...premiere },
    { type: 'juger', ...suivante },
  ]);
}, 1000);

it('rend des transitions pures et laisse les entrées intactes', () => {
  const initial = etatInitial();
  const copie = structuredClone(initial);
  const tetes = [suivante, premiere];
  const tour = decider(initial, tetes);
  expect(initial).toEqual(copie);
  expect(tetes).toEqual([suivante, premiere]);
  expect(decider(initial, tetes).actions).toEqual(tour.actions);

  const actif = structuredClone(tour.etat);
  terminer(tour.etat, premiere.sha);
  expect(tour.etat).toEqual(actif);
}, 1000);

it('écarte une tête reportée jusqu’à son échéance sans modifier la file', () => {
  const etat = { ...etatInitial(), aReessayerApres: new Map([[premiere.sha, 100]]) };
  const copie = structuredClone(etat);
  expect(decider(etat, [premiere], 99).actions).toEqual([]);
  expect(decider(etat, [premiere, suivante], 99).actions).toEqual([{ type: 'juger', ...suivante }]);
  expect(decider(etat, [premiere, suivante], 100).actions).toEqual([
    { type: 'juger', ...premiere },
  ]);
  expect(etat).toEqual(copie);
});
