import { ChildProcess } from 'node:child_process';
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
    expect.soft(t.lire().tentatives).toBe(action === 'délai de merge' ? 1 : 0);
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
  const signaux = vi.spyOn(process, 'kill');
  const debut = tempsReel();
  await t.service.go(courant);
  const sortie = t.sorties.get(agentId);
  expect(sortie?.signal).toBe('SIGKILL');
  expect
    .soft(
      signaux.mock.calls.filter(
        ([pid, signal]) => pid === -preparation.pid && signal === 'SIGKILL',
      ),
    )
    .toHaveLength(1);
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
  expect(t.lire().tentatives).toBe(0);
}, 12_000);

test('sans close, le GO repart dans les deux secondes après SIGKILL et journalise l’écart', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  t.resister();
  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  await t.attendreTour(preparation.pid);
  t.nePlusResister();

  const tuer = process.kill.bind(process);
  let instantKill: number | undefined;
  const signaux = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === -preparation.pid && signal === 'SIGKILL') {
      instantKill ??= performance.now();
      return true;
    }
    return tuer(pid, signal);
  });
  const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
  const arreter = AgentManager.prototype.arreterPreparation;
  let finArret: number | undefined;
  vi.spyOn(AgentManager.prototype, 'arreterPreparation').mockImplementation(async function (
    this: AgentManager,
    id,
  ) {
    await arreter.call(this, id);
    finArret = performance.now();
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let goTermine = false;
  const go = t.service.go(courant).then(() => {
    goTermine = true;
  });
  const resultat = Promise.allSettled([go]);
  try {
    await vi.advanceTimersByTimeAsync(3000);
    expect(instantKill).toBeDefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect.soft(finArret).toBeDefined();
    if (finArret !== undefined) {
      expect(finArret - instantKill!).toBeLessThanOrEqual(2000);
      vi.useRealTimers();
      await expect.poll(() => goTermine, { timeout: 2000 }).toBe(true);
    }
    expect(t.sorties.has(t.idAgent(preparation.pid))).toBe(false);
    expect
      .soft(journal.mock.calls.flat().map(String).join('\n'))
      .toMatch(
        /(?:préparation|SIGKILL).*(?:délai|close|sortie|2000)|(?:délai|close|sortie).*(?:préparation|SIGKILL)/i,
      );
  } finally {
    vi.useRealTimers();
    signaux.mockRestore();
    // Le faux processus reste vivant jusqu’ici pour garder son flux ouvert.
    tuer(-preparation.pid, 'SIGKILL');
    await resultat;
  }
  expect(await resultat).toEqual([{ status: 'fulfilled', value: undefined }]);
  await t.attendreLancement(2);
}, 12_000);

test('le tic suivant attend le close du groupe non récolté après SIGKILL', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  t.resister();
  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  await t.attendreTour(preparation.pid);
  t.nePlusResister();

  const emettre = ChildProcess.prototype.emit;
  let livrerClose: (() => void) | undefined;
  const differer = vi.spyOn(ChildProcess.prototype, 'emit').mockImplementation(function (
    this: ChildProcess,
    evenement: string | symbol,
    ...args: unknown[]
  ) {
    if (this.pid === preparation.pid && evenement === 'close') {
      livrerClose = () => {
        Reflect.apply(emettre, this, [evenement, ...args]);
      };
      return true;
    }
    return Reflect.apply(emettre, this, [evenement, ...args]);
  });
  const signaux = vi.spyOn(process, 'kill');
  const lancements = vi.spyOn(AgentManager.prototype, 'lancerPreparation');
  try {
    await t.designer(autre);
    expect(livrerClose).toBeDefined();
    expect(signaux).toHaveBeenCalledWith(-preparation.pid, 'SIGKILL');

    await t.tic();
    expect.soft(t.lire()).toMatchObject({ raisonArret: 'preparation_non_recoltee', tentatives: 0 });
    expect.soft(lancements).not.toHaveBeenCalled();

    livrerClose!();
    livrerClose = undefined;
    await t.tic();
    await t.attendreLancement(2);
    expect(lancements).toHaveBeenCalledTimes(1);
    expect(t.lire()).toMatchObject({ raisonArret: null, tentatives: 1 });
    expect(
      signaux.mock.calls.filter(
        ([pid, signal]) => pid === -preparation.pid && signal === 'SIGKILL',
      ),
    ).toHaveLength(1);
  } finally {
    differer.mockRestore();
    livrerClose?.();
  }
}, 15_000);
