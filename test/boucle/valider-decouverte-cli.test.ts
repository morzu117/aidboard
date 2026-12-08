import { afterEach, expect, test, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';

const serveur = 'https://example.com';
const route = '/api/topics/tp_1/boucle/valider-decouverte';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each([
  { statut: 200, corps: { phase: 'plan' }, code: 0 },
  { statut: 202, corps: { confirmation: 'confirmation-fictive' }, code: 0 },
  { statut: 409, corps: { error: 'questions_ouvertes' }, code: 1 },
])('la CLI valide la découverte et traite le statut $statut', async ({ statut, corps, code }) => {
  vi.stubEnv('AID_URL', serveur);
  vi.stubEnv('AID_TOKEN', 'jeton-fictif');
  const appel = vi.fn(() => Promise.resolve(Response.json(corps, { status: statut })));
  vi.stubGlobal('fetch', appel);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => {});

  expect.soft(await runBoucle(['valider-decouverte', 'tp_1'])).toBe(code);
  expect(appel).toHaveBeenCalledWith(serveur + route, expect.objectContaining({ method: 'POST' }));
  if (statut === 409) expect(erreur.mock.calls.flat().join(' ')).toContain('questions_ouvertes');
});
