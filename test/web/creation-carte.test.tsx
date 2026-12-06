// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { EcrireAuMesh } from '../../web/src/ui/EcrireAuMesh.js';
import { AVERTISSEMENT_CREATION } from '../../src/shared/ecritures.js';
import { FakeSocket, json, setup, snapshot } from './helpers.js';

const date = '2026-11-15T10:00:00Z';
const ok = <T,>(data: T) => ({ ok: true, data, readAt: date, schemaVersion: null });
const ligne = 'Swairm: exemple/depot#41';
function etat(proxyConfigure = true, ecritures = true) {
  return snapshot({
    mesh: {
      state: {
        proxyConfigure,
        ecritures,
        superviseur: null,
        connected: true,
        tailscale: 'running',
        monitor: 'running',
        pending: 0,
        since: null,
        cell: 'cell-test',
      },
      inbox: [],
      tailscaleManage: false,
    },
  });
}
const routes = {
  'GET /api/board/projects': json(
    200,
    ok([
      { id: 17, title: 'Projet exemple', slug: 'exemple', status: 'active', author: 'cell-test' },
    ]),
  ),
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('projet sans défaut, ligne fixe, titre modifiable et paramètres complets', async () => {
  const h = setup(
    <EcrireAuMesh
      mesh="principal"
      action="carte.creer"
      valeurs={{ titre: '<b>Un sujet</b>', ligneSwairm: ligne }}
      onClose={() => {}}
    />,
    etat(),
    '/',
    {
      ...routes,
      'POST /api/swarph/ecrire/apercu': json(200, {
        ok: true,
        aBlanc: true,
        argv: [],
        resume: 'Création de carte dans le projet #17',
        texte: ligne,
        rappel: null,
      }),
    },
  );
  await waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
  act(() => FakeSocket.all[0]!.open());
  const choix = await screen.findByRole('combobox', { name: 'Projet' });
  expect(choix).toHaveProperty('value', '');
  const bouton = screen.getByRole('button', { name: "Voir l'aperçu" });
  expect(bouton).toHaveProperty('disabled', true);
  expect(screen.getByText(ligne).tagName).toBe('P');
  expect(screen.queryByRole('textbox', { name: /Swairm/ })).toBeNull();
  await screen.findByRole('option', { name: 'Projet exemple (#17)' });
  fireEvent.change(choix, { target: { value: '17' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Titre' }), {
    target: { value: 'Autre titre' },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Texte facultatif' }), {
    target: { value: 'Du texte' },
  });
  fireEvent.click(bouton);
  expect(await screen.findByText(AVERTISSEMENT_CREATION)).toBeTruthy();
  expect(h.calls.find((c) => c.url === '/api/swarph/ecrire/apercu')?.body).toEqual({
    mesh: 'principal',
    action: 'carte.creer',
    params: {
      projet: 17,
      projetNom: 'Projet exemple',
      titre: 'Autre titre',
      corps: `${ligne}\n\nDu texte`,
    },
  });
  expect(screen.queryByRole('button', { name: 'Copier la commande' })).toBeNull();
});

test.each(['succes', 'echec', 'attente'] as const)(
  'résultat du téléphone : %s, message du daemon et suite',
  async (issue) => {
    const incertain = issue !== 'succes';
    const envoye = vi.fn();
    const relire = vi.fn();
    const message =
      issue === 'attente'
        ? 'Création incertaine : A-I-D relira le board dans une minute.'
        : incertain
          ? 'Création incertaine : relire le board.'
          : 'Carte créée : #81.';
    const h = setup(
      <EcrireAuMesh
        mesh="principal"
        action="carte.creer"
        valeurs={{ titre: 'Un sujet', ligneSwairm: ligne }}
        onClose={() => {}}
        onEnvoye={envoye}
        onRelire={relire}
      />,
      etat(),
      '/',
      {
        ...routes,
        'POST /api/swarph/ecrire/apercu': json(200, {
          ok: true,
          aBlanc: true,
          argv: [],
          resume: 'Création de carte dans le projet #17',
          texte: ligne,
          rappel: null,
        }),
        'POST /api/swarph/ecrire/envoyer': json(202, { confirmation: 'creation-test' }),
        'GET /api/confirmations': json(200, {
          ouvertes: [],
          recentes: [
            {
              id: 'creation-test',
              classe: 'toujours',
              etat: 'acceptee',
              resultat: incertain ? 'echouee' : 'executee',
              envoi: {
                code: incertain ? 'upstream_ambiguous' : 'succes',
                message:
                  issue === 'attente'
                    ? 'Création incertaine : la carte a peut-être été créée.'
                    : message,
                id: incertain ? undefined : 81,
                relecture: incertain ? issue : undefined,
                enVol: incertain,
                cree: !incertain,
                open_obligations: [],
              },
            },
          ],
        }),
      },
    );
    await waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
    act(() => FakeSocket.all[0]!.open());
    await screen.findByRole('option', { name: 'Projet exemple (#17)' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Projet' }), { target: { value: '17' } });
    fireEvent.click(screen.getByRole('button', { name: "Voir l'aperçu" }));
    fireEvent.click(await screen.findByRole('button', { name: 'Envoyer' }));
    await screen.findByText(message, { exact: false });
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.queryByText('Exécutée')).toBeNull();
    expect(screen.queryByText('Le board a été relu : aucune carte ne porte ce sujet.')).toBeNull();
    expect(h.calls.find((c) => c.url === '/api/swarph/ecrire/envoyer')?.body).toEqual({
      mesh: 'principal',
      action: 'carte.creer',
      params: { projet: 17, projetNom: 'Projet exemple', titre: 'Un sujet', corps: ligne },
    });
    if (incertain) {
      expect(envoye).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Relire le board' }));
      expect(relire).toHaveBeenCalledOnce();
    } else expect(envoye).toHaveBeenCalledOnce();
  },
);
