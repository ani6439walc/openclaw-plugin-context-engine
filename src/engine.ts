import { createHash } from "node:crypto";
import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { HarnessContextEngine as ContextEngine } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { EngineConfig } from "./config.js";
import {
  buildEnvelope,
  estimateTokens,
  isInternalTurn,
  stripEnvelopes,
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
  let rejectAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const result = await Promise.race([
      aborted,
      (async () => contributor.prepareTurnContext({ ...request, signal, budgetMs }))(),
    ]);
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
    signal.removeEventListener("abort", rejectAbort!);
  }
}

export class UnifiedContextEngine implements ContextEngine {
  readonly info = {
    id: "context-engine",
    name: "Unified Context Engine",
    version: "0.1.0",
    ownsCompaction: false,
    transcriptSemantics: {
      currentTurnFence: "before-current-turn-entry-v1",
      turnAdvancementIdempotency: "atomic-idempotent-v1",
    },
  } as const;
  readonly compact = delegateCompactionToRuntime;
  async ingest() {
    return { ingested: false };
  }
  async commitTurn({
    advancementKey,
  }: Pick<Parameters<NonNullable<ContextEngine["commitTurn"]>>[0], "advancementKey">): ReturnType<
    NonNullable<ContextEngine["commitTurn"]>
  > {
    // The host retries durable advancement even across process restarts. Store only a receipt.
    const receipts = this.host.runtime.state.openKeyedStoreV2<boolean>({
      namespace: "turn-advancement",
      retention: "retained",
    });
    const key = createHash("sha256").update(advancementKey).digest("hex");
    const created = await receipts.registerIfAbsent(key, true);
    return { status: created ? "committed" : "duplicate" };
  }
  constructor(
    private readonly config: EngineConfig,
    private readonly lifecycle: TurnLifecycle,
    private readonly host: Host,
    private readonly workspaceDir?: string,
  ) {}

  async assemble(params: Params): ReturnType<ContextEngine["assemble"]> {
    let base = { messages: params.messages, estimatedTokens: 0 };
    try {
      const { config, lifecycle } = this;
      if (!config.enabled || lifecycle.disposed)
        return { ...base, estimatedTokens: estimateTokens(params.messages) };
      const messages = stripEnvelopes(params.messages);
      base = { messages, estimatedTokens: estimateTokens(messages) };
      const { sessionId, sessionKey, tokenBudget } = params;
      const prompt = params.prompt ?? "";
      const run = lifecycle.capture.lookup(params);
      if (run?.trigger !== "memory" && (!prompt.trim() || isInternalTurn(prompt))) return base;
      const assemblyId = lifecycle.nextAssemblyId();
      const promptHash = hashTurnPrompt(prompt);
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
        for (const { id } of registered) mark(id, "skipped");
        return base;
      }
      const contributors = registered.filter((c) => !config.disabledContributors.includes(c.id));
      if (contributors.length === 0) return base;
      const headroom = tokenBudget === undefined ? Infinity : tokenBudget - base.estimatedTokens;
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
