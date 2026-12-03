// @vitest-environment jsdom
import { cleanup, screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Livraison } from '../../web/src/ecrans/Livraison.js';
import { resetNavCacheForTests } from '../../web/src/ui/Nav.js';
import { base, preuve, routeBoucle, tete, vueMergee } from '../helpers/preuves-boucle.js';
import { json, setup, snapshot, topic, ws } from './helpers.js';

beforeEach(resetNavCacheForTests);
afterEach(cleanup);

function ouvrir(fusionne: boolean) {
  const fichier = 'hors-scope.txt';
  setup(
    <Routes>
      <Route path="/sujets/:topicId/livraison" element={<Livraison />} />
    </Routes>,
    snapshot({
      workspaces: [ws()],
      topics: [topic({ prNumber: 7, state: fusionne ? 'merged' : 'review' })],
      actions: [
        {
          id: 'ac_lecture',
          topicId: 'tp_1',
          workspaceId: 'ws_1',
          action: 'pr.rafraichir',
          state: 'succeeded',
          exitCode: 0,
          result: {
            number: 7,
            url: 'https://example.com/exemple/depot/pull/7',
            state: fusionne ? 'MERGED' : 'OPEN',
            headRefOid: tete,
            baseRefName: 'main',
            mergeable: 'MERGEABLE',
            statusCheckRollup: [],
            reviews: [],
          },
          startedAt: '2026-12-02T10:00:00Z',
          finishedAt: '2026-12-02T10:00:01Z',
        },
      ],
    }),
    '/sujets/tp_1/livraison',
    {
      'GET /api/nav': json(200, {
        groups: [],
        placements: [],
        prefs: { reduit: false, rangement: 'etat' },
      }),
      'GET /api/topics/tp_1/git/livraison': json(200, {
        head: tete,
        base: 'main',
        mergeBase: base,
        empreinte: 'abcd1234',
        files: [{ path: fichier, status: 'A', additions: 1, deletions: 0 }],
        additions: 1,
        deletions: 0,
        horsPerimetre: fusionne ? [] : [fichier],
      }),
      'POST /api/topics/tp_1/actions/pr.rafraichir': json(202, { actionId: 'ac_lecture' }),
      [`GET ${routeBoucle}`]: json(
        200,
        fusionne
          ? vueMergee
          : {
              ...vueMergee,
              phase: 'livraison_prete',
              livraison: 'humain',
              historique: [],
              conditions: [],
              shaMerge: null,
            },
      ),
    },
  );
  return fichier;
}

test('la Livraison attribue le merge au daemon et montre le bloc de preuves', async () => {
  ouvrir(true);
  expect(await screen.findByText(/mergé par le daemon/i)).toBeTruthy();
  const bloc = document.getElementById('preuves');
  expect(bloc).not.toBeNull();
  expect(bloc?.textContent).toContain('aid-preuve/1');
  expect(bloc?.textContent).toContain(preuve.patch_id);
});

test('en mode humain, un diff hors périmètre est signalé et le merge reste actif', async () => {
  const fichier = ouvrir(false);
  const bouton = await screen.findByRole<HTMLButtonElement>('button', {
    name: /autoriser le merge/i,
  });
  await waitFor(() => expect(bouton.disabled).toBe(false));
  const avertissement = await screen.findByTestId('livraison-hors-perimetre');
  expect(avertissement.textContent).toMatch(/hors (?:du )?périmètre/i);
  expect(avertissement.textContent).toContain(fichier);
});
