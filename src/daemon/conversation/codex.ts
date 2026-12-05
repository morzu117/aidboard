import { mesureNumerique, type UsageTour } from '../../shared/conversation.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  type AgentSettings,
  DEFAULT_SETTINGS,
  type ModelOption,
} from '../../shared/agentSettings.js';
import type { PendingOption, PendingRequest } from '../../shared/model.js';
import type { AgentCommand } from '../../shared/agentSettings.js';
import {
  type AttachedFile,
  type ConversationDriver,
  type ConversationDriverOptions,
  type ConversationEvent,
  INLINE_IMAGE_TYPES,
  withAttachmentPaths,
} from './driver.js';

const SIGTERM_DELAY_MS = 2_000;
const SIGKILL_DELAY_MS = 5_000;
const STDERR_TAIL_MAX = 4_000;
const OUT_BUFFER_MAX = 8 * 1024 * 1024;
const AID_CLIENT_VERSION = '0.4.0';

const APPROVAL_OPTIONS: PendingOption[] = [
  { label: 'Autoriser', answer: 'yes' },
  { label: 'Toujours autoriser', answer: 'always' },
  { label: 'Refuser', answer: 'no' },
];

interface JsonRpcError {
  code: number;
  message: string;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: JsonRpcError) => void;
}

interface PendingApproval {
  rawId: unknown;
}

/**
 * Chantier 17 (R.5) : la commande d'une demande d'approbation. Observé (0.157.0, D77) : `command` est enveloppée
 * (`/bin/zsh -lc '…'`), `commandActions[].command` porte la commande telle que l'agent l'a écrite. L'enveloppe
 * ouverte rend ce qui s'exécute ; à défaut `command` telle quelle (le tri sait ouvrir un `sh -c`), et les actions
 * de codex, résumé qui peut écarter des morceaux, en dernier (revue R.5).
 */
export function commandOf(
  params: Record<string, unknown> | undefined,
): { command: string } | undefined {
  const raw = typeof params?.command === 'string' ? params.command : null;
  const wrapped = raw && /^(?:\S*\/)?(?:ba|z|da|k)?sh -l?c '((?:[^']|'\\'')*)'$/s.exec(raw);
  if (wrapped) return { command: wrapped[1]!.replace(/'\\''/g, "'") };
  if (raw) return { command: raw };
  const actions = Array.isArray(params?.commandActions) ? params.commandActions : [];
  const parts = actions
    .map((a) => (a as { command?: unknown } | null)?.command)
    .filter((c): c is string => typeof c === 'string' && c.length > 0);
  if (parts.length > 0) return { command: parts.join(' && ') };
  return typeof params?.command === 'string' ? { command: params.command } : undefined;
}

/**
 * Correctif autonomie : `thread/start`/`thread/resume` prennent `sandbox` en chaîne `SandboxMode`
 * (observé, codex 0.166.0, `generate-json-schema`), `turn/start` prend `sandboxPolicy`, un objet
 * distinct. Une chaîne non reconnue ne reçoit aucune policy plutôt que d'en inventer une.
 */
export function sandboxPolicyOf(mode: string, cwd: string): Record<string, unknown> | undefined {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false };
  if (mode === 'workspace-write') {
    return {
      type: 'workspaceWrite',
      writableRoots: [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }
  return undefined;
}

function summarize(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 160) : JSON.stringify(value).slice(0, 160);
}

const FILE_CHANGE_DIFF_MAX = 64 * 1024;

interface FileChangeEntry {
  path?: unknown;
  kind?: { type?: unknown };
  diff?: unknown;
}

function fileChangeSummary(changes: unknown): Array<{ path: string; kind: string }> {
  if (!Array.isArray(changes)) return [];
  return changes.map((c) => {
    const entry = c as FileChangeEntry;
    return {
      path: typeof entry.path === 'string' ? entry.path : '',
      kind: typeof entry.kind?.type === 'string' ? entry.kind.type : '',
    };
  });
}

function fileChangeDiffs(changes: unknown): string {
  if (!Array.isArray(changes)) return '';
  return changes
    .map((c) =>
      typeof (c as FileChangeEntry).diff === 'string' ? (c as FileChangeEntry).diff : '',
    )
    .join('\n')
    .slice(0, FILE_CHANGE_DIFF_MAX);
}

const TYPES_QUOTA = new Set([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);

function codeQuota(erreur: unknown): string | null {
  const code = (erreur as { codexErrorInfo?: unknown } | null)?.codexErrorInfo;
  return code === 'usageLimitExceeded' || code === 'rateLimitExceeded' ? code : null;
}

function differenceJetons(total: number | null, precedent: number | null = 0): number | null {
  return total === null || precedent === null ? null : mesureNumerique(total - precedent);
}

function errorMessageOf(err: unknown): string {
  if (
    err &&
    typeof err === 'object' &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

/** Options D61 propres à codex, en plus du contrat commun (D59). */
export interface CodexDriverOptions extends ConversationDriverOptions {
  approvalPolicy?: string;
  sandbox?: string;
}

/** D81 : `/compact` en file d'attente, reconnu par identité dans `startTurn` (jamais envoyé comme texte). */
const COMPACTER: unknown[] = [];

/** Construction des arguments : `-m` appartient à la commande principale de Codex. */
export function buildCodexArgs(opts: ConversationDriverOptions): string[] {
  return [
    ...(opts.modeleBoucle ? ['-m', opts.modeleBoucle] : []),
    'app-server',
    ...(opts.extraArgs ?? []),
  ];
}

/** Pilote D61 : process long-vivant `codex app-server`, JSON-RPC ligne à ligne (sans champ `jsonrpc`). */
export class CodexDriver implements ConversationDriver {
  private readonly opts: CodexDriverOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private listeners = new Set<(event: ConversationEvent) => void>();
  private outBuffer = '';
  private errTail = '';
  private exited = false;
  private stopResolvers: Array<() => void> = [];

  private nextId = 1;
  private pendingRequests = new Map<number, PendingRpc>();
  private pendingApprovals = new Map<string, PendingApproval>();

  private threadId: string;
  private phase: 'init' | 'ready' | 'turn' = 'init';
  private queue: unknown[][] = [];
  private activeTurnId: string | null = null;
  private cumulPrecedent?: UsageTour | null;
  private cumulTour?: { id: string; usage: UsageTour | null };
  private texteFinal?: { turnId: unknown; texte: string };
  private interruptRequested = false;
  private settings: AgentSettings;
  private models: ModelOption[] = [];
  /** D84 : les skills annoncées par `skills/list`, et leur chemin pour l'entrée `skill` de `turn/start`. */
  private skills: Array<AgentCommand & { path: string }> = [];

  constructor(opts: CodexDriverOptions) {
    this.opts = opts;
    this.threadId = opts.sessionId;
    if (opts.resume) this.cumulPrecedent = null;
    this.settings = opts.settings ?? DEFAULT_SETTINGS;
  }

  get sessionId(): string {
    return this.threadId;
  }

  onEvent(cb: (event: ConversationEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(event: ConversationEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(event);
      } catch {
        // un listener qui lève ne doit pas interrompre le flux stdout du process.
      }
    }
  }

  start(): void {
    if (this.child) throw new Error('driver déjà démarré');
    const args = buildCodexArgs(this.opts);
    const child = (this.opts.spawnChild ?? spawn)(this.opts.bin, args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.on('error', (err) => this.handleExit(null, null, err.message));
    child.stdin.on('error', () => {
      // EPIPE sur écriture après mort du process : géré par le check writable de writeRaw().
    });
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.errTail = (this.errTail + chunk.toString('utf8')).slice(-STDERR_TAIL_MAX);
    });
    child.on('exit', (code, signal) => this.handleExit(code, signal));
    void this.handshake();
  }

  private async handshake(): Promise<void> {
    try {
      await this.sendRequest('initialize', {
        clientInfo: { name: 'aid', version: AID_CLIENT_VERSION },
      });
      if (this.exited) return;
      this.sendNotification('initialized');
      const { approvalPolicy, sandbox } = this.approvalAndSandbox();
      const result = this.opts.resume
        ? await this.sendRequest('thread/resume', {
            threadId: this.threadId,
            cwd: this.opts.cwd,
            approvalPolicy,
            sandbox,
          })
        : await this.sendRequest('thread/start', {
            cwd: this.opts.cwd,
            approvalPolicy,
            sandbox,
            ...(this.opts.modeleBoucle && { model: this.opts.modeleBoucle }),
          });
      if (this.exited) return;
      if (!this.opts.resume) {
        const thread = (result as { thread?: { id?: unknown } } | undefined)?.thread;
        if (thread && typeof thread.id === 'string') this.threadId = thread.id;
      }
      const modele = (result as { model?: unknown } | undefined)?.model;
      this.emit({
        type: 'session',
        sessionId: this.threadId,
        ...(typeof modele === 'string' && { modele }),
      });
      this.loadCatalog();
      this.loadSkills();
      this.advanceQueue();
    } catch (err) {
      if (this.exited) return;
      this.handleExit(null, null, errorMessageOf(err));
    }
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    errorMessage?: string,
  ): void {
    if (this.exited) return;
    this.exited = true;
    this.cancelPendingApprovals();
    this.emit({
      type: 'exit',
      code,
      signal,
      message: errorMessage !== undefined ? errorMessage : this.errTail.trim() || undefined,
    });
    this.rejectAllPending();
    const resolvers = this.stopResolvers;
    this.stopResolvers = [];
    for (const resolve of resolvers) resolve();
    this.killIfAlive();
  }

  // Une erreur JSON-RPC au handshake entraîne ce chemin alors que le process réel tourne encore
  // (contrairement à l'appel depuis `child.on('exit', …)`, où il est déjà mort) : sans ce kill
  // explicite, `stop()` croit le process mort (`this.exited`) et ne lui envoie jamais de signal.
  private killIfAlive(): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, SIGKILL_DELAY_MS - SIGTERM_DELAY_MS);
    child.once('exit', () => clearTimeout(killTimer));
  }

  private cancelPendingApprovals(): void {
    for (const requestId of this.pendingApprovals.keys()) {
      this.emit({ type: 'request_cancelled', requestId });
    }
    this.pendingApprovals.clear();
  }

  private rejectAllPending(): void {
    for (const { reject } of this.pendingRequests.values()) {
      reject({ code: -32000, message: 'process terminé' });
    }
    this.pendingRequests.clear();
  }

  private onStdout(chunk: Buffer): void {
    if (this.exited) return;
    this.outBuffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = this.outBuffer.indexOf('\n')) >= 0) {
      const line = this.outBuffer.slice(0, idx);
      this.outBuffer = this.outBuffer.slice(idx + 1);
      if (line.trim()) this.handleLine(line);
    }
    // Ligne en cours pathologique (jamais de '\n') : bornée pour ne pas grossir la mémoire sans limite.
    if (this.outBuffer.length > OUT_BUFFER_MAX) {
      this.outBuffer = '';
    }
  }

  // Ligne non JSON ignorée : jamais d'exception qui tue le daemon.
  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const o = parsed as Record<string, unknown>;
    if (o.id !== undefined && typeof o.method === 'string') {
      this.handleServerRequest(o.id, o.method, o.params);
    } else if (o.id !== undefined) {
      this.handleResponse(o.id as number, o.result, o.error as JsonRpcError | undefined);
    } else if (typeof o.method === 'string') {
      this.handleNotification(o.method, o.params);
    }
  }

  private handleResponse(id: number, result: unknown, error: JsonRpcError | undefined): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    this.pendingRequests.delete(id);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === 'item/started' || method === 'item/completed') {
      this.handleItem(method, params as Record<string, unknown> | undefined);
    } else if (method === 'turn/completed') {
      this.handleTurnCompleted(params as Record<string, unknown> | undefined);
    } else if (method === 'serverRequest/resolved') {
      this.handleServerRequestResolved(params as Record<string, unknown> | undefined);
    } else if (method === 'thread/tokenUsage/updated') {
      this.lireCumul(params as Record<string, unknown> | undefined);
    } else if (method === 'account/rateLimits/updated') {
      this.lireQuotaCompte(params as Record<string, unknown> | undefined);
    } else if (method === 'error') {
      const notification = params as { threadId?: unknown; error?: unknown } | null;
      if (notification?.threadId !== this.threadId) return;
      const kind = codeQuota(notification.error);
      if (kind) this.emit({ type: 'quota', statut: 'rejected', kind, resetsAt: null });
    }
    // bruit ignoré : thread/started, thread/status/changed, turn/started, mcpServer/startupStatus/updated,
    // remoteControl/status/changed, item/agentMessage/delta,
    // thread/goal/cleared…
  }

  private lireCumul(params: Record<string, unknown> | undefined): void {
    const id = params?.turnId;
    if (
      this.phase !== 'turn' ||
      params?.threadId !== this.threadId ||
      typeof id !== 'string' ||
      (this.activeTurnId && id !== this.activeTurnId)
    )
      return;
    const total = (params.tokenUsage as { total?: unknown } | null)?.total;
    if (!total || typeof total !== 'object' || Array.isArray(total)) {
      console.warn('Codex : cumul de jetons invalide');
      this.cumulTour = { id, usage: null };
      return;
    }
    const compteurs = total as Record<string, unknown>;
    this.cumulTour = {
      id,
      usage: {
        inputTokens: mesureNumerique(compteurs.inputTokens),
        outputTokens: mesureNumerique(compteurs.outputTokens),
        cacheReadInputTokens: mesureNumerique(compteurs.cachedInputTokens),
        cacheWriteInputTokens: mesureNumerique(compteurs.cacheWriteInputTokens),
      },
    };
  }

  private terminerUsage(id: unknown): UsageTour | null {
    const cumul = this.cumulTour;
    this.cumulTour = undefined;
    const total = cumul?.id === id ? (cumul?.usage ?? null) : null;
    const precedent = this.cumulPrecedent;
    // Un tour sans total rend le delta suivant inconnu jusqu'au prochain relevé.
    this.cumulPrecedent = total;
    if (!total || precedent === null) return null;
    return {
      inputTokens: differenceJetons(total.inputTokens, precedent?.inputTokens),
      outputTokens: differenceJetons(total.outputTokens, precedent?.outputTokens),
      cacheReadInputTokens: differenceJetons(
        total.cacheReadInputTokens,
        precedent?.cacheReadInputTokens,
      ),
      cacheWriteInputTokens: differenceJetons(
        total.cacheWriteInputTokens,
        precedent?.cacheWriteInputTokens,
      ),
    };
  }

  private lireQuotaCompte(params: Record<string, unknown> | undefined): void {
    const limites = params?.rateLimits as
      | {
          rateLimitReachedType?: unknown;
          primary?: { resetsAt?: unknown; usedPercent?: unknown };
          secondary?: { usedPercent?: unknown };
        }
      | null
      | undefined;
    if (!limites || typeof limites !== 'object' || Array.isArray(limites)) {
      console.warn('Codex : relevé de quota invalide');
      return;
    }
    const pourcentages = [limites.primary?.usedPercent, limites.secondary?.usedPercent].filter(
      (valeur): valeur is number =>
        typeof valeur === 'number' && Number.isFinite(valeur) && valeur >= 0,
    );
    if (pourcentages.length) this.opts.releverQuotaCompte?.(Math.max(...pourcentages));
    const kind = limites.rateLimitReachedType;
    if (typeof kind !== 'string' || !TYPES_QUOTA.has(kind)) return;
    this.emit({
      type: 'quota',
      statut: 'rejected',
      kind,
      resetsAt: mesureNumerique(limites.primary?.resetsAt),
    });
  }

  private handleItem(method: string, params: Record<string, unknown> | undefined): void {
    const item = params?.item as Record<string, unknown> | undefined;
    if (!item || typeof item.id !== 'string') return;
    const toolId = item.id;
    if (
      this.opts.remonterTexteFinal &&
      this.phase === 'turn' &&
      (!this.activeTurnId || !params?.turnId || params.turnId === this.activeTurnId)
    ) {
      if (
        item.type === 'agentMessage' &&
        method === 'item/completed' &&
        (item.phase === 'final_answer' || item.phase === undefined) &&
        typeof item.text === 'string'
      ) {
        this.texteFinal = { turnId: params?.turnId, texte: item.text };
      } else if (item.type !== 'reasoning' && item.type !== 'userMessage') {
        this.texteFinal = undefined;
      }
    }
    if (item.type === 'commandExecution') {
      if (method === 'item/started') {
        this.emit({
          type: 'tool_start',
          toolId,
          name: 'command',
          input: { command: item.command },
        });
      } else {
        const exitCode = item.exitCode;
        const isError =
          item.status !== 'completed' || (typeof exitCode === 'number' && exitCode !== 0);
        this.emit({
          type: 'tool_end',
          toolId,
          output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
          isError,
        });
      }
    } else if (item.type === 'fileChange') {
      if (method === 'item/started') {
        this.emit({
          type: 'tool_start',
          toolId,
          name: 'file_change',
          input: { changes: fileChangeSummary(item.changes) },
        });
      } else {
        this.emit({
          type: 'tool_end',
          toolId,
          output: fileChangeDiffs(item.changes),
          isError: item.status !== 'completed',
        });
      }
    } else if (item.type === 'agentMessage' && method === 'item/completed') {
      if (typeof item.text === 'string' && item.text) {
        this.emit({ type: 'message', role: 'assistant', text: item.text });
      }
    }
    // userMessage ignoré : l'appelant connaît déjà le texte envoyé.
  }

  private handleTurnCompleted(params: Record<string, unknown> | undefined): void {
    const turn = params?.turn as Record<string, unknown> | undefined;
    if (!turn) return;
    const usage = params?.threadId === this.threadId ? this.terminerUsage(turn.id) : null;
    const status = turn.status;
    const ok = status === 'completed';
    const final = this.texteFinal;
    this.texteFinal = undefined;
    this.emit({
      type: 'turn_end',
      ok,
      ...(ok &&
        final &&
        (final.turnId === undefined || final.turnId === turn.id) && { texteFinal: final.texte }),
      costUsd: null,
      durationMs: mesureNumerique(turn.durationMs),
      usage,
      error: ok
        ? undefined
        : status === 'interrupted'
          ? 'interrompu'
          : String(turn.error ?? status),
    });
    this.cancelPendingApprovals();
    this.advanceQueue();
  }

  private handleServerRequestResolved(params: Record<string, unknown> | undefined): void {
    const key = String(params?.requestId);
    if (this.pendingApprovals.has(key)) {
      this.pendingApprovals.delete(key);
      this.emit({ type: 'request_cancelled', requestId: key });
    }
  }

  private handleServerRequest(id: unknown, method: string, params: unknown): void {
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      this.handleApprovalRequest(id, method, params as Record<string, unknown> | undefined);
      return;
    }
    // méthode serveur→client inconnue : on répond toujours pour ne jamais bloquer le serveur.
    this.writeRaw({ id, error: { code: -32601, message: 'méthode non prise en charge' } });
  }

  private handleApprovalRequest(
    id: unknown,
    method: string,
    params: Record<string, unknown> | undefined,
  ): void {
    const key = String(id);
    this.pendingApprovals.set(key, { rawId: id });
    const question =
      method === 'item/commandExecution/requestApproval'
        ? `Commande : ${summarize(params?.command)} (${String(params?.cwd ?? '')})`
        : `Fichiers : ${summarize(params?.files ?? params)}`;
    const request: PendingRequest = {
      id: key,
      kind: 'permission',
      question,
      options: APPROVAL_OPTIONS,
      ...(method === 'item/commandExecution/requestApproval' && commandOf(params)),
    };
    this.emit({ type: 'request', request });
  }

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pendingRequests.set(id, { resolve, reject });
      this.writeRaw(params === undefined ? { id, method } : { id, method, params });
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    this.writeRaw(params === undefined ? { method } : { method, params });
  }

  private writeRaw(obj: unknown): void {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  private advanceQueue(): void {
    this.activeTurnId = null;
    this.cumulTour = undefined;
    this.phase = 'ready';
    const next = this.queue.shift();
    if (next !== undefined) this.startTurn(next);
  }

  private startTurn(input: unknown[]): void {
    if (input === COMPACTER) return this.startCompaction();
    this.phase = 'turn';
    this.interruptRequested = false;
    this.sendRequest('turn/start', {
      threadId: this.threadId,
      input,
      ...this.turnSettings(),
    })
      .then((result) => {
        if (this.exited) return;
        const turn = (result as { turn?: { id?: unknown } } | undefined)?.turn;
        if (turn && typeof turn.id === 'string') this.activeTurnId = turn.id;
        if (this.interruptRequested && this.activeTurnId) this.sendInterrupt();
      })
      .catch((err: unknown) => {
        if (this.exited) return;
        const kind = codeQuota(err) ?? codeQuota((err as { data?: unknown } | null)?.data);
        if (kind) this.emit({ type: 'quota', statut: 'rejected', kind, resetsAt: null });
        this.emit({
          type: 'turn_end',
          ok: false,
          costUsd: null,
          durationMs: null,
          usage: null,
          error: errorMessageOf(err),
        });
        this.advanceQueue();
      });
  }

  /**
   * D81 : codex compacte dans un tour à lui (`ContextCompactedNotification` porte un `turnId`) : sa fin arrive par
   * `turn/completed`, comme un tour normal. Un refus finit le tour en erreur.
   */
  private startCompaction(): void {
    this.phase = 'turn';
    this.interruptRequested = false;
    this.sendRequest('thread/compact/start', { threadId: this.threadId }).catch((err: unknown) => {
      if (this.exited) return;
      this.emit({
        type: 'turn_end',
        ok: false,
        costUsd: null,
        durationMs: null,
        usage: null,
        error: errorMessageOf(err),
      });
      this.advanceQueue();
    });
  }

  /**
   * Correctif autonomie : en Auto, `never` et l'accès complet ; sinon les réglages explicites
   * (`opts`), ou leurs défauts. Repris à l'identique par le handshake (`thread/start`,
   * `thread/resume`) et par `turnSettings()`, pour que sortir d'Auto revienne bien en arrière.
   */
  private approvalAndSandbox(): { approvalPolicy: string; sandbox: string } {
    if (this.settings.mode === 'auto')
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
    return {
      approvalPolicy: this.opts.approvalPolicy ?? 'on-request',
      sandbox: this.opts.sandbox ?? 'workspace-write',
    };
  }

  /** D68 : `turn/start` porte le réglage courant, valable pour ce tour et les suivants. */
  private turnSettings(): Record<string, unknown> {
    const s = this.settings;
    const { approvalPolicy, sandbox } = this.approvalAndSandbox();
    // jamais le `isDefault` du catalogue : il passerait devant le modèle de ~/.codex/config.toml
    return {
      approvalPolicy,
      sandboxPolicy: sandboxPolicyOf(sandbox, this.opts.cwd),
      ...(s.model && { model: s.model }),
      ...(s.effort && { effort: s.effort }),
    };
  }

  /** D71 : catalogue annoncé par `model/list` ; une CLI qui ne répond pas laisse « Par défaut » seul. */
  private loadCatalog(): void {
    this.sendRequest('model/list', {})
      .then((result) => {
        const data = (result as { data?: unknown } | undefined)?.data;
        if (!Array.isArray(data)) return;
        const visible = (data as Record<string, unknown>[]).filter(
          (m) => m && typeof m.id === 'string' && m.hidden !== true,
        );
        this.models = visible.map((m) => ({
          id: m.id as string,
          label: typeof m.displayName === 'string' ? m.displayName : (m.id as string),
          efforts: Array.isArray(m.supportedReasoningEfforts)
            ? (m.supportedReasoningEfforts as { reasoningEffort?: unknown }[])
                .map((e) => e.reasoningEffort)
                .filter((e): e is string => typeof e === 'string')
            : [],
        }));
      })
      .catch(() => {
        // pas de `model/list` sur cette version : rien à proposer de plus que le défaut
      });
  }

  catalog(): ModelOption[] {
    return this.models;
  }

  /** D84 : les skills de codex pour le dossier de l'agent ; une skill désactivée n'est pas proposée. */
  private loadSkills(): void {
    this.sendRequest('skills/list', { cwds: [this.opts.cwd] })
      .then((result) => {
        const data = (result as { data?: unknown } | undefined)?.data;
        if (!Array.isArray(data)) return;
        const vus = new Set<string>();
        this.skills = (data as { skills?: unknown }[])
          .flatMap((entry) => (Array.isArray(entry?.skills) ? (entry.skills as unknown[]) : []))
          .filter(
            (s): s is Record<string, unknown> =>
              !!s &&
              typeof s === 'object' &&
              typeof (s as Record<string, unknown>).name === 'string' &&
              /^\S+$/.test((s as Record<string, unknown>).name as string) &&
              typeof (s as Record<string, unknown>).path === 'string' &&
              (s as Record<string, unknown>).enabled !== false,
          )
          .filter((s) => !vus.has(s.name as string) && Boolean(vus.add(s.name as string)))
          .map((s) => {
            const ui = s.interface as { shortDescription?: unknown } | null | undefined;
            const courte = [ui?.shortDescription, s.shortDescription, s.description].find(
              (d): d is string => typeof d === 'string' && d.trim() !== '',
            );
            return {
              name: s.name as string,
              description: courte ?? 'Skill de codex',
              source: 'agent' as const,
              path: s.path as string,
            };
          });
      })
      .catch(() => {
        // pas de `skills/list` sur cette version : seules les commandes d'A-I-D sont proposées
      });
  }

  commands(): AgentCommand[] {
    return this.skills.map(({ name, description, source }) => ({ name, description, source }));
  }

  configure(settings: AgentSettings): void {
    this.settings = settings;
  }

  send(text: string, files: AttachedFile[] = []): void {
    if (this.exited) return;
    // D81 : `/compact` est une commande A-I-D, que chaque pilote sait exécuter ; claude la reçoit telle quelle
    if (text.trim() === '/compact' && files.length === 0) {
      if (this.phase === 'ready') this.startTurn(COMPACTER);
      else this.queue.push(COMPACTER);
      return;
    }
    // D84 : `/skill arguments` devient l'entrée `skill`, suivie du texte des arguments
    const appel = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const skill = appel ? this.skills.find((s) => s.name === appel[1]) : undefined;
    if (skill) {
      const reste = withAttachmentPaths((appel![2] ?? '').trim(), files);
      const entree = [
        { type: 'skill', name: skill.name, path: skill.path },
        ...(reste ? [{ type: 'text', text: reste }] : []),
        ...files
          .filter((f) => INLINE_IMAGE_TYPES.has(f.type))
          .map((f) => ({ type: 'localImage', path: f.path })),
      ];
      if (this.phase === 'ready') this.startTurn(entree);
      else this.queue.push(entree);
      return;
    }
    // D70 : `localImage` pour une image, le chemin dans le texte pour le reste
    const input = [
      { type: 'text', text: withAttachmentPaths(text, files) },
      ...files
        .filter((f) => INLINE_IMAGE_TYPES.has(f.type))
        .map((f) => ({ type: 'localImage', path: f.path })),
    ];
    if (this.phase === 'ready') this.startTurn(input);
    else this.queue.push(input);
  }

  private sendInterrupt(): void {
    this.interruptRequested = false;
    this.sendRequest('turn/interrupt', {
      threadId: this.threadId,
      turnId: this.activeTurnId,
    }).catch(() => {
      // le tour est sans doute déjà terminé entre-temps : `turn/completed` a déjà été ou sera émis.
    });
  }

  interrupt(): void {
    if (this.exited || this.phase !== 'turn') return;
    // `turn/start` n'a pas encore répondu : `activeTurnId` arrive plus tard, dans son `.then()` —
    // sans ce drapeau, la demande d'interruption serait perdue silencieusement.
    if (!this.activeTurnId) {
      this.interruptRequested = true;
      return;
    }
    this.sendInterrupt();
  }

  answer(requestId: string, decision: 'yes' | 'always' | 'no'): void {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) throw new Error(`requête d'approbation inconnue : ${requestId}`);
    this.pendingApprovals.delete(requestId);
    const serverDecision =
      decision === 'yes' ? 'accept' : decision === 'always' ? 'acceptForSession' : 'decline';
    this.writeRaw({ id: pending.rawId, result: { decision: serverDecision } });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const child = this.child;
      if (!child || this.exited) {
        resolve();
        return;
      }
      this.stopResolvers.push(resolve);
      child.stdin.end();
      const term = setTimeout(() => child.kill('SIGTERM'), SIGTERM_DELAY_MS);
      const kill = setTimeout(() => child.kill('SIGKILL'), SIGKILL_DELAY_MS);
      child.once('exit', () => {
        clearTimeout(term);
        clearTimeout(kill);
      });
    });
  }
}
