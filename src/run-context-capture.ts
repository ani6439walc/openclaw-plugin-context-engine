import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isEnvelopeMessage, isInternalTurn, userText } from "./envelope.js";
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
  /** The run that this plugin saw before this one in the session. */
  previousRunId?: string;
  /** The channel's ID of the current message. Only channels have one. */
  currentId?: string;
  /** The host renders message timestamps, so notes need a fixed one to stay byte-stable. */
  startedAtMs: number;
  /** Keys of the user messages from before the current one. Undefined if that is unclear. */
  earlier?: ReadonlySet<string>;
  internal: boolean;
  trigger?: string;
  /** The host reported the end of the run, so the next call starts another turn. */
  settled?: boolean;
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
/** Where a stored message came from: the run that wrote a reply, or the channel's message ID. */
function origin(msg: AgentMessage): { runId?: unknown; messageId?: unknown } {
  const { __openclaw: meta } = msg as {
    __openclaw?: { runId?: unknown; transport?: { messageId?: unknown } };
  };
  return { runId: meta?.runId, messageId: meta?.transport?.messageId };
}
/**
 * The host adds results and notices by itself, also in the middle of a turn and from other runs.
 * They prove nothing. A stopped reply is different, because it comes from the run that wrote it.
 */
function isHostNote(msg: AgentMessage): boolean {
  const { provider, synthetic, openclawAbort } = msg as {
    provider?: unknown;
    synthetic?: unknown;
    openclawAbort?: unknown;
  };
  if (msg.role === "custom" || isEnvelopeMessage(msg) || synthetic === true) return true;
  return provider === "openclaw" && !openclawAbort;
}
const isInputOf = (runId: string | undefined, msg: AgentMessage) =>
  runId !== undefined && messageKey(msg) === runId + ":user";
/**
 * Where the current turn starts: at the current message, or at the end if the history provably
 * lacks it. Undefined if neither is certain. Missing or unknown data never proves anything.
 *
 * The host names the current message by the run or by the channel's ID. Without a name, every
 * message before the place must be provably old. Runs of a session follow each other, so all up
 * to the last message of another run is.
 */
function turnStart(messages: readonly AgentMessage[], turn: Turn, prompt = "") {
  const { runId, previousRunId, currentId, earlier } = turn;
  const start =
    messages.findLastIndex((msg) => {
      const owner = origin(msg).runId;
      const isOther = owner !== undefined && owner !== runId && !isHostNote(msg);
      return runId !== undefined && (isOther || isInputOf(previousRunId, msg));
    }) + 1;
  const wasThere = (msg: AgentMessage) => earlier?.has(messageKey(msg) ?? "") ?? false;
  const named = messages.findLastIndex((msg, index) => {
    if (isInputOf(runId, msg)) return true;
    if (index < start || !currentId || origin(msg).messageId !== currentId) return false;
    // After a restart, the ID can name the message that the run replies to. Compare the text.
    const text = userText(msg).trim();
    return earlier ? !wasThere(msg) : text !== "" && prompt.includes(text);
  });
  if (named >= 0) return named;
  const isOld = (msg: AgentMessage) => {
    const { runId: owner, messageId } = origin(msg);
    if (isHostNote(msg) || wasThere(msg)) return true;
    return msg.role === "user"
      ? currentId !== undefined && messageId !== undefined && messageId !== currentId
      : start > 0 && owner === undefined;
  };
  const next = messages.findIndex((msg, index) => index >= start && !isOld(msg));
  if (next < 0) return messages.length;
  // The host splits the history at the key of the current message.
  return earlier && messageKey(messages[next]) ? next : undefined;
}
/** Where notes go. Undefined if the history does not show it. */
export function notesIndex(messages: readonly AgentMessage[], turn: Turn): number | undefined {
  // A turn with an unclear start stays unclear until the host names its message.
  const isClear = turn.earlier || messages.some((msg) => isInputOf(turn.runId, msg));
  return isClear ? turnStart(messages, turn) : undefined;
}
/** Keys of the user messages from before the turn, at the first call that the plugin sees. */
function earlierKeys(messages: readonly AgentMessage[], prompt: string, turn: Turn) {
  const start = turnStart(messages, turn, prompt);
  if (start === undefined) return undefined;
  return new Set(messages.slice(0, start).flatMap((msg) => messageKey(msg) ?? []));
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
    const { sessionId, prompt, messages, runtimeContext } = input;
    const known = this.turns.get(sessionId);
    const runId = run?.runId;
    const mayContinue =
      known && !known.settled && (!runId || !known.runId || runId === known.runId);
    if (prompt === undefined) return mayContinue ? known : undefined;
    let turn = known;
    // Without any run ID, nothing shows that a prompt belongs to the turn before it.
    if (!turn?.runId || !mayContinue) {
      const id = runtimeContext?.currentMessageId;
      turn = {
        runId,
        previousRunId: known?.runId === runId ? undefined : known?.runId,
        currentId: typeof id === "string" || typeof id === "number" ? String(id) : undefined,
        startedAtMs: Date.now(),
        internal: isInternalTurn(prompt),
        trigger: run?.trigger,
      };
      turn.earlier = earlierKeys(messages, prompt, turn);
    }
    this.turns.delete(sessionId);
    this.turns.set(sessionId, turn);
    if (this.turns.size > MAX_ENTRIES) this.turns.delete(this.turns.keys().next().value!);
    return turn;
  }
  settle(runId: string, sessionId?: string) {
    this.endRun(runId, sessionId);
    for (const [key, turn] of this.turns)
      if (turn.runId ? turn.runId === runId : key === sessionId) turn.settled = true;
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
