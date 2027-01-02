import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isOwnEnvelope, type EnvelopePresenceBaseline } from "./envelope.js";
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
  envelopeBaseline?: EnvelopePresenceBaseline;
  createdAtMs: number;
  lastAccessedAtMs: number;
}
interface Turn {
  runId?: string;
  /** The run that this plugin saw before this one in the session. */
  previousRunId?: string;
  /** The host renders message timestamps, so notes need a fixed one to stay byte-stable. */
  startedAtMs: number;
  /** Keys of the user messages from before the current one. Undefined if that is unclear. */
  earlier?: ReadonlySet<string>;
  trigger?: string;
  /** The host reported the end of the run, so the next call starts another turn. */
  settled?: boolean;
  /** Workspace-env message already injected in this run (max 1 per run, append-only). */
  workspaceEnvMessage?: AgentMessage;
  /** Matching post-compaction envelope part count present before `workspaceEnvMessage` was emitted. */
  workspaceEnvBaseline?: EnvelopePresenceBaseline;
}
interface TurnInput {
  sessionId: string;
  prompt?: string;
  messages: readonly AgentMessage[];
}
/** The host's own identity for a stored user message. It splits off the current turn by it. */
function messageKey(msg: AgentMessage): string | undefined {
  return msg.role === "user" && "idempotencyKey" in msg && typeof msg.idempotencyKey === "string"
    ? msg.idempotencyKey || undefined
    : undefined;
}
const isInputOf = (runId: string | undefined, msg: AgentMessage) =>
  runId !== undefined && messageKey(msg) === runId + ":user";
/** Null, an empty string or another type names no run. */
const validRunId = (id: unknown) => (typeof id === "string" && id.trim() ? id : undefined);
/** The run that the host recorded when it stored the message. */
const writerOf = (msg: AgentMessage) =>
  validRunId((msg as { __openclaw?: { runId?: unknown } }).__openclaw?.runId);
/** What a model answered in a run, also if someone stopped it. The host adds other replies. */
function isModelReply(msg: AgentMessage): boolean {
  if (msg.role !== "assistant") return false;
  const { provider, openclawAbort } = msg as {
    provider?: unknown;
    openclawAbort?: { aborted?: unknown };
  };
  if (openclawAbort?.aborted === true) return true;
  return typeof provider === "string" && provider !== "" && provider !== "openclaw";
}
/** Marked as something other than an input. It can appear at any time, so it proves no more. */
function isNotice(msg: AgentMessage): boolean {
  if (msg.role === "custom" || isOwnEnvelope(msg)) return true;
  if (msg.role === "user") return "synthetic" in msg && msg.synthetic === true;
  return msg.role === "assistant" && msg.provider === "openclaw";
}
const toolCallIds = (msg: AgentMessage) =>
  msg.role === "assistant" && Array.isArray(msg.content)
    ? msg.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
    : [];
/**
 * Where the current turn starts: at the current message, or at the end if this is a new turn.
 * Notes go there. Undefined in every case that is not listed here. Each one rests on data that the host stored
 * with a message or on this plugin's record of the turn, never on a text or on missing data.
 *
 * 1. A message carries the current run in its key. It is the current one.
 * 2. Runs of a session follow each other. All up to the last model reply of another run is
 *    older, and so is the input of the run that this plugin saw before.
 * 3. After that, a message is older if its key was there when the turn started, if it is a
 *    notice, or if it is the result of an older tool call. The host can add one late.
 * 4. If every message is older, this is a new turn. If the turn started with that record, the
 *    first message with a new key is the current one.
 */
export function turnStart(messages: readonly AgentMessage[], turn: Turn): number | undefined {
  const { runId, previousRunId, earlier } = turn;
  const named = messages.findIndex((msg) => isInputOf(runId, msg));
  if (named >= 0) return named;
  const isFromOtherRun = (msg: AgentMessage) => {
    const writer = isModelReply(msg) ? writerOf(msg) : undefined;
    return (writer !== undefined && writer !== runId) || isInputOf(previousRunId, msg);
  };
  const start = runId === undefined ? 0 : messages.findLastIndex(isFromOtherRun) + 1;
  const calls = new Set(messages.slice(0, start).flatMap(toolCallIds));
  for (const [index, msg] of messages.entries()) {
    if (index < start || isNotice(msg)) continue;
    if (msg.role === "toolResult" && calls.has(msg.toolCallId)) continue;
    const key = messageKey(msg);
    if (!key || !earlier) return undefined;
    if (!earlier.has(key)) return index;
  }
  return messages.length;
}
/** Keys of the user messages from before the turn, at the first call that the plugin sees. */
function earlierKeys(messages: readonly AgentMessage[], turn: Turn) {
  const start = turnStart(messages, turn);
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
    envelopeBaseline?: EnvelopePresenceBaseline,
  ) {
    const now = Date.now();
    this.envelopes.delete(key);
    this.envelopes.set(key, {
      sessionId,
      runId,
      envelopeMessage,
      envelopeBaseline,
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
    const { sessionId, prompt, messages } = input;
    const known = this.turns.get(sessionId);
    const runId = validRunId(run?.runId);
    const mayContinue =
      known && !known.settled && (!runId || !known.runId || runId === known.runId);
    if (prompt === undefined) return mayContinue ? known : undefined;
    let turn = known;
    // Without any run ID, nothing shows that a prompt belongs to the turn before it.
    if (!turn?.runId || !mayContinue) {
      turn = {
        runId,
        previousRunId: known?.runId === runId ? undefined : known?.runId,
        startedAtMs: Date.now(),
        trigger: run?.trigger,
      };
      turn.earlier = earlierKeys(messages, turn);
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
