import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { visibleText } from "./compaction-projection.js";
import { isInternalTurn, userText } from "./envelope.js";
import type { TurnContextRunMetadata } from "./registry.js";

type Identity = Pick<TurnContextRunMetadata, "sessionId" | "sessionKey">;
const MAX_ENTRIES = 256;
const TTL_MS = 300_000;

export class RunContextCapture {
  private readonly entries = new Map<string, TurnContextRunMetadata>();

  capture(ctx: Omit<TurnContextRunMetadata, "capturedAtMs">): void {
    const {
      runId,
      jobId,
      agentId,
      sessionKey,
      sessionId,
      workspaceDir,
      trigger,
      channel,
      chatId,
      channelId,
      messageProvider,
      accountId,
      senderId,
    } = ctx;
    const key = sessionId ? "id:" + sessionId : sessionKey ? "key:" + sessionKey : undefined;
    if (!key) return;
    const now = Date.now();
    this.prune(now);
    this.entries.delete(key);
    if (sessionKey) this.entries.delete("key:" + sessionKey);
    this.entries.set(key, {
      runId,
      jobId,
      agentId,
      sessionKey,
      sessionId,
      workspaceDir,
      trigger,
      channel,
      chatId,
      channelId,
      messageProvider,
      accountId,
      senderId,
      capturedAtMs: now,
    });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.capturedAtMs >= TTL_MS) this.entries.delete(key);
    }
  }

  lookup({ sessionId, sessionKey }: Identity): TurnContextRunMetadata | undefined {
    this.prune(Date.now());
    return (
      (sessionId ? this.entries.get("id:" + sessionId) : undefined) ??
      (sessionKey ? this.entries.get("key:" + sessionKey) : undefined)
    );
  }

  endRun(runId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.runId === runId) this.entries.delete(key);
    }
  }

  endSession({ sessionId, sessionKey }: Identity): void {
    if (sessionId) this.entries.delete("id:" + sessionId);
    if (sessionKey) this.entries.delete("key:" + sessionKey);
  }

  clear(): void {
    this.entries.clear();
  }
}

// A plugin registration can create several workspace engines. Their hooks, ledger
// ownership and in-flight cancellation all belong to the same registration.
interface EnvelopeMemo {
  sessionId: string;
  runId?: string;
  envelopeMessage: AgentMessage | null;
  createdAtMs: number;
  lastAccessedAtMs: number;
}
interface Turn {
  runId?: string;
  /** The host renders message timestamps, so notes need a fixed one to stay byte-stable. */
  startedAtMs: number;
  /** Keys of the user messages from before the current one, and the last of them. */
  earlier: ReadonlySet<string>;
  last?: string;
  /** The history may already have held the current message, but nothing tells which one it is. */
  unclear: boolean;
  internal: boolean;
  trigger?: string;
  /** The host reported the end of the run, so the next call starts another turn. */
  settled: boolean;
}
interface TurnInput {
  sessionId: string;
  prompt?: string;
  messages: readonly AgentMessage[];
  runtimeContext?: Record<string, unknown>;
}
/** The host's own identity for a stored user message. It splits off the current turn by it. */
function messageKey(msg: AgentMessage): string | undefined {
  return msg.role === "user" && "idempotencyKey" in msg && typeof msg.idempotencyKey === "string"
    ? msg.idempotencyKey || undefined
    : undefined;
}
/** The channel's own ID of a stored message. Other surfaces and merged messages have none. */
function channelId(msg: AgentMessage): string | undefined {
  const { __openclaw: meta } = msg as { __openclaw?: { transport?: { messageId?: unknown } } };
  const id = meta?.transport?.messageId;
  return typeof id === "string" ? id : undefined;
}
// Prompts of the host for a run that already had an attempt.
const RETRIED = "[Retry after the previous model attempt failed or timed out]";
const REFRESHED =
  /^(?:A plugin was reloaded while you were working|The plugin runtime has been refreshed)\./;
/**
 * Where the turn starts in the history of the first call that the plugin sees of a run. Usually
 * the current message is not there yet, and the turn starts at the end. It can be there if a run
 * takes up a stored message again, or if the plugin was loaded in the middle of a run. The host
 * then names it through the run ID or the channel's message ID. Undefined if a message could be
 * the current one but is not named.
 */
function turnStart(
  messages: readonly AgentMessage[],
  prompt: string,
  runId: string | undefined,
  currentId: string | undefined,
  /** This plugin was there before the run, so it would have seen an earlier attempt. */
  seen: boolean,
): number | undefined {
  const refreshed = REFRESHED.test(prompt);
  const named = messages.findLastIndex((msg) => {
    const key = messageKey(msg);
    if (key === undefined) return false;
    if (runId !== undefined && key === runId + ":user") return true;
    // After a restart, the ID can name the message that the run replies to. Compare the text.
    const text = userText(msg).trim();
    return (
      currentId !== undefined &&
      channelId(msg) === currentId &&
      (refreshed || (text !== "" && prompt.includes(text)))
    );
  });
  if (named >= 0) return named;
  // An answer ends the turn of the messages before it, unless the host says that it goes on.
  const answer = messages.findLastIndex(
    (msg) =>
      msg.role === "assistant" &&
      /^(?:stop|length)$/.test(msg.stopReason) &&
      visibleText(msg.content).trim() !== "",
  );
  const certain = messages.slice(refreshed ? 0 : answer + 1).every((msg) => {
    if (messageKey(msg) === undefined) return true;
    const id = channelId(msg);
    if (id !== undefined) return currentId !== undefined && id !== currentId;
    return seen && !refreshed && !prompt.includes(RETRIED);
  });
  return certain ? messages.length : undefined;
}
function firstNew(messages: readonly AgentMessage[], { earlier }: Turn): number {
  return messages.findIndex((msg) => {
    const key = messageKey(msg);
    return key !== undefined && !earlier.has(key);
  });
}
/** Where notes go: before the first message stored since the turn started, else at the end. */
export function notesIndex(messages: readonly AgentMessage[], turn: Turn): number {
  const current = firstNew(messages, turn);
  return current < 0 ? messages.length : current;
}
/**
 * In a tool loop the host passes only what precedes the current message and adds the rest back.
 * A history without the last message from before the turn may have been cut before the notes.
 */
export function mayHideNotes(messages: readonly AgentMessage[], turn: Turn): boolean {
  return (
    turn.last !== undefined &&
    firstNew(messages, turn) < 0 &&
    !messages.some((msg) => messageKey(msg) === turn.last)
  );
}
export class TurnLifecycle {
  private readonly envelopes = new Map<string, EnvelopeMemo>();
  legacyReceiptsMigrated = false;
  receiptQueue: Promise<unknown> = Promise.resolve();
  memo(key: string, sessionId: string, runId: string | undefined, promptMissing: boolean) {
    const now = Date.now();
    for (const [k, v] of this.envelopes) {
      const expired = v.runId
        ? now - v.createdAtMs >= TTL_MS
        : now - v.lastAccessedAtMs >= 60_000 || now - v.createdAtMs >= TTL_MS;
      if (expired) this.envelopes.delete(k);
    }
    const hit = !promptMissing
      ? this.envelopes.get(key)
      : // The non-deferred host loop omits the prompt entirely.
        [...this.envelopes.values()].findLast(
          (v) => v.sessionId === sessionId && v.runId === runId,
        );
    if (hit) hit.lastAccessedAtMs = now;
    return hit;
  }
  remember(
    key: string,
    sessionId: string,
    runId: string | undefined,
    envelopeMessage: AgentMessage | null,
  ) {
    const now = Date.now();
    this.envelopes.delete(key);
    this.envelopes.set(key, {
      sessionId,
      runId,
      envelopeMessage,
      createdAtMs: now,
      lastAccessedAtMs: now,
    });
    if (this.envelopes.size > MAX_ENTRIES)
      this.envelopes.delete(this.envelopes.keys().next().value!);
  }
  private readonly turns = new Map<string, Turn>();
  /**
   * Recognize the attempts and tool loops of one turn. Call this on every assembly, so that the
   * first one of a run is known. The host passes no turn identity, and a run loses its capture
   * after a finished attempt even if the host retries, so a turn lasts until its run settles or
   * another run starts.
   */
  turn(input: TurnInput, run: TurnContextRunMetadata | undefined): Turn | undefined {
    const { sessionId, prompt } = input;
    const known = this.turns.get(sessionId);
    const runId = run?.runId;
    const same = known && !known.settled && (!runId || !known.runId || runId === known.runId);
    if (prompt === undefined) return same ? known : undefined;
    const turn = same ? known : this.start(prompt, input, run, known !== undefined);
    turn.runId ??= runId;
    this.turns.delete(sessionId);
    this.turns.set(sessionId, turn);
    if (this.turns.size > MAX_ENTRIES) this.turns.delete(this.turns.keys().next().value!);
    return turn;
  }
  private start(
    prompt: string,
    { messages, runtimeContext }: TurnInput,
    run: TurnContextRunMetadata | undefined,
    seen: boolean,
  ): Turn {
    const id = runtimeContext?.currentMessageId;
    const currentId = typeof id === "string" || typeof id === "number" ? String(id) : undefined;
    const start = turnStart(messages, prompt, run?.runId, currentId, seen);
    const keys = messages
      .slice(0, start)
      .map(messageKey)
      .filter((key) => key !== undefined);
    return {
      startedAtMs: Date.now(),
      earlier: new Set(keys),
      last: keys.at(-1),
      unclear: start === undefined,
      internal: isInternalTurn(prompt),
      trigger: run?.trigger,
      settled: false,
    };
  }
  settle(runId: string, sessionId?: string) {
    this.endRun(runId, sessionId);
    for (const [key, turn] of this.turns)
      if (turn.runId ? turn.runId === runId : key === sessionId) {
        turn.settled = true;
        turn.earlier = new Set();
      }
  }
  readonly capture = new RunContextCapture();
  private readonly active = new Map<AbortController, { sessionId: string; runId?: string }>();
  private readonly attemptedSessions = new Set<string>();
  private sequence = 0;
  disposed = false;

  constructor(readonly registry: import("./registry.js").TurnContextRegistryV1) {}

  nextAssemblyId(): string {
    return String(++this.sequence);
  }
  begin(sessionId: string, runId?: string) {
    const controller = new AbortController();
    this.active.set(controller, { sessionId, runId });
    return controller;
  }
  finish(controller: AbortController) {
    this.active.delete(controller);
  }
  mark(attempt: Parameters<typeof this.registry.markAttempted>[0]) {
    this.registry.markAttempted(attempt);
    // Sessions older than the last 512 distinct writers cannot own a live ledger row.
    this.attemptedSessions.delete(attempt.sessionId);
    this.attemptedSessions.add(attempt.sessionId);
    if (this.attemptedSessions.size > 512)
      this.attemptedSessions.delete(this.attemptedSessions.values().next().value!);
  }
  endRun(runId?: string, sessionId?: string) {
    for (const [key, memo] of this.envelopes)
      if (memo.runId ? memo.runId === runId : memo.sessionId === sessionId)
        this.envelopes.delete(key);
    if (!runId) return;
    this.capture.endRun(runId);
    this.registry.clearAttempts({ runId });
    for (const [controller, identity] of this.active)
      if (identity.runId === runId) controller.abort();
  }
  endSession(identity: Identity & { sessionId: string }) {
    for (const [k, v] of this.envelopes)
      if (v.sessionId === identity.sessionId) this.envelopes.delete(k);
    this.turns.delete(identity.sessionId);
    this.capture.endSession(identity);
    this.registry.clearAttempts({ sessionId: identity.sessionId });
    this.attemptedSessions.delete(identity.sessionId);
    for (const [controller, active] of this.active)
      if (active.sessionId === identity.sessionId) controller.abort();
  }
  dispose() {
    this.envelopes.clear();
    this.turns.clear();
    this.disposed = true;
    this.capture.clear();
    for (const controller of this.active.keys()) controller.abort();
    this.active.clear();
    for (const sessionId of this.attemptedSessions) this.registry.clearAttempts({ sessionId });
    this.attemptedSessions.clear();
  }
}
