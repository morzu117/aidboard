// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { afterEach, expect, test } from 'vitest';
import { Sujet } from '../../web/src/ecrans/Sujet.js';
import { json, setup, snapshot, topic, ws } from './helpers.js';

const route = '/api/topics/tp_1/boucle';
const compteur = (somme: number, inconnues = 0) => ({ somme, inconnues });
const quotas = { allowed_warning: { five_hour: { nombre: 1, resetsAt: null } } };

function etape(
  type: string,
  dureeMs: number,
  tours: number,
  entree: number | null,
  sortie: number,
) {
  return {
    type,
    tentative: 1,
    agentId: null,
    debut: 1000,
    fin: 1000 + dureeMs,
    echeance: null,
    issue: 'pass',
    mesures: {
      dureeMs,
      tours,
      tempsActifMs: { cli: dureeMs, daemon: null },
      jetons: {
        inputTokens: entree === null ? compteur(0, 1) : compteur(entree),
        outputTokens: compteur(sortie),
        cacheReadInputTokens: compteur(0, 1),
        cacheWriteInputTokens: compteur(4),
      },
      coutUsd: compteur(0.25),
      quotas,
    },
  };
}

async function ouvrir() {
  const plan = etape('plan', 351, 2, 137, 23);
  const dev = etape('dev', 427, 3, 169, 37);
  const historique = [plan, dev];
  const h = setup(
    <Routes>
      <Route path="/sujets/:topicId" element={<Sujet />} />
    </Routes>,
    snapshot({ workspaces: [ws()], topics: [topic()] }),
    '/sujets/tp_1',
    {
      [`GET ${route}`]: json(200, {
        phase: 'livraison_prete',
        etapeCourante: null,
        historique,
        plan: null,
        escalade: null,
        mesures: {
          tempsParEtapeMs: { plan: 351, dev: 427 },
          interventionsHumaines: 1,
          redevs: 0,
        },
      }),
      [`GET ${route}/mesures`]: json(200, {
        cumul: {
          tempsMachineMs: compteur(977),
          tours: compteur(6),
          jetons: {
            inputTokens: compteur(306, 1),
            outputTokens: compteur(91),
          },
          coutUsd: compteur(0.75),
          quotas: { allowed_warning: { five_hour: { nombre: 3, resetsAt: null } } },
        },
        etats: { livrees: 1, arretees: 1, escalades: 0 },
        boucles: [
          {
            id: 'b_livree',
            phase: 'livraison_prete',
            mesures: { tempsMachineMs: 778 },
            etapes: historique,
          },
          {
            id: 'b_arretee',
            phase: 'arretee',
            mesures: { tempsMachineMs: 199 },
            etapes: [etape('plan', 199, 1, null, 31)],
          },
        ],
      }),
    },
  );
  await userEvent.click(await screen.findByRole('button', { name: /^Boucle$/ }));
  return h;
}

afterEach(cleanup);

test('chaque étape de l’historique affiche sa durée, ses tours, ses jetons et ses quotas', async () => {
  await ouvrir();
  const historique = within(await screen.findByTestId('boucle-historique'));
  const lignes = historique.getAllByRole('listitem');
  for (const [libelle, duree, tours, entree, sortie] of [
    ['Plan', 351, 2, 137, 23],
    ['Dev', 427, 3, 169, 37],
  ] as const) {
    const ligne = lignes.find((element) => element.textContent?.startsWith(libelle));
    expect(ligne, libelle).toBeDefined();
    const texte = ligne?.textContent;
    expect.soft(texte, libelle).toMatch(new RegExp(`\\b${duree}\\s*ms\\b`, 'i'));
    expect
      .soft(texte, libelle)
      .toMatch(new RegExp(`${tours}\\s*tours?|tours?\\D*${tours}\\b`, 'i'));
    expect.soft(texte, libelle).toMatch(new RegExp(`\\b${entree}\\b`));
    expect.soft(texte, libelle).toMatch(new RegExp(`\\b${sortie}\\b`));
    expect.soft(texte, libelle).toMatch(/\b4\b/);
    expect.soft(texte, libelle).toMatch(/quota/i);
    expect.soft(texte, libelle).toMatch(/allowed_warning|avertissement/i);
    expect.soft(texte, libelle).toContain('—');
  }
});

test('le bloc Ce sujet montre le cumul partiel et libelle le coût équivalent API', async () => {
  const h = await ouvrir();
  const titre = await screen.findByRole('heading', { name: /^Ce sujet$/ });
  expect(h.calls).toContainEqual(
    expect.objectContaining({ method: 'GET', url: `${route}/mesures` }),
  );
  const bloc = titre.closest('section, article, div');
  expect(bloc).toBeTruthy();
  expect(bloc?.textContent).toMatch(/≥\s*306\s*\(1 inconnue[s]?\)/);
  expect(bloc?.textContent).toMatch(/\b91\b/);
  expect(bloc?.textContent).toMatch(/équivalent API/i);
  expect(bloc?.textContent).toMatch(/\b0[,.]75\b/);
});
