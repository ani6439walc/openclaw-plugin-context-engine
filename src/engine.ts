import type { CompactionStore } from "./compaction-state.js";
import type { SelectiveCompactor } from "./compaction-engine.js";
import { projectCompactedMessages, isMidTurn } from "./compaction-projection.js";
import { createHash } from "node:crypto";
import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { HarnessContextEngine as ContextEngine } from "openclaw/plugin-sdk/agent-harness-runtime";
import { raceAbort } from "./abort.js";
import type { AgentScope, EngineConfig } from "./config.js";
import {
  buildEnvelope,
  estimateTokens,
  isInternalTurn,
  stripEnvelopes,
  isEnvelopeMessage,
  isNotesMessage,
  markNotes,
  hasSameText,
  MIN_ENVELOPE_CHARS,
  ENVELOPE_OVERHEAD,
} from "./envelope.js";
import { modelGuidance } from "./model-guidance.js";
import { runtimeContext } from "./runtime-context.js";
import {
  hashTurnPrompt,
  type TurnContextAttemptRecord,
  type TurnContextContributor,
  type TurnContextRequest,
} from "./registry.js";
import { mayHideNotes, notesIndex, TurnLifecycle } from "./run-context-capture.js";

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
      version: "2026.12.18",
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
    // Replayed messages can hold earlier notes, even if no feature applies any more.
    const placed = params.messages.findLastIndex(isNotesMessage);
    const kept = placed < 0 ? undefined : params.messages[placed];
    const messages = kept ? params.messages.filter((m) => !isNotesMessage(m)) : params.messages;
    const rest = kept ? { ...params, messages } : params;
    const replaying = params.prompt === undefined;
    const { notes, turn } = this.prepareNotes(rest);
    const inPlace = replaying && kept !== undefined;
    // Without a certain place, no notes are better than a second copy.
    const placeable =
      inPlace ||
      (turn &&
        !(replaying && isMidTurn(messages.at(-1))) &&
        (kept !== undefined || !mayHideNotes(messages, turn)));
    if (!notes.length || !placeable) return this.assembleContributors(rest);
    // Empty until the budget check. Assembly can end before it, or while it waits.
    const checked: { note?: Message } = {};
    // Charge contributors only for the note that fits, before they fill the rest.
    const result = await this.assembleContributors(rest, (headroom) => {
      const fitting = notes.filter((candidate) => estimateTokens([candidate]) <= headroom);
      const same = inPlace && fitting.some((candidate) => hasSameText(kept, candidate));
      checked.note = same ? kept : fitting[0];
      return checked.note ? estimateTokens([checked.note]) : 0;
    });
    const { note } = checked;
    // A host loop that omits the prompt replays the current turn with the notes in place.
    const before = inPlace
      ? params.messages.slice(0, placed).filter((m) => !isNotesMessage(m))
      : [];
    const index = inPlace
      ? (result.messages.some(isEnvelopeMessage) ? before : stripEnvelopes(before)).length
      : turn && notesIndex(result.messages, turn);
    if (!note || index === undefined || this.lifecycle.disposed) return result;
    return {
      ...result,
      messages: [...result.messages.slice(0, index), note, ...result.messages.slice(index)],
      estimatedTokens: result.estimatedTokens + estimateTokens([note]),
    };
  }

  /** Candidate notes in order of preference. None if no feature applies to this call. */
  private prepareNotes(params: Params): {
    notes: Message[];
    turn?: ReturnType<TurnLifecycle["turn"]>;
  } {
    try {
      const { lifecycle } = this;
      if (lifecycle.disposed) return { notes: [] };
      const { sessionId, sessionKey, prompt } = params;
      const run = lifecycle.capture.lookup(params);
      // Also without a feature, because one can be turned on before the next attempt.
      const turn = lifecycle.turn(sessionId, run, prompt, params.messages);
      const config = this.getConfig();
      // A memory flush writes files for the host. Nobody reads a reply.
      if (!config.enabled || (run ?? turn)?.trigger === "memory") return { notes: [] };
      // The host names the agent even if the run capture and the session key do not.
      const hostAgent: unknown = params.runtimeContext?.sessionTarget?.agentId;
      const agentId =
        typeof hostAgent === "string" && hostAgent ? hostAgent : agentIdOf(run, sessionKey);
      const applies = (feature: AgentScope & { enabled: boolean }) =>
        feature.enabled &&
        (!feature.agents || (agentId !== undefined && feature.agents.includes(agentId)));
      const guided = applies(config.modelGuidance);
      const described = applies(config.runtimeContext);
      if (!guided && !described) return { notes: [] };
      const provider = providerId(params.runtimeSettings);
      const guidance = guided
        ? modelGuidance(config.modelGuidance, params.model, provider)
        : undefined;
      // Internal turns can still answer a person, so guidance stays. They have no inbound
      // message, so channel and sender would describe someone else's turn. A replay without
      // a known turn counts as internal.
      const facts =
        described && turn && !turn.internal
          ? runtimeContext(params.model, provider, params.runtimeContext)
          : undefined;
      // Guidance outranks facts the host already shows the model elsewhere.
      const variants = guidance && facts ? [[guidance, facts], [guidance]] : [[guidance ?? facts]];
      const notes = variants.flatMap((blocks) => {
        const present = blocks.filter((block) => block !== undefined);
        const { ephemeralCacheOptOut } = config;
        const envelope = buildEnvelope(present, Infinity, ephemeralCacheOptOut, turn?.startedAtMs);
        return envelope ? [markNotes(envelope.message)] : [];
      });
      return { notes, turn };
    } catch {
      return { notes: [] };
    }
  }

  private async assembleContributors(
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
      const messages = projectCompactedMessages(
        memo ? params.messages : stripEnvelopes(params.messages),
        state,
        params,
      );
      base = { messages, estimatedTokens: estimateTokens(messages) };
      const available = tokenBudget === undefined ? Infinity : tokenBudget - base.estimatedTokens;
      const headroom = available - reserve(available);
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
        supportsAtomicContext: true,
        assemblyId,
        sessionId,
        sessionKey,
        agentId: agentIdOf(run, sessionKey),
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
}
