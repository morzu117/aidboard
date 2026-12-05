import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { realProbes, runDoctor } from '../src/cli/commands/doctor.js';
import { lireReglagesBoucle } from '../src/daemon/boucle/reglages.js';
import { parseConfig } from '../src/daemon/config.js';
import { resolvePaths } from '../src/daemon/paths.js';
import { seedTopic, startTestDaemon, type TestDaemon } from './helpers/daemon.js';
import { commitFile, sh } from './helpers/git.js';

let dossier: string;
let daemon: TestDaemon | undefined;
beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aid-sans-swairm-'));
  vi.stubEnv('HOME', dossier);
  vi.stubEnv('AID_HOME', dossier);
});
afterEach(async () => {
  try {
    await daemon?.d.stop();
  } finally {
    daemon = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dossier, { recursive: true, force: true });
  }
});

function configurerAncienBinaire() {
  const bin = join(dossier, 'swairm');
  const journal = join(dossier, 'appels');
  writeFileSync(
    bin,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$(dirname "$0")/appels"\nprintf "%s\\n" "0.1.0"\n',
    { mode: 0o700 },
  );
  writeFileSync(resolvePaths(dossier).config, `swairm:\n  bin: ${JSON.stringify(bin)}\n`);
  vi.stubEnv('PATH', `${dossier}${delimiter}${process.env.PATH}`);
  return journal;
}

test('daemon : aucun appel au binaire configuré, même par les anciennes routes', async () => {
  const journal = configurerAncienBinaire();
  daemon = await startTestDaemon(dossier);
  seedTopic(daemon.db);
  daemon.db.prepare('UPDATE topics SET worktree = ? WHERE id = ?').run(dossier, 'tp_1');
  const { app } = daemon.d;
  const { headers } = daemon;

  const board = await app.inject({ url: '/api/swairm/board', headers });
  const propositions = await app.inject({ url: '/api/swairm/propositions', headers });
  const suppression = await app.inject({
    method: 'DELETE',
    url: '/api/swairm/propositions/1',
    headers,
  });
  const agents = daemon.db.prepare('SELECT id FROM agents ORDER BY id');
  const agentsAvant = agents.all();
  const terminal = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers,
    payload: { topicId: 'tp_1', kind: 'swairm-cell' },
  });
  const agentsApres = agents.all();
  const etat = await app.inject({ url: '/api/state', headers });

  expect.soft(existsSync(journal) ? readFileSync(journal, 'utf8') : '').toBe('');
  expect.soft(board.statusCode).toBe(404);
  expect.soft(propositions.statusCode).toBe(404);
  expect.soft(suppression.statusCode).toBe(404);
  expect.soft(terminal.statusCode).toBe(400);
  expect.soft(etat.statusCode).toBe(200);
  expect.soft(etat.json()).not.toHaveProperty('swairm');
  expect(etat.body).not.toContain(join(dossier, 'swairm'));
  expect(agentsApres).toEqual(agentsAvant);
});

test('daemon : un seul avertissement au démarrage pour la section ignorée', async () => {
  configurerAncienBinaire();
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const avertissements = vi.spyOn(console, 'warn').mockImplementation(() => {});
  daemon = await startTestDaemon(dossier);
  const lignes = [...logs.mock.calls, ...avertissements.mock.calls]
    .flatMap((appel) => appel.map(String))
    .filter((ligne) => /swairm/i.test(ligne));
  expect(lignes).toHaveLength(1);
  expect(lignes[0]).toMatch(/ignor|obsol|retir/i);
});

test.each(['{ bin: swairm, ancienne_option: true }', 'ancienne-valeur'])(
  'config : ignore la section héritée %s et conserve les autres réglages',
  (section) => {
    const yaml = `swairm: ${section}\nport: 12345\n`;
    expect(() => parseConfig(yaml)).not.toThrow();
    expect(parseConfig(yaml).port).toBe(12345);
  },
);

test('aid doctor : aucune sonde Swairm, un avertissement uniquement si la section existe', async () => {
  const paths = resolvePaths(dossier);
  const lignes: string[] = [];
  const verifier = () =>
    runDoctor(
      paths,
      {
        ...realProbes(paths),
        has: (binaire) => ['git', 'bash'].includes(binaire),
        version: async () => 'git version 2.54.0',
        loadPty: async () => null,
        loadSqlite: async () => null,
        port: async () => ({ port: 0, state: 'libre' }),
        memoryHealth: async () => null,
      },
      (ligne) => lignes.push(ligne),
    );

  const sans = await verifier();
  expect.soft(lignes.filter((ligne) => /swairm/i.test(ligne))).toEqual([]);
  lignes.length = 0;
  const journal = configurerAncienBinaire();
  const avec = await verifier();
  expect.soft(existsSync(journal) ? readFileSync(journal, 'utf8') : '').toBe('');
  expect.soft(sans).toBe(0);
  expect.soft(avec).toBe(0);
  const mentions = lignes.filter((ligne) => /swairm/i.test(ligne));
  expect(mentions).toHaveLength(1);
  expect(mentions[0]).toMatch(/^\s*⚠.*(?:ignor|obsol|retir)/i);
});

test('un événement Swairm déjà enregistré reste lisible depuis le journal', async () => {
  daemon = await startTestDaemon(dossier);
  const id = '01J000000000000000000000000';
  daemon.db
    .prepare('INSERT INTO events (id, v, ts, source, type, data) VALUES (?, 1, ?, ?, ?, ?)')
    .run(id, '2026-01-01T00:00:00Z', 'swairm', 'plan.updated', '{"tasks":[]}');
  const nouveau = await daemon.d.app.inject({
    method: 'POST',
    url: '/api/events',
    headers: daemon.headers,
    payload: { source: 'swairm', type: 'task.status', data: { status: 'done' } },
  });
  expect.soft(nouveau.statusCode).toBe(400);
  const historique = expect.objectContaining({
    id,
    source: 'swairm',
    type: 'plan.updated',
    data: { tasks: [] },
  });
  expect(daemon.store.since(null)).toContainEqual(historique);
  const recents = await daemon.d.app.inject({ url: '/api/events/recent', headers: daemon.headers });
  expect(recents.statusCode).toBe(200);
  expect(recents.json().events).toContainEqual(historique);
});

test('le manifeste refuse dev_agent: swairm et identifie le réglage en cause', async () => {
  sh(dossier, 'init', '-q');
  commitFile(dossier, 'agent.yml', 'capabilities:\n  dev_agent: swairm\n');
  await expect(lireReglagesBoucle(dossier, sh(dossier, 'rev-parse', 'HEAD'))).rejects.toThrow(
    /(?=.*dev_agent)(?=.*swairm)(?=.*(?:inconnu|refus|retir|non pris en charge))/i,
  );
});

test('l’adaptateur Swairm a été retiré', () => {
  expect(existsSync(join(import.meta.dirname, '../kernel/adapters/swairm.md'))).toBe(false);
});

test.each([
  ['shared/model.ts', 'RunMode', ['swairm']],
  ['shared/model.ts', 'AgentKind', ['swairm-cell', 'swairm-drone', 'swairm-queen']],
  ['daemon/pty/spawn.ts', 'SpawnKind', ['swairm-cell']],
] as const)('%s : %s ne propose plus les valeurs Swairm', (fichier, nom, valeurs) => {
  const chemin = join(import.meta.dirname, '../src', fichier);
  const source = ts.createSourceFile(chemin, readFileSync(chemin, 'utf8'), ts.ScriptTarget.Latest);
  const type = source.statements.find((n) => ts.isTypeAliasDeclaration(n) && n.name.text === nom);
  if (!type || !ts.isTypeAliasDeclaration(type)) return;
  const membres = ts.isUnionTypeNode(type.type) ? type.type.types : [type.type];
  for (const membre of membres) {
    if (ts.isLiteralTypeNode(membre) && ts.isStringLiteral(membre.literal)) {
      expect(valeurs as readonly string[]).not.toContain(membre.literal.text);
    }
  }
});
