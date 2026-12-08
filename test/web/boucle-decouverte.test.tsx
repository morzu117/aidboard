// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { afterEach, expect, test } from 'vitest';
import { Sujet } from '../../web/src/ecrans/Sujet.js';
import { json, setup, snapshot, topic, ws } from './helpers.js';

afterEach(cleanup);

const route = '/api/topics/tp_1/boucle';
const questions = ['Quel format faut-il ?', 'Quel public doit lire le carnet ?'];

async function ouvrir(vue: Record<string, unknown>) {
  setup(
    <Routes>
      <Route path="/sujets/:topicId" element={<Sujet />} />
    </Routes>,
    snapshot({ workspaces: [ws()], topics: [topic()] }),
    '/sujets/tp_1',
    {
      [`GET ${route}`]: json(200, {
        etapeCourante: null,
        historique: [],
        plan: null,
        escalade: null,
        mesures: { tempsParEtapeMs: {}, interventionsHumaines: 0, redevs: 0 },
        ...vue,
      }),
    },
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Boucle' }));
}

test('affiche le libellé Découverte pour la phase decouverte', async () => {
  await ouvrir({ phase: 'decouverte' });
  expect((await screen.findByTestId('boucle-phase')).textContent).toBe('Découverte');
});

test('ouvre le formulaire de réponse existant quand les questions arrivent dans les constats', async () => {
  await ouvrir({
    phase: 'escalade',
    escalade: { raison: 'questions_decouverte', constats: questions },
  });
  for (const question of questions) expect(await screen.findByText(question)).toBeTruthy();
  const champ = screen.getByRole('textbox', { name: 'Réponse' });
  const envoyer = screen.getByRole('button', { name: 'Envoyer la réponse' });
  expect(champ.getAttribute('data-node')).toBeTruthy();
  expect(envoyer.getAttribute('data-node')).toBeTruthy();
  expect(envoyer).toHaveProperty('disabled', true);
  await userEvent.type(champ, 'Un tableau pour les lecteurs.');
  expect(envoyer).toHaveProperty('disabled', false);
});
