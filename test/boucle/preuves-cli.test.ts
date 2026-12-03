import { afterEach, expect, test, vi } from 'vitest';
import { runBoucle } from '../../src/cli/commands/boucle.js';
import { conditions, preuve, routeBoucle, shaMerge } from '../helpers/preuves-boucle.js';

const resultat = { conditions, preuve, shaMerge };
const url = 'https://example.com';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function preparer(statut: number, corps: object) {
  vi.stubEnv('AID_URL', url);
  vi.stubEnv('AID_TOKEN', 'jeton-fictif');
  const appel = vi.fn(() => Promise.resolve(Response.json(corps, { status: statut })));
  vi.stubGlobal('fetch', appel);
  const sortie = vi.spyOn(console, 'log').mockImplementation(() => {});
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { appel, sortie, erreur };
}

test('preuves affiche les quatorze conditions et le bloc aid-preuve/1', async () => {
  const { appel, sortie } = preparer(200, resultat);
  expect(await runBoucle(['preuves', 'tp_1'])).toBe(0);
  expect(appel).toHaveBeenCalledWith(
    url + routeBoucle + '/preuves',
    expect.objectContaining({ method: 'GET' }),
  );
  const texte = sortie.mock.calls.flat().join('\n');
  const debutBloc = texte.indexOf('aid-preuve/1');
  expect(debutBloc).toBeGreaterThan(0);
  const lignes = texte.slice(0, debutBloc);
  for (const { nom } of conditions) expect(lignes).toMatch(new RegExp(`\\b${nom}\\b`, 'i'));
  expect(texte.slice(debutBloc)).toContain(preuve.patch_id);
});

test('preuves --json restitue la projection de l’API sans la transformer', async () => {
  const { sortie } = preparer(200, { ...resultat, ecart: 'base_ecart' });
  expect(await runBoucle(['preuves', 'tp_1', '--json'])).toBe(0);
  expect(JSON.parse(sortie.mock.calls.flat().join('\n'))).toEqual({
    ...resultat,
    ecart: 'base_ecart',
  });
});

test('preuves signale clairement qu’un sujet n’a aucune étape merge', async () => {
  const { appel, sortie, erreur } = preparer(404, {
    error: 'Ce sujet ne possède aucune étape merge.',
  });
  expect(await runBoucle(['preuves', 'tp_1'])).not.toBe(0);
  expect(appel).toHaveBeenCalledWith(
    url + routeBoucle + '/preuves',
    expect.objectContaining({ method: 'GET' }),
  );
  expect(erreur.mock.calls.flat().join('\n')).toMatch(/aucune étape merge/i);
  expect(sortie).not.toHaveBeenCalled();
});
