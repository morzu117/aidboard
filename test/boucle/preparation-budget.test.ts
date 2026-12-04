import { expect, test } from 'vitest';
import { courant, minute, preparer } from './temoin-preparation.js';

test.each([
  { quota: [35, 71], age: 0, motif: 'quota_depasse' },
  { quota: 35, age: 2, motif: 'quota_inconnu' },
  { quota: null, age: 0, motif: 'quota_inconnu' },
])('quota $quota âgé de $age minute(s) : $motif', async ({ quota, age, motif }) => {
  const t = await preparer({ quota, quotaMax: 70, quotaAgeMax: 2 });
  await t.service.lancer(courant);
  await t.finirPlan();
  t.avancer(age * minute);
  await t.designer();
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: motif, tentatives: 0 });
  expect(t.lancements().map(({ genre }) => genre)).toEqual(['codex']);
});

test('un quota au seuil et encore frais autorise le fournisseur du plan', async () => {
  const t = await preparer({ quota: [90, 70], quotaMax: 70, quotaAgeMax: 2 });
  await t.service.lancer(courant);
  await t.finirPlan();
  t.avancer(2 * minute - 1);
  await t.designer();
  await t.tic();
  expect((await t.attendreLancement(1)).genre).toBe('codex');
});

test('une clé API résiduelle refuse la préparation sans repli', async () => {
  const t = await preparer({ environnementFictif: ['OPENAI_API_KEY'] });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: 'cle_api', tentatives: 0 });
  expect(t.lancements().map(({ genre }) => genre)).toEqual(['codex']);
});

test('une clé exclue par env.strip ne bloque pas la préparation', async () => {
  const t = await preparer({ environnementFictif: ['ANTHROPIC_API_KEY'] });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  await t.tic();
  expect((await t.attendreLancement(1)).environnement).not.toContain('ANTHROPIC_API_KEY');
});

test('le temps consommé avant préemption réduit la durée maximale de la tentative suivante', async () => {
  const t = await preparer({ delaiPlan: 2 });
  await t.service.lancer(courant);
  await t.finirPlan();
  const attente = t.etat().etat.etapes[0]!;
  await t.designer();
  await t.tic();
  await t.attendreLancement(1);
  t.avancer(75_000);
  await t.service.arreter(courant);
  expect.soft(t.lire().tentatives).toBe(0);

  // Le temps entre deux attentes ne consomme pas de budget d'agent.
  t.avancer(4 * minute);
  t.poserEtat('attente_go', attente);
  await t.tic();
  const reprise = await t.attendreLancement(2);
  t.avancer(44_000);
  await t.tic();
  expect(t.lire().raisonArret).toBeNull();
  expect(() => process.kill(reprise.pid, 0)).not.toThrow();
  t.avancer(1000);
  await t.tic();
  await expect.poll(() => t.lire().raisonArret, { timeout: 1000 }).toBe('budget_epuise');
  expect(() => process.kill(reprise.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  expect.soft(t.lire().tentatives).toBe(1);
  expect(t.mesures()).toEqual([
    expect.objectContaining({ dureeMs: 75_000 }),
    expect.objectContaining({ dureeMs: 45_000 }),
  ]);
  await t.tic();
  expect(t.lancements()).toHaveLength(3);
}, 16_000);

test('trois préemptions laissent toutes les tentatives disponibles et cumulent le temps agent', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  const attente = t.etat().etat.etapes[0]!;
  await t.designer();
  for (const numero of [1, 2, 3]) {
    await t.tic();
    const preparation = await t.attendreLancement(numero);
    await t.attendreTour(preparation.pid);
    t.avancer(1000);
    await t.service.arreter(courant);
    expect.soft(t.lire()).toMatchObject({ tentatives: 0, tempsAgentMs: numero * 1000 });
    t.poserEtat('attente_go', attente);
  }
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: null, tempsAgentMs: 3000 });
  await t.attendreLancement(4);
  expect(t.mesures()).toHaveLength(3);
  expect(t.lancements()).toHaveLength(5);
}, 22_000);

test('un refus de quota pendant la tentative l’arrête et ses mesures restent séparées', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  const mesuresBoucle = t.service.lireMesures(courant);
  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  await t.attendreTour(preparation.pid);
  const refus = {
    type: 'quota',
    statut: 'rejected',
    kind: 'usageLimitExceeded',
    resetsAt: 2_000_000_000,
  } as const;
  await t.service.traiterEvenementAgent(t.idAgent(preparation.pid), refus);
  expect(t.lire()).toMatchObject({ raisonArret: 'quota_depasse', tentatives: 1 });
  expect(() => process.kill(preparation.pid, 0)).toThrow(
    expect.objectContaining({ code: 'ESRCH' }),
  );
  expect(t.mesures()).toEqual([
    expect.objectContaining({
      quotas: { rejected: { usageLimitExceeded: { nombre: 1, resetsAt: refus.resetsAt } } },
    }),
  ]);
  expect(t.service.lireMesures(courant)).toEqual(mesuresBoucle);
  await t.tic();
  expect(t.lancements()).toHaveLength(2);
});

test.each([45, 'invalide'])(
  'delais.plan à %s donne 30 minutes de préparation',
  async (delaiPlan) => {
    const t = await preparer({ delaiPlan });
    await t.service.lancer(courant);
    await t.finirPlan();
    await t.designer();
    expect.soft(t.lire().budgetAgentMs).toBe(30 * minute);
    await t.tic();
    await t.attendreLancement(1);
    t.avancer(30 * minute - 1);
    await t.tic();
    expect(t.lire().raisonArret).toBeNull();
    t.avancer(1);
    await t.tic();
    expect(t.lire().raisonArret).toBe('budget_epuise');
  },
);
