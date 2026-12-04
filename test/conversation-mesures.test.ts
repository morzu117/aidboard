import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { ClaudeDriver } from '../src/daemon/conversation/claude.js';
import { CodexDriver } from '../src/daemon/conversation/codex.js';
import type { ConversationEvent } from '../src/shared/conversation.js';
import { waitFor } from './helpers/daemon.js';

function demarrer(Pilote: typeof ClaudeDriver | typeof CodexDriver) {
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
    sessionId: 'fil-factice',
    resume: false,
    spawnChild: () => enfant as unknown as ChildProcessWithoutNullStreams,
  });
  pilote.onEvent((evenement) => evenements.push(evenement));
  return { pilote, enfant, emettre, evenements };
}

function demarrerClaude() {
  const flux = demarrer(ClaudeDriver);
  flux.pilote.start();
  flux.pilote.send('tour factice');
  return flux;
}

const resultatClaude = { type: 'result', subtype: 'success', is_error: false };

test('Claude transmet les quatre compteurs, le coût et la durée en fin de tour', () => {
  const { emettre, evenements } = demarrerClaude();
  emettre({
    ...resultatClaude,
    duration_ms: 51,
    total_cost_usd: 0.002,
    usage: {
      input_tokens: 13,
      output_tokens: 7,
      cache_read_input_tokens: 11,
      cache_creation_input_tokens: 3,
    },
  });

  expect(evenements.filter((e) => e.type === 'turn_end')).toMatchObject([
    {
      ok: true,
      durationMs: 51,
      costUsd: 0.002,
      usage: {
        inputTokens: 13,
        outputTokens: 7,
        cacheReadInputTokens: 11,
        cacheWriteInputTokens: 3,
      },
    },
  ]);
});

test('Claude conserve un zéro explicite et rend null les mesures absentes', () => {
  const { emettre, evenements } = demarrerClaude();
  emettre({ ...resultatClaude, usage: { input_tokens: 0, output_tokens: 8 } });

  expect(evenements.filter((e) => e.type === 'turn_end')).toMatchObject([
    {
      ok: true,
      durationMs: null,
      costUsd: null,
      usage: {
        inputTokens: 0,
        outputTokens: 8,
        cacheReadInputTokens: null,
        cacheWriteInputTokens: null,
      },
    },
  ]);
});

test('Claude transmet les champs normalisés des signaux de dépassement de quota', () => {
  const { emettre, evenements } = demarrerClaude();
  for (const information of [
    { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 2_000_000_001 },
    {
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      resetsAt: 2_000_000_002,
      utilization: 0.9,
    },
    { status: 'rejected', rateLimitType: 'seven_day' },
  ]) {
    emettre({ type: 'rate_limit_event', rate_limit_info: information });
  }

  const signaux = evenements.filter((e) => e.type !== 'quota' || String(e.statut) !== 'allowed');
  expect(signaux).toStrictEqual([
    { type: 'quota', statut: 'allowed_warning', kind: 'five_hour', resetsAt: 2_000_000_002 },
    { type: 'quota', statut: 'rejected', kind: 'seven_day', resetsAt: null },
  ]);
});

test('Claude poursuit le flux après une mesure mal formée et termine le tour', () => {
  const { emettre, evenements } = demarrerClaude();
  emettre({ type: 'rate_limit_event', rate_limit_info: null });
  emettre({ ...resultatClaude, usage: 'invalide' });
  emettre({ type: 'assistant', message: { content: [{ type: 'text', text: 'suite factice' }] } });

  expect(evenements).toMatchObject([
    { type: 'turn_end', ok: true, usage: null },
    { type: 'message', role: 'assistant', text: 'suite factice' },
  ]);
});

const idFil = 'fil-factice';
const idTour = 'tour-factice';
const idTourSuivant = 'tour-suivant';

async function demarrerCodex(quota = false) {
  const flux = demarrer(CodexDriver);
  let nombreTours = 0;
  flux.enfant.stdin.on('data', (ligne: Buffer) => {
    const { id, method } = JSON.parse(ligne.toString()) as { id?: number; method: string };
    if (id === undefined) return;
    const resultats: Record<string, unknown> = {
      initialize: {},
      'thread/start': { thread: { id: idFil } },
      'model/list': { data: [] },
      'skills/list': { data: [] },
    };
    const resultat =
      method === 'turn/start'
        ? { turn: { id: nombreTours++ === 0 ? idTour : idTourSuivant } }
        : resultats[method];
    flux.emettre({ id, result: resultat });
  });
  flux.pilote.start();
  await waitFor(() => flux.evenements.some((e) => e.type === 'session'), 1000, 'session factice');
  if (!quota) {
    flux.pilote.send('tour factice');
    await Promise.resolve();
  }
  return flux;
}

function ventilation(entree: number, sortie: number, lecture: number, ecriture?: number) {
  return {
    inputTokens: entree,
    outputTokens: sortie,
    cachedInputTokens: lecture,
    ...(ecriture === undefined ? {} : { cacheWriteInputTokens: ecriture }),
    reasoningOutputTokens: 1,
    totalTokens: entree + sortie,
  };
}

function jetonsCodex(
  derniere: ReturnType<typeof ventilation>,
  cumul: ReturnType<typeof ventilation>,
  id = idTour,
) {
  return {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: idFil,
      turnId: id,
      tokenUsage: { last: derniere, total: cumul },
    },
  };
}

function finCodex(id = idTour) {
  return {
    method: 'turn/completed',
    params: { threadId: idFil, turn: { id, status: 'completed' } },
  };
}

test('Codex calcule chaque tour par différence des derniers cumuls de la session', async () => {
  const { pilote, emettre, evenements } = await demarrerCodex();
  emettre(jetonsCodex(ventilation(10, 3, 1, 1), ventilation(12, 4, 2, 2)));
  emettre(jetonsCodex(ventilation(15, 6, 4, 2), ventilation(31, 12, 8, 5)));
  emettre(finCodex());

  pilote.send('tour suivant');
  await Promise.resolve();
  emettre(jetonsCodex(ventilation(5, 2, 1, 1), ventilation(41, 17, 11, 7), idTourSuivant));
  emettre(finCodex(idTourSuivant));

  expect(evenements.filter((e) => e.type === 'turn_end')).toMatchObject([
    {
      ok: true,
      costUsd: null,
      usage: {
        inputTokens: 31,
        outputTokens: 12,
        cacheReadInputTokens: 8,
        cacheWriteInputTokens: 5,
      },
    },
    {
      ok: true,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 2,
      },
    },
  ]);
});

test('Codex rend null un compteur absent du dernier total, même si last le fournit', async () => {
  const { emettre, evenements } = await demarrerCodex();
  emettre(jetonsCodex(ventilation(15, 6, 4, 2), ventilation(15, 6, 4)));
  emettre(finCodex());

  expect(evenements.filter((e) => e.type === 'turn_end')).toMatchObject([
    {
      ok: true,
      usage: {
        inputTokens: 15,
        outputTokens: 6,
        cacheReadInputTokens: 4,
        cacheWriteInputTokens: null,
      },
    },
  ]);
});

test('Codex normalise une limite de compte déclarée et ignore un relevé ordinaire', async () => {
  const { emettre, evenements } = await demarrerCodex(true);
  const avant = evenements.length;
  emettre({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { primary: { usedPercent: 40, resetsAt: 2_000_000_003 } } },
  });
  emettre({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100, resetsAt: 2_000_000_003 },
      },
    },
  });

  expect(evenements.slice(avant)).toStrictEqual([
    { type: 'quota', statut: 'rejected', kind: 'rate_limit_reached', resetsAt: 2_000_000_003 },
  ]);
});

test.each(['usageLimitExceeded', 'rateLimitExceeded'])(
  'Codex émet le code %s sans remonter le texte de l’erreur',
  async (code) => {
    const { emettre, evenements } = await demarrerCodex();
    const avant = evenements.length;
    emettre({
      method: 'error',
      params: {
        threadId: idFil,
        turnId: idTour,
        willRetry: false,
        error: { codexErrorInfo: code, message: 'texte libre factice' },
      },
    });

    expect(evenements.slice(avant)).toStrictEqual([
      { type: 'quota', statut: 'rejected', kind: code, resetsAt: null },
    ]);
  },
);

test('Codex termine le tour malgré une notification de jetons mal formée', async () => {
  const { emettre, evenements } = await demarrerCodex();
  const avant = evenements.length;
  emettre({
    method: 'thread/tokenUsage/updated',
    params: { threadId: idFil, turnId: idTour, tokenUsage: null },
  });
  emettre({ method: 'account/rateLimits/updated', params: { rateLimits: null } });
  emettre(finCodex());

  expect(evenements.slice(avant)).toMatchObject([{ type: 'turn_end', ok: true, usage: null }]);
});
