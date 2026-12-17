import { describe, expect, it } from 'vitest';
import { decider, etatInitial, reporter, terminer } from '../../ci/file-commune.js';

const A = { fil: 'aidboard#1', cle: 'sha-a' };
const B = { fil: 'aidboard#2', cle: 'sha-b' };

describe('file commune (D77.4-k)', () => {
  it('ne fait rien sur une file vide', () => {
    const { etat, actions } = decider(etatInitial(), [], 1);
    expect(actions).toEqual([]);
    expect(etat.active).toBeNull();
  }, 1000);

  it('juge le seul candidat présent', () => {
    const { etat, actions } = decider(etatInitial(), [A], 1);
    expect(actions).toEqual([{ type: 'juger', ...A }]);
    expect(etat.active).toEqual(A);
  }, 1000);

  it('choisit le candidat vu le plus tôt, pas celui qui trie avant alphabétiquement', () => {
    // 'q' est actif en t=1, le temps que 'z' (t=1) puis 'a' (t=2) soient vus sans être jugés.
    const q = { fil: 'q', cle: 'kq' };
    const z = { fil: 'z', cle: 'kz' };
    const aa = { fil: 'a', cle: 'ka' };

    const t1 = decider(etatInitial(), [q], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...q }]);

    const t2 = decider(t1.etat, [q, z], 1);
    expect(t2.actions).toEqual([]);

    const t3 = decider(t2.etat, [q, z, aa], 2);
    expect(t3.actions).toEqual([]);

    const apresTermine = terminer(t3.etat, 'kq');
    const t4 = decider(apresTermine, [z, aa], 3);
    expect(t4.actions).toEqual([{ type: 'juger', ...z }]);
    expect(t4.etat.active).toEqual(z);
  }, 1000);

  it('départage par fil en comparaison numérique à égalité d’ancienneté', () => {
    const neuf = { fil: 'aidboard#9', cle: 'k9' };
    const dix = { fil: 'aidboard#10', cle: 'k10' };
    const { actions } = decider(etatInitial(), [dix, neuf], 5);
    expect(actions).toEqual([{ type: 'juger', ...neuf }]);
  }, 1000);

  it('départage aidboard#… avant depot-a:aid/x à égalité d’ancienneté', () => {
    const pr = { fil: 'aidboard#1', cle: 'kpr' };
    const depot = { fil: 'depot-a:aid/x', cle: 'kdepot' };
    const { actions } = decider(etatInitial(), [depot, pr], 5);
    expect(actions).toEqual([{ type: 'juger', ...pr }]);
  }, 1000);

  it('ne change rien si l’actif est toujours présent avec la même clé, même si un candidat plus ancien redevient disponible', () => {
    const b = { fil: 'b', cle: 'kb' };
    const aa = { fil: 'a', cle: 'ka' };

    const t1 = decider(etatInitial(), [b], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...b }]);

    const reporte = reporter(t1.etat, 'kb', 10);
    const t2 = decider(reporte, [b, aa], 2);
    expect(t2.actions).toEqual([{ type: 'juger', ...aa }]);

    // b (vu en t=1, plus ancien que a vu en t=2) redevient éligible en t=11, mais a reste actif.
    const t3 = decider(t2.etat, [b, aa], 11);
    expect(t3.actions).toEqual([]);
    expect(t3.etat.active).toEqual(aa);
  }, 1000);

  it('annule puis rejuge quand le fil actif change de clé (nouveau push)', () => {
    const avant = { fil: A.fil, cle: 'sha-avant' };
    const apres = { fil: A.fil, cle: 'sha-apres' };

    const t1 = decider(etatInitial(), [avant], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...avant }]);

    const t2 = decider(t1.etat, [apres], 2);
    expect(t2.actions).toEqual([
      { type: 'annuler', ...avant },
      { type: 'juger', ...apres },
    ]);
    expect(t2.etat.active).toEqual(apres);
  }, 1000);

  it('annule puis fait passer le suivant quand le fil actif disparaît', () => {
    const t1 = decider(etatInitial(), [A, B], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...A }]);

    const t2 = decider(t1.etat, [B], 2);
    expect(t2.actions).toEqual([
      { type: 'annuler', ...A },
      { type: 'juger', ...B },
    ]);
    expect(t2.etat.active).toEqual(B);
  }, 1000);

  it('reporte puis reprend seulement après l’échéance', () => {
    const t1 = decider(etatInitial(), [A], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...A }]);

    const reporte = reporter(t1.etat, A.cle, 100);
    expect(decider(reporte, [A], 50).actions).toEqual([]);
    expect(decider(reporte, [A], 100).actions).toEqual([{ type: 'juger', ...A }]);
  }, 1000);

  it('reporter sans effet si la clé n’est pas celle de l’actif', () => {
    const t1 = decider(etatInitial(), [A], 1);
    const inchange = reporter(t1.etat, 'autre-cle', 100);
    expect(inchange).toEqual(t1.etat);
  }, 1000);

  it('ne rejuge jamais une clé terminée', () => {
    const t1 = decider(etatInitial(), [A], 1);
    const termine = terminer(t1.etat, A.cle);
    expect(decider(termine, [A], 2).actions).toEqual([]);
    expect(decider(termine, [A], 1000).actions).toEqual([]);
  }, 1000);

  it('terminer sans effet si la clé n’est pas celle de l’actif', () => {
    const t1 = decider(etatInitial(), [A], 1);
    const inchange = terminer(t1.etat, 'autre-cle');
    expect(inchange).toEqual(t1.etat);
  }, 1000);

  it('rejuge un fil terminé dont la clé change (nouvelle empreinte)', () => {
    const avant = { fil: A.fil, cle: 'sha-avant' };
    const apres = { fil: A.fil, cle: 'sha-apres' };

    const t1 = decider(etatInitial(), [avant], 1);
    const termine = terminer(t1.etat, avant.cle);
    expect(decider(termine, [avant], 2).actions).toEqual([]);

    const t2 = decider(termine, [apres], 2);
    expect(t2.actions).toEqual([{ type: 'juger', ...apres }]);
  }, 1000);

  it('ne juge qu’une fois une même clé présente sur deux fils, et la termine pour les deux', () => {
    const x = { fil: 'x', cle: 'partagee' };
    const y = { fil: 'y', cle: 'partagee' };

    const t1 = decider(etatInitial(), [x, y], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...x }]);

    const termine = terminer(t1.etat, 'partagee');
    expect(decider(termine, [x, y], 2).actions).toEqual([]);
  }, 1000);

  it('rend des transitions pures et laisse les entrées intactes', () => {
    const initial = etatInitial();
    const copie = structuredClone(initial);
    const candidats = [B, A];
    const tour = decider(initial, candidats, 1);
    expect(initial).toEqual(copie);
    expect(candidats).toEqual([B, A]);

    const actif = structuredClone(tour.etat);
    decider(tour.etat, candidats, 2);
    terminer(tour.etat, A.cle);
    reporter(tour.etat, A.cle, 5);
    expect(tour.etat).toEqual(actif);
  }, 1000);

  it('oublie un fil absent et revoit à maintenant un fil revenu à une clé déjà vue (review 77.4.3a)', () => {
    const x1 = { fil: 'depot-a:aid/x', cle: 'k1' };
    const x2 = { fil: 'depot-a:aid/x', cle: 'k2' };
    const y = { fil: 'depot-a:aid/y', cle: 'ky' };
    const t1 = decider(etatInitial(), [x1], 1);
    const t2 = decider(reporter(t1.etat, 'k1', 1_000), [x2], 2);
    const t3 = decider(reporter(t2.etat, 'k2', 1_000), [y], 3);
    expect([...t3.etat.vus.keys()]).toEqual([y.fil]);
    // x revient à k1 à 2000, reports échus : vu à 2000, donc après y (vu à 3), et non à 1.
    const t4 = decider(reporter(t3.etat, 'ky', 0), [x1, y], 2_000);
    expect(t4.actions).toEqual([{ type: 'juger', ...y }]);
  }, 1000);

  it('départage par fil quand les instants sont égaux, même infinis', () => {
    const { actions } = decider(etatInitial(), [B, A], -Infinity);
    expect(actions).toEqual([{ type: 'juger', ...A }]);
  }, 1000);
});
