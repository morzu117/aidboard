import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { issueRunToken } from '../src/daemon/security.js';
import { startTestDaemon, type TestDaemon } from './helpers/daemon.js';

let t: TestDaemon | undefined;
let dossier: string;
afterEach(async () => {
  await t?.d.stop();
  t = undefined;
  vi.unstubAllEnvs();
  if (dossier) rmSync(dossier, { recursive: true, force: true });
});
async function demarrer(
  mode = 'ok',
  binSwairm = join(import.meta.dirname, 'fixtures/fake-swairm.sh'),
) {
  dossier = mkdtempSync(join(tmpdir(), 'aid-ask-routes-'));
  const log = join(dossier, 'argv');
  const lance = join(dossier, 'lance');
  const bin = join(dossier, 'bin');
  mkdirSync(bin);
  symlinkSync('/usr/bin/git', join(bin, 'git'));
  const enveloppe = JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: JSON.stringify({ reponses: [{ n: 1, verdict: 'oui', justification: 'Exemple' }] }),
  });
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh
/bin/cat > /dev/null
printf '%s' "$PWD" > "$HOME/lance"
if [ '${mode}' = lent ]; then exec /bin/sleep 60; fi
printf '%s' '${enveloppe}'
`,
    { mode: 0o700 },
  );
  vi.stubEnv('HOME', dossier);
  vi.stubEnv('PATH', bin);
  vi.stubEnv('FAKE_SWAIRM_LOG', log);
  t = await startTestDaemon(join(dossier, 'aid'), {
    config: { swairm: { bin: binSwairm } },
  });
  return { log, lance };
}
const demande = { question: 'Faut-il vérifier ?', n: 1, modeles: ['sonnet'] };
const envoyer = (confirmation = true, payload: object = demande, url = '/api/swairm/ask') =>
  t!.d.app.inject({
    method: 'POST',
    url,
    headers: { ...t!.headers, ...(confirmation ? { 'X-AID-Confirm': 'ask' } : {}) },
    payload,
  });

test('403 sans confirmation et 400 invalides : aucun processus ; lectures et état', async () => {
  const { log, lance } = await demarrer();
  expect((await envoyer(false)).statusCode).toBe(403);
  expect((await envoyer(true, { ...demande, n: 6 })).statusCode).toBe(400);
  expect(
    (await t!.d.app.inject({ url: '/api/swairm/asks/invalide', headers: t!.headers })).statusCode,
  ).toBe(400);
  expect(existsSync(lance)).toBe(false);
  expect(
    (await t!.d.app.inject({ url: '/api/swairm/ask/etat', headers: t!.headers })).json(),
  ).toEqual({ enCours: false, depuis: null, budgetUsd: 0.5, verifications: {} });
  const idHistorique = '20261109T071500Z-3f2a';
  const historique = join(dossier, '.swairm', 'asks');
  mkdirSync(historique, { recursive: true });
  copyFileSync(
    join(import.meta.dirname, 'fixtures', 'swairm', `show-${idHistorique}.json`),
    join(historique, `${idHistorique}.json`),
  );
  const reponse = await envoyer();
  const resultat = reponse.json();
  expect(resultat).toMatchObject({
    ok: true,
    data: { avis: [{ modele_demande: 'claude:sonnet', etat: 'ok' }] },
  });
  const { id } = resultat.data;
  const archives = (await t!.d.app.inject({ url: '/api/swairm/asks', headers: t!.headers })).json();
  expect(archives.data.demandes.map((d: { id: string }) => d.id)).toEqual([id, idHistorique]);
  for (const identifiant of [id, idHistorique])
    expect(
      (
        await t!.d.app.inject({ url: `/api/swairm/asks/${identifiant}`, headers: t!.headers })
      ).json(),
    ).toMatchObject({ ok: true, data: { id: identifiant } });
  expect(existsSync(log)).toBe(false);
  expect(reponse.headers.deprecation).toBe('true');
  expect(reponse.headers.link).toContain('</api/avis>; rel="successor-version"');
});

test.each([
  ['/api/swairm/ask', '/api/swairm/ask/etat', '/api/swairm/ask/annuler'],
  ['/api/avis', '/api/avis/etat', '/api/avis/annuler'],
])('%s : conflit 409, état, annulation et nettoyage', async (creation, etat, annulation) => {
  const { lance } = await demarrer('lent', '');
  expect((await t!.d.app.inject({ url: etat, headers: t!.headers })).json()).toEqual({
    enCours: false,
    depuis: null,
    budgetUsd: 0.5,
    verifications: {},
  });
  const resultat = envoyer(true, demande, creation);
  try {
    for (let i = 0; i < 200 && !existsSync(lance); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(lance)).toBe(true);
    expect((await envoyer(true, demande, creation)).statusCode).toBe(409);
    expect((await t!.d.app.inject({ url: etat, headers: t!.headers })).json()).toMatchObject({
      enCours: true,
    });
    expect(
      (await t!.d.app.inject({ method: 'POST', url: annulation, headers: t!.headers })).statusCode,
    ).toBe(200);
    expect((await resultat).json()).toMatchObject({ ok: false, kind: 'annule' });
    expect(existsSync(readFileSync(lance, 'utf8'))).toBe(false);
    expect(existsSync(join(t!.home, 'avis'))).toBe(false);
  } finally {
    await t!.d.app.inject({ method: 'POST', url: '/api/swairm/ask/annuler', headers: t!.headers });
    await resultat;
  }
});

test('board Swairm réservé à l’admin, disponible sans configuration', async () => {
  t = await startTestDaemon();
  expect(
    (await t.d.app.inject({ url: '/api/swairm/board', headers: { host: t.headers.host! } }))
      .statusCode,
  ).toBe(401);
  const jeton = issueRunToken(t.d.auth, 'run-test');
  expect(
    (
      await t.d.app.inject({
        url: '/api/swairm/board',
        headers: { host: t.headers.host!, authorization: `Bearer ${jeton}` },
      })
    ).statusCode,
  ).toBe(403);
  const reponse = await t.d.app.inject({ url: '/api/swairm/board', headers: t.headers });
  expect(reponse.statusCode).toBe(200);
  expect(reponse.json()).toMatchObject({
    sujets: [],
    cartes: [],
    swairm: { etat: 'non-configure' },
  });
});

test('sans binaire Swairm, la route des avis écrit et relit le nouveau format', async () => {
  const { lance } = await demarrer('ok', '');
  expect((await envoyer(false, demande, '/api/avis')).statusCode).toBe(403);
  expect((await envoyer(true, { ...demande, n: 6 }, '/api/avis')).statusCode).toBe(400);
  expect(existsSync(lance)).toBe(false);
  const reponse = await envoyer(true, demande, '/api/avis');
  expect(reponse.statusCode).toBe(200);
  expect(reponse.json()).toMatchObject({
    ok: true,
    data: { format: 'aid-avis/1', avis: [{ modele_demande: 'claude:sonnet', etat: 'ok' }] },
  });
  const { data } = reponse.json();
  expect(JSON.parse(readFileSync(join(t!.home, 'avis', data.id + '.json'), 'utf8'))).toEqual(data);

  const idHistorique = '20261109T071500Z-3f2a';
  const historique = join(dossier, '.swairm', 'asks');
  mkdirSync(historique, { recursive: true });
  copyFileSync(
    join(import.meta.dirname, 'fixtures', 'swairm', `show-${idHistorique}.json`),
    join(historique, `${idHistorique}.json`),
  );
  const liste = await t!.d.app.inject({ url: '/api/avis', headers: t!.headers });
  expect(liste.statusCode).toBe(200);
  expect(liste.json()).toMatchObject({
    ok: true,
    data: {
      format: 'aid-avis-liste/1',
      demandes: expect.arrayContaining([
        expect.objectContaining({ id: data.id }),
        expect.objectContaining({ id: idHistorique }),
      ]),
      erreurs: [],
    },
  });
  for (const id of [data.id, idHistorique]) {
    const detail = await t!.d.app.inject({ url: `/api/avis/${id}`, headers: t!.headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ ok: true, data: { id } });
  }
});

test.each([
  ['POST', '/api/swairm/ask', '/api/avis', 403],
  ['POST', '/api/swairm/ask/annuler', '/api/avis/annuler', 200],
  ['GET', '/api/swairm/ask/etat', '/api/avis/etat', 200],
  ['GET', '/api/swairm/asks', '/api/avis', 200],
  ['GET', '/api/swairm/asks/20261109T071500Z-3f2a', '/api/avis/20261109T071500Z-3f2a', 200],
] as const)('%s %s : alias déprécié vers %s (%i)', async (method, alias, url, statut) => {
  await demarrer('ok', '');
  const ancienne = await t!.d.app.inject({ method, url: alias, headers: t!.headers });
  expect(ancienne.statusCode).toBe(statut);
  expect(ancienne.headers.deprecation).toBe('true');
  expect(ancienne.headers.link).toContain(`<${url}>; rel="successor-version"`);
  const courante = await t!.d.app.inject({ method, url, headers: t!.headers });
  expect(courante.statusCode).toBe(statut);
  expect(courante.headers.deprecation).toBeUndefined();
  const corps = (reponse: typeof ancienne) => {
    const { readAt, ...donnees } = reponse.json();
    if (readAt !== undefined) expect(Date.parse(readAt)).not.toBeNaN();
    return donnees;
  };
  expect(corps(ancienne)).toEqual(corps(courante));
});
