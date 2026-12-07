import { afterEach, expect, test, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';
import { lirePassage } from '../../src/shared/aid-passage.js';
import { passageDev, passageEscalade, passagePlan } from '../helpers/passages-boucle.js';

const origine = 'https://example.com';
const sujet = 'tp_1';
const passages = [passagePlan, passageEscalade, passageDev];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function preparer(corps: object, status = 200) {
  vi.stubEnv('AID_URL', origine);
  vi.stubEnv('AID_TOKEN', 'jeton-fictif');
  const appel = vi.fn(() => Promise.resolve(Response.json(corps, { status })));
  vi.stubGlobal('fetch', appel);
  const sortie = vi.spyOn(console, 'log').mockImplementation(() => {});
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { appel, sortie, erreur };
}

test('passages affiche une ligne par enveloppe, dans l’ordre de l’API', async () => {
  const { appel, sortie } = preparer({ phase: 'livraison_prete', passages });
  expect(await runBoucle(['passages', sujet])).toBe(0);
  expect(appel).toHaveBeenCalledExactlyOnceWith(
    `${origine}/api/topics/${sujet}/boucle`,
    expect.objectContaining({ method: 'GET' }),
  );
  const lignes = sortie.mock.calls.flat().join('\n').trim().split(/\r?\n/);
  expect(lignes).toHaveLength(passages.length);
  for (const [index, { action, outcome, tete, evidence }] of passages.entries()) {
    expect(lignes[index]).toContain(action);
    expect(lignes[index]).toContain(outcome);
    expect(lignes[index]?.replace(evidence, '')).toMatch(new RegExp(`\\b${tete.slice(0, 7)}\\b`));
    expect(lignes[index]).toContain(evidence);
  }
}, 20_000);

test('passages --json restitue les enveloppes telles quelles et lisibles', async () => {
  const { sortie } = preparer({ phase: 'livraison_prete', passages });
  expect(await runBoucle(['passages', '--json', sujet])).toBe(0);
  const liste: unknown[] = JSON.parse(sortie.mock.calls.flat().join('\n'));
  expect(liste).toEqual(passages);
  for (const passage of liste) {
    expect(lirePassage(JSON.stringify(passage))).toEqual({ ok: true, passage });
  }
}, 20_000);

test.each([
  { phase: null, message: /aucune boucle/i },
  { phase: 'livraison_prete', message: /aucun passage/i },
])(
  'passages explique la liste vide (phase $phase)',
  async ({ phase, message }) => {
    const { sortie, erreur } = preparer({ phase, passages: [] });
    expect(await runBoucle(['passages', sujet])).toBe(0);
    expect(sortie.mock.calls.flat().join('\n')).toMatch(message);
    expect(erreur).not.toHaveBeenCalled();

    sortie.mockClear();
    expect(await runBoucle(['passages', sujet, '--json'])).toBe(0);
    expect(JSON.parse(sortie.mock.calls.flat().join('\n'))).toEqual([]);
    expect(erreur).not.toHaveBeenCalled();
  },
  20_000,
);

test('passages signale le sujet inconnu sur stderr avec le code 1', async () => {
  const { erreur, sortie } = preparer({ error: 'Sujet inconnu' }, 404);
  expect(await runBoucle(['passages', sujet])).toBe(1);
  expect(erreur.mock.calls.flat().join('\n')).toContain('Sujet inconnu');
  expect(sortie).not.toHaveBeenCalled();
}, 20_000);
