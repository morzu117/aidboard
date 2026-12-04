import { expect, onTestFinished, test, vi } from 'vitest';
import { courant, minute, preparer } from './temoin-preparation.js';

test.each([
  { statut: 'allowed', age: 2 * minute - 1, motif: null },
  { statut: 'allowed', age: 2 * minute, motif: 'quota_inconnu' },
  { statut: 'allowed', age: -1, motif: 'quota_inconnu' },
  { statut: 'allowed_warning', age: 0, motif: 'quota_depasse' },
  { statut: 'rejected', age: 0, motif: 'quota_depasse' },
] as const)('quota Claude $statut, âge $age ms → $motif', async ({ statut, age, motif }) => {
  const t = await preparer({ quotaClaude: statut, quotaMax: 1, quotaAgeMax: 2 });
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(t.heure());
  await t.service.lancer(courant);
  await t.finirPlan();
  expect(t.lancements().map(({ genre }) => genre)).toEqual(['claude']);

  t.avancer(age);
  vi.setSystemTime(t.heure());
  await t.designer();
  await t.tic();

  expect(t.lire().raisonArret).toBe(motif);
  if (motif === null) {
    expect((await t.attendreLancement(1)).genre).toBe('claude');
  } else {
    expect(t.lire().tentatives).toBe(0);
    expect(t.lancements()).toHaveLength(1);
  }
});

test('un relevé Codex dans le futur est inconnu', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  t.avancer(-1);
  await t.designer();
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: 'quota_inconnu', tentatives: 0 });
  expect(t.lancements()).toHaveLength(1);
});

test('le même seuil de 1 % refuse un relevé Codex à 35 %', async () => {
  const t = await preparer({ quota: 35, quotaMax: 1, quotaAgeMax: 2 });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: 'quota_depasse', tentatives: 0 });
  expect(t.lancements().map(({ genre }) => genre)).toEqual(['codex']);
});
