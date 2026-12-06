import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { SwairmPr } from '../src/daemon/swairm/pr.js';
import { issueRunToken } from '../src/daemon/security.js';
import { startTestDaemon, type TestDaemon } from './helpers/daemon.js';
import { parseConfig } from '../src/daemon/config.js';
import { creerFauxProxy } from './fixtures/faux-proxy.js';

let daemon: TestDaemon | undefined;
afterEach(async () => {
  await daemon?.d.stop();
  daemon = undefined;
});

test('route commits : admin seulement, 404 sans lien', async () => {
  daemon = await startTestDaemon();
  const url = '/api/swairm/board/1/commits';
  const h = { host: daemon.headers.host! };
  expect((await daemon.d.app.inject({ url, headers: h })).statusCode).toBe(401);
  const jeton = issueRunToken(daemon.d.auth, 'run-test');
  expect(
    (await daemon.d.app.inject({ url, headers: { ...h, authorization: `Bearer ${jeton}` } }))
      .statusCode,
  ).toBe(403);
  expect((await daemon.d.app.inject({ url, headers: daemon.headers })).statusCode).toBe(404);
});

test('route : lien unique, conflit et plusieurs sujets, sans lecture PR si ambigu', async () => {
  for (const [cards, statut] of [
    [[{ id: 1, body: 'Swairm: exemple/depot#feat/exemple' }], 200],
    [[{ id: 1, body: 'sans lien' }], 404],
    [[{ id: 1, body: 'Swairm: exemple/depot#feat/exemple\nSwairm: exemple/depot#autre' }], 404],
    [
      [
        { id: 1, body: 'Swairm: exemple/depot#feat/exemple' },
        { id: 2, body: 'Swairm: exemple/depot#feat/exemple' },
      ],
      404,
    ],
  ] as const) {
    const proxy = await creerFauxProxy({
      reponse: { ok: true, status: 200, body: { cards, searched: cards.length } },
    });
    const lire = vi.spyOn(SwairmPr.prototype, 'lire').mockResolvedValue({
      pr: null,
      commits: [],
      etat: 'ok',
    });
    try {
      const { mesh } = parseConfig(`mesh:
  cell: peer-a
  bin: ${join(import.meta.dirname, 'fixtures/fake-swarph.sh')}
  gateway: https://example.com
  proxySocket: ${proxy.socket}
  inboxLog: ${join(dirname(proxy.socket), 'inbox.log')}
`);
      daemon = await startTestDaemon(undefined, { config: { mesh } });
      const r = await daemon.d.app.inject({
        url: '/api/swairm/board/1/commits',
        headers: daemon.headers,
      });
      expect(r.statusCode).toBe(statut);
      expect(lire).toHaveBeenCalledTimes(statut === 200 ? 1 : 0);
      if (statut === 200) {
        expect(lire).toHaveBeenCalledWith('exemple/depot', 'feat/exemple');
        expect(r.json()).toEqual({ pr: null, commits: [], etat: 'ok' });
      }
    } finally {
      lire.mockRestore();
      await daemon?.d.stop();
      daemon = undefined;
      await proxy.fermer();
    }
  }
});

test('config github.bin : défaut PATH, chemin et validation stricte', () => {
  expect(parseConfig('').github.bin).toBe('');
  const bin = join(tmpdir(), 'faux-gh');
  expect(parseConfig(`github:\n  bin: ${JSON.stringify(bin)}`).github.bin).toBe(bin);
  for (const texte of ['github: non', 'github:\n  bin: 42', 'github:\n  inconnu: true'])
    expect(() => parseConfig(texte)).toThrow();
});
