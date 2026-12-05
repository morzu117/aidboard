// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { Boucle } from '../../web/src/ecrans/Boucle.js';
import { json, setup, snapshot } from './helpers.js';

afterEach(cleanup);

test.each([
  {
    vue: {
      changements: [{ etape: 'dev', raison: 'agent_absent', rang: 1, fournisseur: 'codex' }],
    },
    message: /Échelon 1.*codex.*(absent|indisponible|non installé)/i,
  },
  {
    vue: { revueFournisseurUnique: true },
    message: /revue.*(seul fournisseur|fournisseur unique)/i,
  },
])('la vue signale $message', async ({ vue, message }) => {
  setup(<Boucle sujetId="tp_1" />, snapshot(), '/', {
    'GET /api/topics/tp_1/boucle': json(200, {
      phase: 'revue',
      etapeCourante: { type: 'revue', tentative: 1, echelle: null, issue: null },
      historique: [],
      plan: null,
      escalade: null,
      mesures: { tempsParEtapeMs: {}, interventionsHumaines: 1, redevs: 1 },
      ...vue,
    }),
  });
  await screen.findByRole('heading', { name: 'Revue' });
  expect(await screen.findByText(message)).toBeTruthy();
});
