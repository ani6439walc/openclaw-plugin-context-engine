import type { CompactionStore } from "./compaction-state.js";
import type { SelectiveCompactor } from "./compaction-engine.js";
import {
  appendCompactionSummaryRecallHint,
  projectCompactedMessages,
  isMidTurn,
} from "./compaction-projection.js";
import { createHash } from "node:crypto";
import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { HarnessContextEngine as ContextEngine } from "openclaw/plugin-sdk/agent-harness-runtime";
import { raceAbort } from "./abort.js";
import type { EngineConfig } from "./config.js";
import {
  buildEnvelope,
  captureEnvelopeBaseline,
  estimateTokens,
  hasEnvelopeCopy,
  isClonedWorkspaceEnvMessage,
  isInternalTurn,
  stripEnvelopesBeforeCompaction,
  isNotesMessage,
  isWorkspaceEnvMessage,
  markWorkspaceEnv,
  markNotes,
  hasSameText,
  MIN_ENVELOPE_CHARS,
  ENVELOPE_OVERHEAD,
} from "./envelope.js";
import { modelGuidance } from "./model-guidance.js";
import { prepareWorkspaceEnv, WORKSPACE_ENV_HEADER } from "./workspace-env.js";
import {
  hashTurnPrompt,
  type TurnContextAttemptRecord,
  type TurnContextContributor,
  type TurnContextRequest,
} from "./registry.js";
import { turnStart, TurnLifecycle } from "./run-context-capture.js";

type Params = Parameters<ContextEngine["assemble"]>[0];
type Message = Params["messages"][number];
type Run = ReturnType<TurnLifecycle["capture"]["lookup"]>;
function providerId(settings: Params["runtimeSettings"]): string | undefined {
  if (settings?.model?.provider) return settings.model.provider;
  if (settings && "provider" in settings && typeof settings.provider === "string")
    return settings.provider;
}

function agentIdOf(run: Run, sessionKey: string | undefined): string | undefined {
  return run?.agentId ?? /^agent:([^:]+):/.exec(sessionKey ?? "")?.[1];
}

function hasWorkspaceEnvInCurrentTurn(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isWorkspaceEnvMessage(msg) || isClonedWorkspaceEnvMessage(msg, WORKSPACE_ENV_HEADER))
      return true;
    if (msg.role === "assistant" && !isMidTurn(msg)) return false;
  }
  return false;
}

type Status = TurnContextAttemptRecord["status"];
type Prepared = { atomic?: boolean; status: Status; text?: string; durationMs: number };
type Host = Pick<OpenClawPluginApi, "agent" | "logger" | "runtime">;

const TURN_ADVANCEMENT_MAX_ENTRIES = 8192;
const TURN_ADVANCEMENT_TTL_MS = 7 * 86_400_000;

function openReceiptsStore(host: Host) {
  return host.runtime.state.openKeyedStoreV2<boolean>({
    namespace: "turn-advancement",
    retention: "bounded",
    maxEntries: TURN_ADVANCEMENT_MAX_ENTRIES,
    overflowPolicy: "evict-oldest",
    defaultTtlMs: TURN_ADVANCEMENT_TTL_MS,
  });
}

async function prepare(
  contributor: TurnContextContributor,
  request: Omit<TurnContextRequest, "signal" | "budgetMs">,
  budgetMs: number,
  assemblySignal: AbortSignal,
): Promise<Prepared> {
  const started = performance.now();
  if (budgetMs <= 0) return { status: "timeout", durationMs: 0 };
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), budgetMs);
  const signal = AbortSignal.any([assemblySignal, timeout.signal]);
  try {
    const result = await raceAbort(signal, () =>
      Promise.resolve(contributor.prepareTurnContext({ ...request, signal, budgetMs })),
    );
    if (performance.now() - started > budgetMs) {
      timeout.abort();
      return { status: "timeout", durationMs: performance.now() - started };
    }
    const text = result?.ephemeralContext?.trim();
    return {
      text,
      atomic: result?.atomic === true,
      status: text
        ? "injected"
        : result?.telemetry?.status === "timeout" || result?.telemetry?.status === "error"
          ? result.telemetry.status
          : "skipped",
      durationMs: performance.now() - started,
    };
  } catch {
    return {
      status: signal.aborted ? "timeout" : "error",
      durationMs: performance.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}

export class UnifiedContextEngine implements ContextEngine {
  readonly info: ContextEngine["info"];
  readonly compact: ContextEngine["compact"];
  private readonly getConfig: () => EngineConfig;
  private receiptsStore?: ReturnType<typeof openReceiptsStore>;
  async ingest() {
    return { ingested: false };
  }
  private getReceiptsStore() {
    return (this.receiptsStore ??= openReceiptsStore(this.host));
  }
  private async migrateLegacyReceipts(): Promise<boolean> {
    if (this.lifecycle.legacyReceiptsMigrated) return true;
    try {
      const legacy = this.host.runtime.state.openKeyedStoreV2<boolean>({
        namespace: "turn-advancement",
        retention: "retained",
      });
      if (typeof legacy.entries !== "function") {
        this.lifecycle.legacyReceiptsMigrated = true;
        return true;
      }
      const rows = await legacy.entries();
      if (!rows.length) {
        this.lifecycle.legacyReceiptsMigrated = true;
        return true;
      }
      const bounded = this.getReceiptsStore();
      const existingRows = typeof bounded.entries === "function" ? await bounded.entries() : [];
      const existingKeys = new Set(existingRows.map((row) => row.key));
      const budget = Math.max(0, TURN_ADVANCEMENT_MAX_ENTRIES - existingKeys.size);
      const missing = rows
        .filter((row) => !existingKeys.has(row.key))
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        .slice(0, budget)
        .reverse();
      for (const row of missing) {
        await bounded.registerIfAbsent(row.key, row.value ?? true);
      }
      // Delete only the snapshotted keys in bounded chunks so concurrent writes are preserved.
      const keys = rows.map((row) => row.key);
      if (typeof legacy.deleteKeys === "function") {
        for (let i = 0; i < keys.length; i += 1000) {
          await legacy.deleteKeys(keys.slice(i, i + 1000));
        }
      } else if (typeof legacy.delete === "function") {
        for (const k of keys) await legacy.delete(k);
      }
      const remaining = await legacy.entries();
      if (remaining.length === 0) {
        this.lifecycle.legacyReceiptsMigrated = true;
        return true;
      }
      return false;
    } catch (error) {
      this.host.logger.warn(
        `context-engine: legacy turn-advancement migration deferred: ${String(error)}`,
      );
      return false;
    }
  }
  private async commitTurnSerial(
    advancementKey: string,
  ): ReturnType<NonNullable<ContextEngine["commitTurn"]>> {
    // The host retries durable advancement even across process restarts. Store only a receipt.
    await this.migrateLegacyReceipts();
    const receipts = this.getReceiptsStore();
    const key = createHash("sha256").update(advancementKey).digest("hex");
    if (typeof receipts.lookup === "function") {
      const alreadyBounded = await receipts.lookup(key);
      if (alreadyBounded !== undefined) return { status: "duplicate" };
    }
    // Always consult legacy retained receipts on a bounded miss without writing back to bounded
    // (avoiding evicting newer bounded receipts on retry). Propagate lookup errors so outbox retries.
    const legacy = this.host.runtime.state.openKeyedStoreV2<boolean>({
      namespace: "turn-advancement",
      retention: "retained",
    });
    if (typeof legacy.lookup === "function") {
      const existing = await legacy.lookup(key);
      if (existing !== undefined) return { status: "duplicate" };
    }
    const created = await receipts.registerIfAbsent(key, true);
    return { status: created ? "committed" : "duplicate" };
  }
  commitTurn({
    advancementKey,
  }: Pick<Parameters<NonNullable<ContextEngine["commitTurn"]>>[0], "advancementKey">): ReturnType<
    NonNullable<ContextEngine["commitTurn"]>
  > {
    // Serialize migration and receipt commits per registration so retries and imports cannot interleave.
    const run = this.lifecycle.receiptQueue
      .catch(() => {})
      .then(() => this.commitTurnSerial(advancementKey));
    this.lifecycle.receiptQueue = run;
    return run;
  }
  constructor(
    config: EngineConfig | (() => EngineConfig),
    private readonly lifecycle: TurnLifecycle,
    private readonly host: Host,
    private readonly workspaceDir?: string,
    private readonly store?: CompactionStore,
    compactor?: SelectiveCompactor,
  ) {
    this.getConfig = typeof config === "function" ? config : () => config;
    const hasCompactor = Boolean(compactor);
    const getConfig = this.getConfig;
    this.info = {
      id: "context-engine",
      name: "Unified Context Engine",
      version: "2026.12.27",
      get ownsCompaction() {
        return hasCompactor && getConfig().compaction.enabled;
      },
      transcriptSemantics: {
        currentTurnFence: "before-current-turn-entry-v1",
        turnAdvancementIdempotency: "atomic-idempotent-v1",
      },
    };
    this.compact = compactor ? compactor.compact.bind(compactor) : delegateCompactionToRuntime;
  }

  /**
   * Engine notes wrap contributor assembly. Every return path of that assembly, including
   * memo hits, passes through here, and notes are derived again from this call's model, so
   * a path cannot drop them or replay the notes of the model that failed over.
   */
  async assemble(params: Params): ReturnType<ContextEngine["assemble"]> {
    // Replayed messages can hold earlier notes, even if guidance does not apply any more.
    // Notes before the latest compactionSummary belong to pre-compaction history and are
    // dropped rather than anchored in-place, so placement always uses the same compaction boundary.
    const placed = params.messages.findLastIndex(isNotesMessage);
    const summaryIndex = params.messages.findLastIndex((m) => m.role === "compactionSummary");
    const hasNotes = placed >= 0;
    const kept = placed > summaryIndex ? params.messages[placed] : undefined;
    const messages = hasNotes ? params.messages.filter((m) => !isNotesMessage(m)) : params.messages;
    const rest = hasNotes ? { ...params, messages } : params;
    const replaying = params.prompt === undefined;
    const { note: candidate, turn } = this.prepareNote(rest);
    // Notes that are there already went before the current message.
    const inPlace = kept !== undefined;
    // Without a certain place, no notes are better than misplaced ones.
    const placeable =
      inPlace ||
      (turn &&
        !(replaying && isMidTurn(messages.at(-1))) &&
        turnStart(messages, turn) !== undefined);
    if (!candidate || !placeable) return this.assembleContributors(rest, undefined, turn);
    // Empty until the budget check. Assembly can end before it, or while it waits.
    const checked: { note?: Message } = {};
    // Charge contributors only for a note that fits, before they fill the rest.
    const result = await this.assembleContributors(
      rest,
      (headroom) => {
        const cost = estimateTokens([candidate]);
        if (cost > headroom) return 0;
        checked.note = inPlace && hasSameText(kept, candidate) ? kept : candidate;
        return cost;
      },
      turn,
    );
    const { note } = checked;
    const before = inPlace
      ? params.messages.slice(0, placed).filter((m) => !isNotesMessage(m))
      : [];
    const index = inPlace
      ? stripEnvelopesBeforeCompaction(before).length
      : turn && turnStart(result.messages, turn);
    if (!note || index === undefined || this.lifecycle.disposed) return result;
    return {
      ...result,
      messages: [...result.messages.slice(0, index), note, ...result.messages.slice(index)],
      estimatedTokens: result.estimatedTokens + estimateTokens([note]),
    };
  }

  /** The guidance for this call as a message. None if it does not apply. */
  private prepareNote(params: Params): {
    note?: Message;
    turn?: ReturnType<TurnLifecycle["turn"]>;
  } {
    try {
      const { lifecycle } = this;
      if (lifecycle.disposed) return {};
      const run = lifecycle.capture.lookup(params);
      // Also without guidance, because it can be turned on before the next attempt.
      const turn = lifecycle.turn(params, run);
      const config = this.getConfig();
      const { enabled, agents } = config.modelGuidance;
      // A memory flush writes files for the host. Nobody reads a reply.
      if (!config.enabled || !enabled || (run ?? turn)?.trigger === "memory") return { turn };
      // The host names the agent even if the run capture and the session key do not.
      const hostAgent: unknown = params.runtimeContext?.sessionTarget?.agentId;
      const agentId =
        typeof hostAgent === "string" && hostAgent ? hostAgent : agentIdOf(run, params.sessionKey);
      if (agents && (agentId === undefined || !agents.includes(agentId))) return { turn };
      const provider = providerId(params.runtimeSettings);
      const guidance = modelGuidance(config.modelGuidance, params.model, provider);
      if (!guidance) return { turn };
      const { ephemeralCacheOptOut } = config;
      const envelope = buildEnvelope([guidance], Infinity, ephemeralCacheOptOut, turn?.startedAtMs);
      return envelope ? { note: markNotes(envelope.message), turn } : { turn };
    } catch {
      return {};
    }
  }

  private async assembleContributors(
    params: Params,
    reserve: (headroom: number) => number = () => 0,
    turn?: ReturnType<TurnLifecycle["turn"]>,
  ): ReturnType<ContextEngine["assemble"]> {
    const started = performance.now();
    const produced = await this.assembleRegistered(params, reserve);
    return this.appendWorkspace(produced, params, started, turn);
  }

  /** Contributor fan-out and its memo. Workspace env is applied after every return. */
  private async assembleRegistered(
    params: Params,
    reserve: (headroom: number) => number = () => 0,
  ): ReturnType<ContextEngine["assemble"]> {
    let base = { messages: params.messages, estimatedTokens: 0 };
    try {
      const config = this.getConfig();
      const { lifecycle } = this;
      const { sessionId, sessionKey, tokenBudget } = params;
      const prompt = params.prompt ?? "";
      const run = lifecycle.capture.lookup(params);
      const promptHash = hashTurnPrompt(prompt);
      const memoKey = (run?.runId ? "run:" + run.runId : "session:" + sessionId) + ":" + promptHash;
      const memo = lifecycle.memo(memoKey, sessionId, run?.runId, params.prompt === undefined);
      const state =
        this.store && config.compaction.enabled && !lifecycle.disposed
          ? await this.store.get(sessionId).catch(() => undefined)
          : undefined;
      if (lifecycle.disposed || !config.enabled) {
        const messages = projectCompactedMessages(params.messages, state, params);
        return { messages, estimatedTokens: estimateTokens(messages) };
      }
      // Preserve prior-turn envelopes append-only across turns so provider prefix caches stay intact.
      // Always apply compaction-boundary cleanup identically on initial assembly and memoized retries.
      const messages = appendCompactionSummaryRecallHint(
        projectCompactedMessages(stripEnvelopesBeforeCompaction(params.messages), state, params),
        params,
      );
      base = { messages, estimatedTokens: estimateTokens(messages) };
      const available = tokenBudget === undefined ? Infinity : tokenBudget - base.estimatedTokens;
      const headroom = available - reserve(available);
      if (memo) {
        const envelope = memo.envelopeMessage;
        const alreadyPresent =
          envelope !== null &&
          (memo.envelopeBaseline
            ? hasEnvelopeCopy(messages, envelope, memo.envelopeBaseline, params.messages)
            : messages.includes(envelope));
        if (!envelope || alreadyPresent || isMidTurn(messages.at(-1))) return base;
        const cost = estimateTokens([envelope]);
        return headroom >= Math.max(cost, config.minHeadroomTokens)
          ? { messages: [...messages, envelope], estimatedTokens: base.estimatedTokens + cost }
          : base;
      }
      const remember = (message: Params["messages"][number] | null) => {
        const baseline = message
          ? captureEnvelopeBaseline(messages, message, params.messages)
          : undefined;
        lifecycle.remember(memoKey, sessionId, run?.runId, message, baseline);
      };
      if (run?.trigger !== "memory" && (!prompt.trim() || isInternalTurn(prompt))) return base;
      const assemblyId = lifecycle.nextAssemblyId();
      const mark = (contributorId: string, status: Status) =>
        lifecycle.mark({
          contributorId,
          runId: run?.runId,
          sessionId,
          sessionKey,
          record: { assemblyId, attemptedAtMs: Date.now(), promptHash, status },
        });
      const registered = lifecycle.registry.list();
      if (run?.trigger === "memory") {
        remember(null);
        for (const { id } of registered) mark(id, "skipped");
        return base;
      }
      const contributors = registered.filter((c) => !config.disabledContributors.includes(c.id));
      const hostAgent: unknown = params.runtimeContext?.sessionTarget?.agentId;
      const agentId =
        typeof hostAgent === "string" && hostAgent ? hostAgent : agentIdOf(run, sessionKey);
      if (contributors.length === 0) {
        remember(null);
        return base;
      }
      if (headroom < config.minHeadroomTokens || headroom * 4 < MIN_ENVELOPE_CHARS) {
        for (const { id } of contributors) mark(id, "skipped");
        this.host.logger.debug?.(JSON.stringify({ assemblyId, reason: "skipped_budget_tight" }));
        return base;
      }

      const controller = lifecycle.begin(sessionId, run?.runId);
      const start = performance.now();
      const deadline = start + config.totalTimeoutMs;
      const request = {
        supportsAtomicContext: true,
        assemblyId,
        sessionId,
        sessionKey,
        agentId,
        prompt,
        messages,
        tokenBudget,
        availableTools: params.availableTools,
        citationsMode: params.citationsMode,
        modelId: params.model,
        modelProviderId: providerId(params.runtimeSettings),
        workspaceDir: run?.workspaceDir ?? this.workspaceDir,
        run,
      };
      try {
        const outcomes = await Promise.allSettled(
          contributors.map((c) => {
            const ceiling = Object.hasOwn(config.contributorTimeouts, c.id)
              ? config.contributorTimeouts[c.id]
              : config.contributorTimeoutMs;
            const budget = Math.max(0, Math.min(ceiling, Math.ceil(deadline - performance.now())));
            return prepare(c, request, budget, controller.signal);
          }),
        );
        if (controller.signal.aborted) return base;
        const maxChars = Math.min(config.maxInjectedChars, headroom * 4);
        const blocks: string[] = [];
        const whole: Array<{ index: number; text: string }> = [];
        let used = ENVELOPE_OVERHEAD;
        const timings = outcomes.map((outcome, index) => {
          const contributorId = contributors[index].id;
          const { status, text, durationMs, atomic }: Prepared =
            outcome.status === "fulfilled"
              ? outcome.value
              : { status: "error", durationMs: performance.now() - start };
          if (atomic && text) whole.push({ index, text });
          else if (text) {
            used += text.length + (blocks.length ? 2 : 0);
            blocks.push(text);
          }
          if (status === "error" || status === "timeout")
            this.host.logger.warn(
              JSON.stringify({ assemblyId, contributorId, reason: status, durationMs }),
            );
          return { contributorId, status, durationMs };
        });
        // Never let a later truncation marker split an atomic contribution.
        for (const { index, text } of whole) {
          const size = text.length + (blocks.length ? 2 : 0);
          if (used + size <= maxChars) {
            blocks.push(text);
            used += size;
          } else timings[index].status = "skipped";
        }
        for (const { contributorId, status } of timings) mark(contributorId, status);
        const envelope = buildEnvelope(blocks, maxChars, config.ephemeralCacheOptOut);
        remember(envelope?.message ?? null);
        if (envelope?.truncated)
          this.host.logger.warn(JSON.stringify({ assemblyId, reason: "truncated" }));
        const data = { assemblyId, durationMs: performance.now() - start, contributors: timings };
        if (config.debugPerfTiming) this.host.logger.debug?.(JSON.stringify(data));
        try {
          if (run?.runId)
            this.host.agent?.events?.emitAgentEvent?.({
              runId: run.runId,
              sessionKey,
              stream: "plugin:context-engine",
              data,
            });
        } catch {
          /* Telemetry is best effort. */
        }
        return envelope
          ? {
              messages: [...messages, envelope.message],
              estimatedTokens: base.estimatedTokens + estimateTokens([envelope.message]),
            }
          : base;
      } finally {
        lifecycle.finish(controller);
      }
    } catch {
      // The host can still submit the canonical turn if an integration is unavailable.
      return base;
    }
  }

  /**
   * Names and paths only, after contributor assembly. Strictly append-only within a run:
   * never overwrites or deletes a previously sent workspaceEnv message, injects at most once
   * per run with a stable turn timestamp, and keeps every contributor message on timeout/abort.
   */
  private async appendWorkspace(
    produced: { messages: Message[]; estimatedTokens: number },
    params: Params,
    started: number,
    turn?: ReturnType<TurnLifecycle["turn"]>,
  ): ReturnType<ContextEngine["assemble"]> {
    try {
      const config = this.getConfig();
      const { lifecycle } = this;
      const promptMissing = params.prompt === undefined;
      // Same-run guard: if this run already injected a workspaceEnv message, never overwrite,
      // delete, or duplicate it. On a failover retry whose messages omit it, reuse the exact
      // same message object if workspaceEnv is still enabled and fits headroom.
      const priorInRun = turn?.workspaceEnvMessage;
      if (priorInRun) {
        const alreadyPresent = turn?.workspaceEnvBaseline
          ? hasEnvelopeCopy(
              produced.messages,
              priorInRun,
              turn.workspaceEnvBaseline,
              params.messages,
            )
          : produced.messages.includes(priorInRun);
        if (alreadyPresent) {
          return produced;
        }
        if (lifecycle.disposed || !config.enabled || !config.workspaceEnv.enabled) return produced;
        const available =
          params.tokenBudget === undefined
            ? Infinity
            : params.tokenBudget - produced.estimatedTokens;
        const cost = estimateTokens([priorInRun]);
        return available >= Math.max(cost, config.minHeadroomTokens)
          ? {
              messages: [...produced.messages, priorInRun],
              estimatedTokens: produced.estimatedTokens + cost,
            }
          : produced;
      }
      if (!turn && promptMissing && hasWorkspaceEnvInCurrentTurn(produced.messages)) {
        return produced;
      }
      if (lifecycle.disposed || !config.enabled || !config.workspaceEnv.enabled) return produced;
      const prompt = params.prompt ?? "";
      const run = lifecycle.capture.lookup(params);
      if (run?.trigger === "memory") return produced;
      if (!promptMissing && (!prompt.trim() || isInternalTurn(prompt))) return produced;
      const hostAgent: unknown = params.runtimeContext?.sessionTarget?.agentId;
      const agentId =
        typeof hostAgent === "string" && hostAgent ? hostAgent : agentIdOf(run, params.sessionKey);
      const available =
        params.tokenBudget === undefined ? Infinity : params.tokenBudget - produced.estimatedTokens;
      if (available < config.minHeadroomTokens) return produced;
      const budgetMs = Math.max(0, Math.ceil(started + config.totalTimeoutMs - performance.now()));
      const controller = lifecycle.begin(params.sessionId, run?.runId);
      let block: string | undefined;
      try {
        block = await prepareWorkspaceEnv({
          config: config.workspaceEnv,
          agentId,
          sessionKey: params.sessionKey,
          prompt,
          promptMissing,
          messages: produced.messages,
          signal: controller.signal,
          budgetMs,
        });
      } finally {
        lifecycle.finish(controller);
      }
      if (lifecycle.disposed || !block) return produced;
      const fresh = this.getConfig();
      if (!fresh.enabled || !fresh.workspaceEnv.enabled) return produced;
      const headroom =
        params.tokenBudget === undefined ? Infinity : params.tokenBudget - produced.estimatedTokens;
      if (headroom < fresh.minHeadroomTokens) return produced;
      const maxChars = Math.min(fresh.maxInjectedChars, headroom * 4);
      const stableTimestamp = turn?.startedAtMs ?? run?.capturedAtMs ?? 0;
      const envelope = buildEnvelope(
        [block],
        maxChars,
        fresh.ephemeralCacheOptOut,
        stableTimestamp,
      );
      if (!envelope) return produced;
      markWorkspaceEnv(envelope.message);
      if (turn) {
        turn.workspaceEnvMessage = envelope.message;
        turn.workspaceEnvBaseline = captureEnvelopeBaseline(
          produced.messages,
          envelope.message,
          params.messages,
        );
      }
      return {
        messages: [...produced.messages, envelope.message],
        estimatedTokens: produced.estimatedTokens + estimateTokens([envelope.message]),
      };
    } catch {
      return produced;
    }
  }
}
