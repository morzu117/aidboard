import { expect, test, vi } from 'vitest';
import * as depot from '../../src/daemon/boucle/depot.js';
import { AgentManager } from '../../src/daemon/pty/manager.js';
import { autre, courant, minute, preparer } from './temoin-preparation.js';

test.each(['GO', 'Arrêter', 'autre boucle', 'réponse', 'délai de merge'] as const)(
  'la préparation est sortie avant la reprise : %s',
  async (action) => {
    const t = await preparer({ preuves: action === 'délai de merge' });
    await t.service.lancer(courant);
    await t.finirPlan();
    let ecrire: ReturnType<typeof vi.fn> | undefined;
    if (action === 'réponse') {
      const boucle = t.etat();
      // Une session suspendue attend une réponse. Aucun travail agent ne tourne à cet instant.
      const etat = {
        ...boucle.etat,
        phase: 'escalade' as const,
        phaseSuspendue: 'plan' as const,
        escalade: { raison: 'question', question: 'Continuer ?' },
        etapes: [{ ...boucle.etat.etapes[0]!, agentId: 'session-suspendue', issue: null }],
      };
      depot.enregistrer(t.db, { ...boucle, etat });
    }
    if (action === 'délai de merge') {
      t.poserEtat('merge_en_cours', {
        type: 'merge',
        tentative: 1,
        sousEtat: 'attente',
        agentId: null,
        issue: null,
        debut: t.heure(),
        echeance: t.heure() + minute,
      });
    }

    await t.designer();
    await t.tic();
    const preparation = await t.attendreLancement(1);
    await t.attendreTour(preparation.pid);
    const verifierSortie = () =>
      expect(() => process.kill(preparation.pid, 0)).toThrow(
        expect.objectContaining({ code: 'ESRCH' }),
      );
    if (action === 'réponse') {
      ecrire = vi.spyOn(AgentManager.prototype, 'ecrireBoucle').mockImplementation((id, texte) => {
        verifierSortie();
        expect([id, texte]).toEqual(['session-suspendue', 'Continuer']);
      });
    }
    if (action === 'GO') await t.service.go(courant);
    if (action === 'Arrêter') await t.service.arreter(courant);
    if (action === 'autre boucle') await t.service.lancer(autre);
    if (action === 'réponse') await t.service.repondre(courant, 'Continuer');
    if (action === 'délai de merge') {
      t.avancer(minute);
      await t.tic();
    }
    verifierSortie();
    expect(t.lire().tentatives).toBe(1);
    const preemptionMs = t.mesures()[0]?.preemptionMs;
    expect(typeof preemptionMs).toBe('number');
    expect(preemptionMs).toBeGreaterThanOrEqual(0);
    expect(preemptionMs).toBeLessThan(5000);
    if (ecrire) expect(ecrire).toHaveBeenCalledTimes(1);
    if (action === 'GO' || action === 'autre boucle') {
      const agent = await t.attendreLancement(2);
      expect(agent.precedentsVivants).not.toContain(preparation.pid);
    }
    if (action === 'délai de merge') {
      expect(t.service.lire(courant).phase).toBe('escalade');
      expect(t.lancements()).toHaveLength(2);
    }
  },
  12_000,
);

test('le GO envoie SIGTERM puis SIGKILL après trois secondes à un agent récalcitrant', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  t.resister();
  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  expect(preparation.resiste).toBe(true);
  await t.attendreTour(preparation.pid);
  t.nePlusResister();

  const tempsReel = () => performance.timeOrigin + performance.now();
  const agentId = t.idAgent(preparation.pid);
  const debut = tempsReel();
  await t.service.go(courant);
  const sortie = t.sorties.get(agentId);
  expect(sortie?.signal).toBe('SIGKILL');
  const dev = await t.attendreLancement(2);
  expect(dev.precedentsVivants).not.toContain(preparation.pid);
  const term = t.traces().find((trace) => trace.type === 'term' && trace.pid === preparation.pid);
  expect(term?.type).toBe('term');
  expect(sortie).toBeDefined();
  if (term?.type !== 'term' || sortie === undefined)
    throw new Error('Séquence de signaux incomplète');
  expect(term.instant).toBeGreaterThanOrEqual(debut);
  expect(sortie.instant - term.instant).toBeGreaterThanOrEqual(2900);
  expect(sortie.instant - term.instant).toBeLessThan(3700);
  expect(sortie.instant - debut).toBeLessThan(5000);
  const preemptionMs = t.mesures()[0]?.preemptionMs;
  expect(typeof preemptionMs).toBe('number');
  expect(preemptionMs).toBeGreaterThanOrEqual(2900);
  expect(preemptionMs).toBeLessThan(5000);
  expect(Math.abs(Number(preemptionMs) - (sortie.instant - debut))).toBeLessThan(250);
  expect(t.lire().tentatives).toBe(1);
}, 12_000);
