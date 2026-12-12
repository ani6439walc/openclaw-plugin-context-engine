import type { CompactionStore } from "./compaction-state.js";
import type { SelectiveCompactor } from "./compaction-engine.js";
import { projectCompactedMessages, isMidTurn } from "./compaction-projection.js";
import { createHash } from "node:crypto";
import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { HarnessContextEngine as ContextEngine } from "openclaw/plugin-sdk/agent-harness-runtime";
import { raceAbort } from "./abort.js";
import type { EngineConfig } from "./config.js";
import {
  buildEnvelope,
  estimateTokens,
  isInternalTurn,
  stripEnvelopes,
  isEnvelopeMessage,
  MIN_ENVELOPE_CHARS,
} from "./envelope.js";
import {
  hashTurnPrompt,
  type TurnContextAttemptRecord,
  type TurnContextContributor,
  type TurnContextRequest,
} from "./registry.js";
import { TurnLifecycle } from "./run-context-capture.js";

type Params = Parameters<ContextEngine["assemble"]>[0];
function providerId(settings: Params["runtimeSettings"]): string | undefined {
  if (settings?.model?.provider) return settings.model.provider;
  if (settings && "provider" in settings && typeof settings.provider === "string")
    return settings.provider;
}

type Status = TurnContextAttemptRecord["status"];
type Prepared = { status: Status; text?: string; durationMs: number };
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
  private migrateLegacyReceipts(): Promise<boolean> {
    if (this.lifecycle.legacyReceiptsMigrated) return Promise.resolve(true);
    if (this.lifecycle.legacyReceiptsMigration) return this.lifecycle.legacyReceiptsMigration;
    let job!: Promise<boolean>;
    job = (async (): Promise<boolean> => {
      // Yield a microtask so single-flight slot assignment always precedes any sync throw.
      await Promise.resolve();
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
      } finally {
        if (this.lifecycle.legacyReceiptsMigration === job) {
          this.lifecycle.legacyReceiptsMigration = undefined;
        }
      }
    })();
    this.lifecycle.legacyReceiptsMigration = job;
    return job;
  }
  async commitTurn({
    advancementKey,
  }: Pick<Parameters<NonNullable<ContextEngine["commitTurn"]>>[0], "advancementKey">): ReturnType<
    NonNullable<ContextEngine["commitTurn"]>
  > {
    // The host retries durable advancement even across process restarts. Store only a receipt.
    await this.migrateLegacyReceipts();
    const receipts = this.getReceiptsStore();
    const key = createHash("sha256").update(advancementKey).digest("hex");
    if (typeof receipts.lookup === "function") {
      const alreadyBounded = await receipts.lookup(key);
      if (alreadyBounded !== undefined) return { status: "duplicate" };
    }
    // Always consult legacy retained receipts on a bounded miss so a late legacy writer or
    // deferred migration can never cause a duplicate turn to be reported as "committed".
    // Propagate lookup errors so the host outbox retries when legacy state is unknown.
    const legacy = this.host.runtime.state.openKeyedStoreV2<boolean>({
      namespace: "turn-advancement",
      retention: "retained",
    });
    if (typeof legacy.lookup === "function") {
      const existing = await legacy.lookup(key);
      if (existing !== undefined) {
        await receipts.registerIfAbsent(key, true);
        return { status: "duplicate" };
      }
    }
    const created = await receipts.registerIfAbsent(key, true);
    return { status: created ? "committed" : "duplicate" };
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
      version: "2026.12.7",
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

  async assemble(params: Params): ReturnType<ContextEngine["assemble"]> {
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
      const messages = projectCompactedMessages(
        memo ? params.messages : stripEnvelopes(params.messages),
        state,
        params,
      );
      base = { messages, estimatedTokens: estimateTokens(messages) };
      const headroom = tokenBudget === undefined ? Infinity : tokenBudget - base.estimatedTokens;
      if (memo) {
        const envelope = memo.envelopeMessage;
        if (!envelope || messages.some(isEnvelopeMessage) || isMidTurn(messages.at(-1)))
          return base;
        const cost = estimateTokens([envelope]);
        return headroom >= Math.max(cost, config.minHeadroomTokens)
          ? { messages: [...messages, envelope], estimatedTokens: base.estimatedTokens + cost }
          : base;
      }
      const remember = (message: Params["messages"][number] | null) => {
        lifecycle.remember(memoKey, sessionId, run?.runId, message);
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
        assemblyId,
        sessionId,
        sessionKey,
        agentId: run?.agentId ?? /^agent:([^:]+):/.exec(sessionKey ?? "")?.[1],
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
        const blocks: string[] = [];
        const timings = outcomes.map((outcome, index) => {
          const contributorId = contributors[index].id;
          const { status, text, durationMs }: Prepared =
            outcome.status === "fulfilled"
              ? outcome.value
              : { status: "error", durationMs: performance.now() - start };
          mark(contributorId, status);
          if (text) blocks.push(text);
          if (status === "error" || status === "timeout")
            this.host.logger.warn(
              JSON.stringify({ assemblyId, contributorId, reason: status, durationMs }),
            );
          return { contributorId, status, durationMs };
        });
        const envelope = buildEnvelope(
          blocks,
          Math.min(config.maxInjectedChars, headroom * 4),
          config.ephemeralCacheOptOut,
        );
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
}
