// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { Boucle } from '../../web/src/ecrans/Boucle.js';
import { routeBoucle, vueMergee } from '../helpers/preuves-boucle.js';
import { json, setup, snapshot, topic } from './helpers.js';

const brouillon = '# Note\n\nVersion provisoire.';
const plan = '# Note\n\nVersion définitive.';
const preparation = {
  sujetId: 'tp_2',
  enCours: false,
  tentatives: 2,
  raisonArret: null,
  tempsAgentMs: 93_000,
  budgetAgentMs: 1_800_000,
  dernierePreemptionMs: 487,
  mesures: [{ dureeMs: 93_000, tours: 2, preemptionMs: 487 }],
  brouillon,
};

afterEach(cleanup);

async function ouvrir(projection: object, bilan: object = preparation) {
  setup(
    <Boucle sujetId="tp_1" />,
    snapshot({ topics: [topic(), topic({ id: 'tp_2', title: 'Sujet suivant fictif' })] }),
    '/',
    {
      [`GET ${routeBoucle}`]: json(200, {
        ...vueMergee,
        phase: 'attente_go',
        historique: [],
        conditions: [],
        plan,
        ...projection,
      }),
      'GET /api/boucle/preparation': json(200, bilan),
    },
  );
  await screen.findByRole('button', { name: 'GO' });
}

test.each([
  { enCours: true, raisonArret: null, etat: /en cours/i },
  { enCours: false, raisonArret: 'quota_depasse', etat: /arrêtée/i },
])('la vue donne le bilan de la préparation ($etat)', async ({ enCours, raisonArret, etat }) => {
  await ouvrir({}, { ...preparation, enCours, raisonArret });
  const vue = within(await screen.findByRole('region', { name: 'Préparation' }));
  expect(vue.getByText('Sujet suivant fictif')).toBeTruthy();
  expect(vue.getByText(etat)).toBeTruthy();
  if (raisonArret) expect(vue.getByText(/quota dépassé/i)).toBeTruthy();
  expect(vue.getByText(/tentatives\s*:\s*2/i)).toBeTruthy();
  expect(vue.getByText(/1\s*min\s*33\s*s.*30\s*min/i)).toBeTruthy();
  expect(vue.getByText(/dernière préemption.*487\s*ms/i)).toBeTruthy();
  expect(vue.getByText(/Version provisoire/)).toBeTruthy();
});

test('au GO, le diff montre séparément la ligne retirée et la ligne ajoutée', async () => {
  await ouvrir({ brouillonInitial: brouillon });
  const ecart = within(await screen.findByRole('region', { name: 'Écart avec le brouillon' }));
  expect(ecart.getByText(/^-\s*Version provisoire\.$/)).toBeTruthy();
  expect(ecart.getByText(/^\+\s*Version définitive\.$/)).toBeTruthy();
});

test('au GO, un plan inchangé est signalé', async () => {
  await ouvrir({ brouillonInitial: plan });
  const ecart = within(await screen.findByRole('region', { name: 'Écart avec le brouillon' }));
  expect(ecart.getByText(/identique au brouillon/i)).toBeTruthy();
});

test('au GO, aucune comparaison sans brouillon propre à cette boucle', async () => {
  await ouvrir({ brouillonInitial: null });
  expect(screen.queryByRole('region', { name: 'Écart avec le brouillon' })).toBeNull();
  expect(screen.queryByText(/identique au brouillon/i)).toBeNull();
});
