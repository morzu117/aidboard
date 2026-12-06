import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { join } from 'node:path';
import { liensSwairm } from '../src/shared/swairm-board.js';
import { BoardReader } from '../src/daemon/mesh/board.js';
import { argumentsLectureValides } from '../src/daemon/mesh/proxy.js';
import { creerFauxProxy } from './fixtures/faux-proxy.js';

function lecteur(corps: unknown, extra = {}) {
  const read = vi.fn(async () => ({
    ok: true,
    timedOut: false,
    stdout: JSON.stringify(corps),
    stderr: '',
  }));
  return {
    read,
    board: new BoardReader({ mesh: { read }, cell: 'peer-a', log: () => undefined, ...extra }),
  };
}
const fixture = (dossier: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures', dossier, 'cards-search.json'), 'utf8'),
  ) as unknown;

test('D285 : limites, caractères, espaces, préfixe et lignes CRLF', () => {
  const ligne = (owner: string, depot: string, id: string) => `Swairm: ${owner}/${depot}#${id}`;
  expect(liensSwairm(ligne('a'.repeat(100), 'b'.repeat(100), 'c'.repeat(200)))).toHaveLength(1);
  for (const args of [
    ['a'.repeat(101), 'b', '1'],
    ['a', 'b'.repeat(101), '1'],
    ['a', 'b', '1'.repeat(201)],
    ['', 'b', '1'],
    ['a', '', '1'],
    ['a', 'b', ''],
    ['a', 'b', 'é'],
  ])
    expect(liensSwairm(ligne(args[0]!, args[1]!, args[2]!))).toEqual([]);
  for (const texte of [' Swairm: a/b#12', 'Swairm: a/b#12 ', 'swairm: a/b#12', 'Swairm:  a/b#12'])
    expect(liensSwairm(texte)).toEqual([]);
  expect(liensSwairm('Swairm: a/b#12\r\ntexte\nSwairm: a/b#123\r')).toEqual([
    { projet: 'a/b', id: '12' },
    { projet: 'a/b', id: '123' },
  ]);
});

test('recherche CLI : corps, argv, fusion, cache et longueur maximale', async () => {
  let temps = 0;
  const { board, read } = lecteur(fixture('board'), { now: () => temps });
  const resultats = await Promise.all([
    board.chercherCartes('Swairm: '),
    board.chercherCartes('Swairm: '),
  ]);
  expect(resultats[0]).toMatchObject({
    ok: true,
    data: { searched: 10, cards: [{ body: 'Swairm: exemple/depot#12' }] },
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]).toEqual([
    ['board', 'cards', 'list', '--search', 'Swairm: ', '--json', '--as', 'peer-a'],
    undefined,
  ]);
  await board.chercherCartes('Swairm: ');
  expect(read).toHaveBeenCalledTimes(1);
  temps = 5000;
  await board.chercherCartes('Swairm: ');
  expect(read).toHaveBeenCalledTimes(2);
  expect(() => board.chercherCartes('x'.repeat(1001))).toThrow(RangeError);
  await board.chercherCartes('x'.repeat(1000));
});

test('recherche : searched doit être un compteur entier positif ou nul', async () => {
  for (const searched of ['Swairm: ', -1, 1.5, null, true, undefined]) {
    const { board } = lecteur({ cards: [], searched });
    expect(await board.chercherCartes('Swairm: ')).toMatchObject({ ok: false, kind: 'format' });
  }
  for (const searched of [0, 10]) {
    const { board } = lecteur({ cards: [], searched });
    expect(await board.chercherCartes('Swairm: ')).toMatchObject({
      ok: true,
      data: { cards: [], searched },
    });
  }
});

test('recherche proxy : corps gateway et q sans projet', async () => {
  const proxy = await creerFauxProxy({
    reponse: { ok: true, status: 200, body: fixture('proxy') },
  });
  try {
    const { board, read } = lecteur({}, { proxySocket: proxy.socket });
    expect(await board.chercherCartes('Swairm: ')).toMatchObject({
      ok: true,
      data: { searched: 10, cards: [{ body: 'Swairm: exemple/depot#12' }] },
    });
    expect(JSON.parse(proxy.lignes[0]!)).toMatchObject({
      verb: 'board.cards.list',
      args: { q: 'Swairm: ' },
    });
    expect(JSON.parse(proxy.lignes[0]!).args).not.toHaveProperty('project');
    await board.chercherCartes('Swairm: ');
    expect(proxy.lignes).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    expect(argumentsLectureValides('board.cards.list', { q: 'x'.repeat(1000) })).toBe(true);
    expect(argumentsLectureValides('board.cards.list', { q: 'x'.repeat(1001) })).toBe(false);
    expect(argumentsLectureValides('board.cards.list', { q: 1 })).toBe(false);
  } finally {
    await proxy.fermer();
  }
});
