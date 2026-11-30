import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { ClaudeDriver } from '../src/daemon/conversation/claude.js';
import { CodexDriver } from '../src/daemon/conversation/codex.js';
import type { ConversationEvent } from '../src/shared/conversation.js';
import { waitFor } from './helpers/daemon.js';

const idFil = 'fil-factice';
const remiseAZero = 2_000_000_123;

function preparer(Pilote: typeof ClaudeDriver | typeof CodexDriver, resume = false) {
  const enfant = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const emettre = (message: unknown) => enfant.stdout.write(JSON.stringify(message) + '\n');
  const evenements: ConversationEvent[] = [];
  const pilote = new Pilote({
    bin: 'agent-factice',
    cwd: process.cwd(),
    env: {},
    sessionId: idFil,
    resume,
    spawnChild: () => enfant as unknown as ChildProcessWithoutNullStreams,
  });
  pilote.onEvent((evenement) => evenements.push(evenement));
  return { pilote, enfant, emettre, evenements };
}

async function demarrerCodex(resume: boolean) {
  const { pilote, enfant, emettre, evenements } = preparer(CodexDriver, resume);
  const ouvertures: { methode: string; idFil: unknown }[] = [];
  let nombreTours = 0;
  enfant.stdin.on('data', (ligne: Buffer) => {
    const { id, method, params } = JSON.parse(ligne.toString()) as {
      id?: number;
      method: string;
      params?: { threadId?: string };
    };
    if (id === undefined) return;
    if (method === 'thread/start' || method === 'thread/resume') {
      ouvertures.push({ methode: method, idFil: params?.threadId });
    }
    const resultats: Record<string, unknown> = {
      initialize: {},
      'thread/start': { thread: { id: idFil } },
      'thread/resume': { thread: { id: idFil } },
      'model/list': { data: [] },
      'skills/list': { data: [] },
    };
    const resultat =
      method === 'turn/start' ? { turn: { id: `tour-${++nombreTours}` } } : resultats[method];
    emettre({ id, result: resultat });
  });
  pilote.start();
  await waitFor(() => evenements.some((e) => e.type === 'session'), 1000, 'session factice');
  expect(ouvertures).toStrictEqual([
    resume ? { methode: 'thread/resume', idFil } : { methode: 'thread/start', idFil: undefined },
  ]);

  async function jouerTour(numero: number, total: ReturnType<typeof ventilation>) {
    pilote.send('Tour factice.');
    await waitFor(() => nombreTours === numero, 1000, 'requête de tour');
    const idTour = `tour-${numero}`;
    emettre({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: idFil,
        turnId: idTour,
        tokenUsage: { last: ventilation(3, 2, 1, 1), total },
      },
    });
    emettre({
      method: 'turn/completed',
      params: { threadId: idFil, turn: { id: idTour, status: 'completed' } },
    });
    const fins = evenements.filter((e) => e.type === 'turn_end');
    expect(fins).toHaveLength(numero);
    expect(fins.at(-1)?.ok).toBe(true);
    return fins.at(-1)?.usage;
  }

  return { emettre, evenements, jouerTour };
}

function ventilation(entree: number, sortie: number, lecture: number, ecriture: number) {
  return {
    inputTokens: entree,
    outputTokens: sortie,
    cachedInputTokens: lecture,
    cacheWriteInputTokens: ecriture,
    reasoningOutputTokens: 0,
    totalTokens: entree + sortie,
  };
}

test('Codex laisse inconnu l’usage du premier tour d’un fil repris', async () => {
  const { jouerTour } = await demarrerCodex(true);
  expect(await jouerTour(1, ventilation(91, 33, 20, 10))).toBeNull();
});

test('Codex calcule le deuxième delta d’un fil repris depuis le premier total reçu', async () => {
  const { jouerTour } = await demarrerCodex(true);
  await jouerTour(1, ventilation(91, 33, 20, 10));
  expect(await jouerTour(2, ventilation(103, 40, 24, 12))).toStrictEqual({
    inputTokens: 12,
    outputTokens: 7,
    cacheReadInputTokens: 4,
    cacheWriteInputTokens: 2,
  });
});

test('Codex calcule le premier delta d’un fil neuf depuis zéro', async () => {
  const { jouerTour } = await demarrerCodex(false);
  expect(await jouerTour(1, ventilation(21, 8, 5, 3))).toStrictEqual({
    inputTokens: 21,
    outputTokens: 8,
    cacheReadInputTokens: 5,
    cacheWriteInputTokens: 3,
  });
});

test('Codex transmet resetsAt en secondes Unix', async () => {
  const { emettre, evenements } = await demarrerCodex(false);
  emettre({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100, resetsAt: remiseAZero },
      },
    },
  });
  expect(evenements.filter((e) => e.type === 'quota')).toStrictEqual([
    { type: 'quota', statut: 'rejected', kind: 'rate_limit_reached', resetsAt: remiseAZero },
  ]);
});

test('Claude transmet resetsAt en secondes Unix', () => {
  const { pilote, emettre, evenements } = preparer(ClaudeDriver);
  pilote.start();
  pilote.send('Tour factice.');
  emettre({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: remiseAZero },
  });
  expect(evenements.filter((e) => e.type === 'quota')).toStrictEqual([
    { type: 'quota', statut: 'rejected', kind: 'five_hour', resetsAt: remiseAZero },
  ]);
});
