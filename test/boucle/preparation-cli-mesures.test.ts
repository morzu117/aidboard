import { afterEach, expect, test, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';
import { mesuresVides } from '../../src/daemon/boucle/mesures.js';

const url = 'https://example.com';
const preparation = {
  sujetId: 'tp_2',
  enCours: false,
  tentatives: 2,
  raisonArret: 'quota_depasse',
  brouillon: '# Brouillon fictif',
  tempsAgentMs: 93_000,
  budgetAgentMs: 1_800_000,
  dernierePreemptionMs: 487,
  mesures: [
    { ...mesuresVides('plan'), dureeMs: 30_000, tours: 0, preemptionMs: 487 },
    {
      ...mesuresVides('plan'),
      dureeMs: 63_000,
      tours: 3,
      jetons: {
        inputTokens: { somme: 137, inconnues: 0 },
        outputTokens: { somme: 89, inconnues: 0 },
        cacheReadInputTokens: null,
        cacheWriteInputTokens: null,
      },
      coutUsd: { somme: 0.12, inconnues: 0 },
      quotas: { rejected: { five_hour: { nombre: 1, resetsAt: null } } },
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each([false, true])('preparation rend le bilan des tentatives (json = %s)', async (json) => {
  vi.stubEnv('AID_URL', url);
  vi.stubEnv('AID_TOKEN', 'jeton-fictif');
  const corps = { ...preparation, extension: { unite: 'ms' } };
  const appel = vi.fn(() => Promise.resolve(Response.json(corps)));
  vi.stubGlobal('fetch', appel);
  const journal = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await runBoucle(json ? ['preparation', '--json'] : ['preparation'])).toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    url + '/api/boucle/preparation',
    expect.objectContaining({ method: 'GET' }),
  );
  const texte = journal.mock.calls.flat().join('\n');
  if (json) {
    expect(JSON.parse(texte)).toEqual(corps);
  } else {
    expect(texte).toMatch(/temps d.agent[^\n]*1\s*min\s*33\s*s[^\n]*30\s*min/i);
    const tentatives = texte.split(/\btentative\s+\d+\b/i);
    expect(tentatives).toHaveLength(3);
    expect(tentatives[1]).toMatch(/durée[^\n]*30\s?000\s*ms/i);
    expect(tentatives[1]).toMatch(/tours?[^\n]*\b0\b/i);
    expect(tentatives[2]).toMatch(/durée[^\n]*63\s?000\s*ms/i);
    expect(tentatives[2]).toMatch(/tours?[^\n]*\b3\b/i);
    expect(tentatives[2]).toMatch(/jetons en entrée[^\n]*137/i);
    expect(tentatives[2]).toMatch(/jetons en sortie[^\n]*89/i);
    expect(tentatives[2]).toMatch(/coût[^\n]*0[,.]12\s*USD/i);
    expect(tentatives[2]).toMatch(/refus[^\n]*five_hour/i);
    expect(texte).toMatch(/dernière préemption[^\n]*487\s*ms/i);
  }
});
