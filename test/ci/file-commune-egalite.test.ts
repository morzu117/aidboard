import { describe, expect, it } from 'vitest';
import { decider, etatInitial, reporter, terminer } from '../../ci/file-commune.js';

/*
 * Acceptation du 77.5.1, quatrième passe : D77.5-ac (§12 du brief, constat 3 de la passe 3 de
 * Codex). À rang d'ordonnancement égal, une tête reportée passe derrière une tête non reportée.
 * L'horloge est injectée par l'argument `maintenant` de `decider`.
 *
 * Choix du testeur :
 * - « Reportée » : reportée par `reporter(etat, cle, date, ordre)` AVEC `ordre`, le report
 *   D77.5-u/D77.5-x du superviseur, qui remet son rang d'ordonnancement à l'instant du report.
 *   Le report sans `ordre` (place disque) n'est pas visé ici.
 * - Le fil reporté trie AVANT l'autre dans l'ordre des fils (`depot-a…` < `depot-b…`) : sans la
 *   règle, le départage par fil le ferait repasser devant.
 * - Témoin (déjà vert) : un candidat vu APRÈS l'instant du report passe derrière la tête
 *   reportée ; D77.5-ac ne la fait reculer qu'à rang égal. Une troisième tête occupe le
 *   jugement pendant l'attente, pour que le candidat tardif ne soit pas jugé aussitôt vu.
 */

const A = { fil: 'depot-a:aid/essai', cle: 'depot-a:ka:e' };
const B = { fil: 'depot-b:aid/essai', cle: 'depot-b:kb:e' };

describe('égalité de rang après un report (D77.5-ac)', () => {
  it('une tête reportée au rang d’une tête non reportée passe derrière elle', () => {
    // A et B sont vus à t=10 ; A, premier par fil, est jugé.
    const t1 = decider(etatInitial(), [A, B], 10);
    expect(t1.actions).toEqual([{ type: 'juger', ...A }]);

    // Son jugement est reporté au même instant t=10 (rang 10), éligible de nouveau à t=20.
    const reporte = reporter(t1.etat, A.cle, 20, 10);
    expect(reporte.active).toBeNull();

    // À t=20, A et B ont le même rang (10) : B, non reportée, passe d'abord.
    const t2 = decider(reporte, [A, B], 20);
    expect(t2.actions).toEqual([{ type: 'juger', ...B }]);
    expect(t2.etat.active).toEqual(B);

    // B terminée, A est jugée à son tour.
    const t3 = decider(terminer(t2.etat, B.cle), [A, B], 21);
    expect(t3.actions).toEqual([{ type: 'juger', ...A }]);
  }, 1000);

  it('témoin : un candidat vu après l’instant du report passe derrière la tête reportée', () => {
    const C = { fil: 'depot-c:aid/essai', cle: 'depot-c:kc:e' };
    const t1 = decider(etatInitial(), [A], 1);
    expect(t1.actions).toEqual([{ type: 'juger', ...A }]);
    // A est reportée à t=10 (rang 10), éligible de nouveau à t=20.
    const reporte = reporter(t1.etat, A.cle, 20, 10);
    // C paraît à t=12 et occupe le jugement ; B ne paraît qu'à t=15, après le report de A.
    const t2 = decider(reporte, [A, C], 12);
    expect(t2.actions).toEqual([{ type: 'juger', ...C }]);
    const t3 = decider(t2.etat, [A, C, B], 15);
    expect(t3.actions).toEqual([]);
    // C terminée à t=20 : A (rang 10) passe devant B (rang 15).
    const t4 = decider(terminer(t3.etat, C.cle), [A, C, B], 20);
    expect(t4.actions).toEqual([{ type: 'juger', ...A }]);
  }, 1000);
});
