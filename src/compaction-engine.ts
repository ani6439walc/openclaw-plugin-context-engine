import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import { contentBlockChars, estimateTokens, messageTextChars } from "./envelope.js";
import type { CompactionConfig } from "./config.js";
import {
  protectedSplit,
  candidates,
  recentContext,
  type Candidate,
} from "./compaction-candidates.js";
import { scoreCandidates } from "./compaction-decisions.js";
import {
  COMPACTION_RECALL_HINT_MARKER,
  createFingerprintCache,
  formatCompactionRecallHint,
  isToolCall,
  projectCompactedMessages,
  type Fields,
} from "./compaction-projection.js";
import { readWindow, refreshAnchors } from "./compaction-transcript.js";
import {
  MAX_STATE_BYTES,
  type CompactionStore,
  type CompactionStateV1,
} from "./compaction-state.js";

type Params = Parameters<typeof delegateCompactionToRuntime>[0];
const FALLBACK_YIELD_CHUNK = 16;
const yieldEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
export const FALLBACK_COMPACTION_INSTRUCTIONS =
  "Keep verbatim: paths, cmds, exit codes, errors, IDs/SHAs/URLs, decisions, constraints, pending asks. !drop IDs; !invent outcomes.";

function withFallbackInstructions(p: Params): Params {
  const existing = p.customInstructions?.trim();
  if (existing?.includes(FALLBACK_COMPACTION_INSTRUCTIONS)) return p;
  return {
    ...p,
    customInstructions: existing
      ? `${existing}\n${FALLBACK_COMPACTION_INSTRUCTIONS}`
      : FALLBACK_COMPACTION_INSTRUCTIONS,
  };
}
function addAnchors(
  state: CompactionStateV1,
  units: Candidate[],
  boundaryEntryId: string,
  now: number,
): CompactionStateV1 {
  const prunedToolCalls = Object.assign(Object.create(null), state.prunedToolCalls);
  const prunedToolResults = Object.assign(Object.create(null), state.prunedToolResults);
  for (const u of units) {
    if (u.call) prunedToolCalls[u.id] = u.call;
    if (u.result) prunedToolResults[u.id] = u.result;
  }
  return {
    ...state,
    revision: state.revision + 1,
    updatedAtMs: now,
    boundaryEntryId,
    prunedToolCalls,
    prunedToolResults,
  };
}
export class SelectiveCompactor {
  private readonly active = new Map<string, Promise<unknown>>();
  private readonly getConfig: () => CompactionConfig;
  constructor(
    cfg: CompactionConfig | (() => CompactionConfig),
    private readonly runtime: OpenClawPluginApi["runtime"],
    private readonly store: CompactionStore,
    private readonly logger?: Pick<OpenClawPluginApi["logger"], "warn">,
  ) {
    this.getConfig = typeof cfg === "function" ? cfg : () => cfg;
  }
  async compact(p: Params): ReturnType<typeof delegateCompactionToRuntime> {
    const pending = this.active.get(p.sessionId);
    const operation = (pending ?? Promise.resolve()).catch(() => {}).then(() => this.run(p));
    this.active.set(p.sessionId, operation);
    try {
      return await operation;
    } finally {
      if (this.active.get(p.sessionId) === operation) this.active.delete(p.sessionId);
    }
  }
  private async run(p: Params): ReturnType<typeof delegateCompactionToRuntime> {
    p.abortSignal?.throwIfAborted();
    const cfg = this.getConfig();
    if (
      cfg.enabled &&
      p.runtimeContext?.preflightCompactionTrigger !== "transcript_bytes" &&
      p.sessionTarget
    ) {
      try {
        const result = await this.select(p, cfg);
        if (result) return result;
      } catch {
        p.abortSignal?.throwIfAborted();
      }
    }
    p.abortSignal?.throwIfAborted();
    const latestCfg = this.getConfig();
    if (latestCfg.enabled && !latestCfg.fallbackToRuntime)
      return { ok: false, compacted: false, reason: "jev-not-converged" };
    const fallback = await delegateCompactionToRuntime(withFallbackInstructions(p));
    if (fallback.ok && fallback.compacted) {
      const ids = new Set([
        p.sessionId,
        fallback.result?.sessionTarget?.sessionId,
        fallback.result?.sessionId,
      ]);
      for (const id of ids) if (id) await this.store.delete(id);
    }
    return fallback;
  }
  private async select(p: Params, cfg: CompactionConfig) {
    const agentId = p.agentId ?? p.sessionTarget?.agentId;
    const target = {
      agentId,
      sessionId: p.sessionId,
      sessionKey: p.sessionKey,
      storePath: p.sessionTarget?.storePath,
    };
    const window = await readWindow(target, p.abortSignal);
    const existing = await this.store.get(p.sessionId);
    if (!this.getConfig().enabled) return;
    const now = Date.now();
    const state: CompactionStateV1 = existing
      ? refreshAnchors(existing, window.messages)
      : {
          version: 1,
          sessionId: p.sessionId,
          revision: 0,
          updatedAtMs: now,
          boundaryEntryId: "",
          prunedToolCalls: {},
          prunedToolResults: {},
        };
    const assertEnabled = () => {
      if (!this.getConfig().enabled) throw new Error("Compaction disabled");
    };
    if (
      existing &&
      JSON.stringify(state) !== JSON.stringify(existing) &&
      !(await this.store.save(state, p.abortSignal, assertEnabled))
    )
      return;
    if (!this.getConfig().enabled) return;
    const raw = window.messages.map((e) => e.message);
    const fingerprintCache = createFingerprintCache();
    const projection = { ...p, replayAccounting: true, fingerprintCache };
    const projected = projectCompactedMessages(raw, state, projection);
    // Reserve the possible recall-hint delta conservatively for native compaction summaries
    // because tool availability (sessions_history) is unknown at compaction time.
    const compactionSummaryTokens = (() => {
      const summary = window.compactionSummary;
      if (summary === undefined) return window.compactionSummaryTokens;
      const rawTokens = Math.ceil(summary.length / 4);
      if (!p.sessionKey || summary.includes(COMPACTION_RECALL_HINT_MARKER)) {
        return rawTokens;
      }
      const hint = formatCompactionRecallHint(p.sessionKey);
      const augmented = summary.trim().length > 0 ? `${summary.trimEnd()}\n\n${hint}` : hint;
      return Math.max(rawTokens, Math.ceil(augmented.length / 4));
    })();
    let baseChars = 0;
    for (const msg of projected) baseChars += messageTextChars(msg);
    const tokensBefore = compactionSummaryTokens + Math.ceil(baseChars / 4);
    const budget = p.tokenBudget ?? p.runtimeSettings?.limits?.promptTokenBudget;
    const targetTokens =
      budget == null ? undefined : Math.floor(budget * cfg.targetUtilizationRatio);
    const reason = p.reason ?? p.runtimeContext?.forceReason;
    const manual = reason === "manual" || (reason === undefined && p.force === true);
    if (
      (Object.keys(state.prunedToolResults).length || Object.keys(state.prunedToolCalls).length) &&
      targetTokens !== undefined &&
      tokensBefore <= targetTokens &&
      !manual &&
      reason !== "overflow"
    )
      return {
        ok: true,
        compacted: true,
        reason: "jev-already-bounded",
        result: {
          tokensBefore,
          tokensAfter: tokensBefore,
          firstKeptEntryId: state.boundaryEntryId,
          details: { mode: "jev-already-bounded", revision: state.revision },
        },
      };
    const split = protectedSplit(projected, tokensBefore, cfg);
    const allUnits = candidates(
      window.messages.slice(0, split),
      state,
      cfg,
      now,
      fingerprintCache,
      Infinity,
      window.messages.slice(split),
    );
    if (!allUnits.length) return;
    const boundary = window.messages[split].entryId;
    const count = (s: CompactionStateV1) =>
      compactionSummaryTokens + estimateTokens(projectCompactedMessages(raw, s, projection));
    const meetsGoal = (reclaimed: number, tokensAfter: number) =>
      reclaimed >= (manual ? 1 : cfg.minReclaimedTokens) &&
      (manual || reclaimed / Math.max(1, tokensBefore) >= cfg.minReclaimedRatio) &&
      (targetTokens === undefined || tokensAfter <= targetTokens);
    // Precompute replay-safe per-candidate net char savings in a single O(N) pass so neither
    // the upper-bound gate nor deterministic fallback is misled by growing small stubs or
    // repeated full-window reprojections.
    const projectedAll = projectCompactedMessages(
      raw,
      addAnchors(state, allUnits, boundary, now),
      projection,
    );
    const callSavingsChars = new Map<string, number>();
    const resultSavingsChars = new Map<string, number>();
    for (let i = 0; i < projected.length; i++) {
      if (i > 0 && i % FALLBACK_YIELD_CHUNK === 0) {
        p.abortSignal?.throwIfAborted();
        await yieldEventLoop();
        p.abortSignal?.throwIfAborted();
      }
      p.abortSignal?.throwIfAborted();
      const beforeMsg = projected[i];
      const afterMsg = projectedAll[i];
      if (beforeMsg === afterMsg) continue;
      const m = beforeMsg as unknown as Fields;
      if ((m.role === "tool" || m.role === "toolResult") && typeof m.toolCallId === "string") {
        resultSavingsChars.set(
          m.toolCallId,
          messageTextChars(beforeMsg) - messageTextChars(afterMsg),
        );
      } else if (
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        Array.isArray((afterMsg as unknown as Fields).content)
      ) {
        const afterBlocks = (afterMsg as unknown as Fields).content as unknown[];
        for (let j = 0; j < m.content.length; j++) {
          const beforeBlock = m.content[j];
          const afterBlock = afterBlocks[j];
          if (beforeBlock !== afterBlock && isToolCall(beforeBlock)) {
            callSavingsChars.set(
              beforeBlock.id,
              contentBlockChars(beforeBlock) - contentBlockChars(afterBlock),
            );
          }
        }
      }
    }
    const maxPairedSavingsChars = (units: readonly Candidate[]) => {
      let total = 0;
      for (const u of units) {
        const callDelta = u.call ? (callSavingsChars.get(u.id) ?? 0) : 0;
        const resultDelta = u.result ? (resultSavingsChars.get(u.id) ?? 0) : 0;
        const net = callDelta + resultDelta;
        if (net > 0) total += net;
      }
      return total;
    };
    const maxResultOnlySavingsChars = (units: readonly Candidate[]) => {
      let total = 0;
      for (const u of units) {
        if (!u.result) continue;
        const resultDelta = resultSavingsChars.get(u.id) ?? 0;
        if (resultDelta > 0) total += resultDelta;
      }
      return total;
    };
    const optimisticTokens = (savingsChars: number) =>
      compactionSummaryTokens + Math.ceil(Math.max(0, baseChars - savingsChars) / 4);
    const decisionCap = Math.min(256, cfg.maxBatches * cfg.maxQuestionsPerBatch);
    const decisionUnits = allUnits.slice(0, decisionCap);
    const optimisticDecision = optimisticTokens(maxPairedSavingsChars(decisionUnits));
    const optimisticResultOnly = optimisticTokens(maxResultOnlySavingsChars(allUnits));
    const canDecisionFit = meetsGoal(tokensBefore - optimisticDecision, optimisticDecision);
    const canResultOnlyFit = meetsGoal(tokensBefore - optimisticResultOnly, optimisticResultOnly);
    if (!canDecisionFit && !canResultOnlyFit) return;
    const persistRevision = async (next: CompactionStateV1) => {
      if (!(await this.store.save(next, p.abortSignal, assertEnabled))) return false;
      if (!this.getConfig().enabled) {
        // Roll back the undelivered revision inside the per-session queue without the caller's
        // abortSignal so simultaneous cancellation + disable cannot skip rollback.
        try {
          const restored = existing ? await this.store.save(state) : false;
          if (!restored) await this.store.delete(p.sessionId);
        } catch (error) {
          this.store.evict(p.sessionId);
          this.logger?.warn(
            `context-engine: failed rolling back undelivered compaction revision ${next.revision} for session ${p.sessionId}: ${String(error)}`,
          );
          throw error;
        }
        return false;
      }
      return true;
    };
    const started = performance.now();
    let fallbackCause: "decision_missing" | "decision_error" | "no_convergence" | undefined;
    if (typeof this.runtime.decisions?.evaluate === "function") {
      if (!canDecisionFit) {
        fallbackCause = "no_convergence";
      } else {
        const summary = (await getSessionEntryAsync(target).catch(() => undefined))
          ?.activitySummary;
        const activitySummary =
          summary?.sessionId === p.sessionId
            ? summary.text.slice(0, cfg.activitySummaryMaxChars)
            : "";
        let pruned: Candidate[] | undefined;
        try {
          pruned = await scoreCandidates(
            this.runtime.decisions,
            decisionUnits,
            activitySummary,
            recentContext(raw, cfg.recentTurnsContextChars),
            cfg,
            agentId,
            p.abortSignal,
          );
        } catch {
          p.abortSignal?.throwIfAborted();
          fallbackCause = "decision_error";
        }
        const decisionLatencyMs = Math.round(performance.now() - started);
        p.abortSignal?.throwIfAborted();
        if (!this.getConfig().enabled) return;
        if (pruned) {
          const next = addAnchors(state, pruned, boundary, now);
          const tokensAfter = count(next);
          const reclaimed = tokensBefore - tokensAfter;
          if (meetsGoal(reclaimed, tokensAfter)) {
            if (!(await persistRevision(next))) return;
            return {
              ok: true,
              compacted: true,
              reason: "jev-selective",
              result: {
                tokensBefore,
                tokensAfter,
                firstKeptEntryId: boundary,
                details: {
                  mode: "jev-selective",
                  revision: next.revision,
                  scoredUnits: decisionUnits.length,
                  prunedToolCalls: pruned.filter((u) => u.call).length,
                  prunedToolResults: pruned.filter((u) => u.result).length,
                  keptVerbatim: decisionUnits.length - pruned.length,
                  usedActivitySummary: !!activitySummary,
                  decisionLatencyMs,
                },
              },
            };
          }
          fallbackCause = "no_convergence";
        }
      }
    } else {
      fallbackCause = "decision_missing";
    }
    if (!canResultOnlyFit) return;
    // Safe deterministic degradation: preserve conversation text, protected tail, and tool-call
    // arguments; scan oldest-first over strictly shrinking tool results within the 56 KiB durable
    // state limit (deferring only the latest 1 read per canonical skill/reference path after
    // general outputs and older duplicate reads) in O(N) with chunked async yields so host timers
    // can cancel mid-fallback.
    const resultOnlyUnits: Array<Candidate & { savedChars: number }> = allUnits
      .filter((u): u is Candidate & { result: NonNullable<Candidate["result"]> } => {
        if (!u.result) return false;
        return (resultSavingsChars.get(u.id) ?? 0) > 0;
      })
      .sort((a, b) => {
        const aDeferred = a.isLatestSkillRef ? 1 : 0;
        const bDeferred = b.isLatestSkillRef ? 1 : 0;
        return (
          aDeferred - bDeferred ||
          (a.resultOrder ?? Infinity) - (b.resultOrder ?? Infinity) ||
          b.result.originalChars - a.result.originalChars
        );
      })
      .map((u) => ({
        id: u.id,
        kind: "toolResult",
        result: u.result,
        resultOrder: u.resultOrder,
        skillRefPath: u.skillRefPath,
        isLatestSkillRef: u.isLatestSkillRef,
        preview: u.preview,
        chars: u.result.originalChars,
        savedChars: resultSavingsChars.get(u.id) ?? 0,
      }));
    if (!resultOnlyUnits.length) return;
    const baseStateForSize = {
      ...state,
      revision: state.revision + 1,
      updatedAtMs: now,
      boundaryEntryId: boundary,
      prunedToolCalls: { ...state.prunedToolCalls },
      prunedToolResults: { ...state.prunedToolResults },
    };
    let stateBytes = Buffer.byteLength(JSON.stringify(baseStateForSize));
    if (stateBytes > MAX_STATE_BYTES) return;
    let hasResultEntries = Object.keys(state.prunedToolResults).length > 0;
    const degraded: Candidate[] = [];
    let savedChars = 0;
    let converged = false;
    for (let idx = 0; idx < resultOnlyUnits.length; idx++) {
      if (idx > 0 && idx % FALLBACK_YIELD_CHUNK === 0) {
        p.abortSignal?.throwIfAborted();
        await yieldEventLoop();
        p.abortSignal?.throwIfAborted();
      }
      p.abortSignal?.throwIfAborted();
      const unit = resultOnlyUnits[idx];
      const entryBytes =
        (hasResultEntries ? 1 : 0) +
        Buffer.byteLength(JSON.stringify(unit.id)) +
        1 +
        Buffer.byteLength(JSON.stringify(unit.result));
      if (stateBytes + entryBytes > MAX_STATE_BYTES) {
        if (stateBytes + 120 > MAX_STATE_BYTES) break;
        continue;
      }
      stateBytes += entryBytes;
      hasResultEntries = true;
      degraded.push(unit);
      savedChars += unit.savedChars;
      const estTokensAfter =
        compactionSummaryTokens + Math.ceil(Math.max(0, baseChars - savedChars) / 4);
      if (meetsGoal(tokensBefore - estTokensAfter, estTokensAfter)) {
        converged = true;
        break;
      }
    }
    p.abortSignal?.throwIfAborted();
    if (!converged || !this.getConfig().enabled) return;
    const degradedState = addAnchors(state, degraded, boundary, now);
    const degradedTokensAfter = count(degradedState);
    if (!meetsGoal(tokensBefore - degradedTokensAfter, degradedTokensAfter)) return;
    if (!(await persistRevision(degradedState))) return;
    return {
      ok: true,
      compacted: true,
      reason: "jev-deterministic-fallback",
      result: {
        tokensBefore,
        tokensAfter: degradedTokensAfter,
        firstKeptEntryId: boundary,
        details: {
          mode: "jev-deterministic-fallback",
          fallbackCause,
          revision: degradedState.revision,
          scoredUnits: allUnits.length,
          prunedToolCalls: 0,
          prunedToolResults: degraded.length,
          keptVerbatim: allUnits.length - degraded.length,
          usedActivitySummary: false,
          decisionLatencyMs: Math.round(performance.now() - started),
        },
      },
    };
  }
}
