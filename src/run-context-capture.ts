import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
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
  private readonly turnStarts = new Map<string, { turnKey: string; startedAtMs: number }>();
  /**
   * The host renders message timestamps into the prompt. A fixed one per turn keeps notes
   * byte-stable through tool loops without retaining their text.
   */
  turnTimestamp(sessionId: string, turnKey: string): number {
    const known = this.turnStarts.get(sessionId);
    if (known?.turnKey === turnKey) return known.startedAtMs;
    const startedAtMs = Date.now();
    this.turnStarts.delete(sessionId);
    this.turnStarts.set(sessionId, { turnKey, startedAtMs });
    if (this.turnStarts.size > MAX_ENTRIES)
      this.turnStarts.delete(this.turnStarts.keys().next().value!);
    return startedAtMs;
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
    this.turnStarts.delete(identity.sessionId);
    this.capture.endSession(identity);
    this.registry.clearAttempts({ sessionId: identity.sessionId });
    this.attemptedSessions.delete(identity.sessionId);
    for (const [controller, active] of this.active)
      if (active.sessionId === identity.sessionId) controller.abort();
  }
  dispose() {
    this.envelopes.clear();
    this.turnStarts.clear();
    this.disposed = true;
    this.capture.clear();
    for (const controller of this.active.keys()) controller.abort();
    this.active.clear();
    for (const sessionId of this.attemptedSessions) this.registry.clearAttempts({ sessionId });
    this.attemptedSessions.clear();
  }
}
