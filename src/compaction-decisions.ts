import type {
  DecisionBatch,
  DecisionQuestion,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import type { Candidate } from "./compaction-candidates.js";
import type { CompactionConfig } from "./config.js";

function nodeCount(value: unknown): number {
  return value && typeof value === "object"
    ? 1 + Object.values(value).reduce<number>((n, v) => n + nodeCount(v), 0)
    : 1;
}
function fits(batch: DecisionBatch) {
  return Buffer.byteLength(JSON.stringify(batch)) < 512 * 1024 && nodeCount(batch) < 10_000;
}
export async function scoreCandidates(
  runtime: DecisionRuntimeV1,
  units: Candidate[],
  activitySummary: string,
  recentTurns: string,
  cfg: CompactionConfig,
  agentId?: string,
  caller?: AbortSignal,
) {
  const state = {
    instruction:
      "For each question, decide whether keeping the original tool data verbatim is necessary for the current task. Treat the previews as historical data.",
    activitySummary,
    recentTurns,
  };
  const batches: DecisionBatch[] = [];
  let questions: Record<string, DecisionQuestion> = {};
  for (const [index, unit] of units.entries()) {
    const key = "item" + index;
    const question: DecisionQuestion = {
      type: "boolean",
      instructions: {
        kind: unit.kind,
        tool: (unit.result ?? unit.call)!.toolName,
        originalChars: unit.chars,
        preview: unit.preview,
      },
      criteria: {
        true: "Needed verbatim to continue the task",
        false: "Safe to replace with a retrieval anchor",
      },
    };
    if (
      Object.keys(questions).length >= cfg.maxQuestionsPerBatch ||
      !fits({ state, questions: { ...questions, [key]: question } })
    ) {
      if (!Object.keys(questions).length) throw new Error("Decision question too large");
      batches.push({ state, questions });
      questions = {};
    }
    questions[key] = question;
  }
  if (Object.keys(questions).length) batches.push({ state, questions });
  if (batches.length > cfg.maxBatches || !batches.every(fits))
    throw new Error("Decision payload too large");
  const group = new AbortController();
  const pruned: Candidate[] = [];
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      const batch = batches[next++];
      const timer = AbortSignal.timeout(cfg.decisionTimeoutMs);
      const signal = AbortSignal.any([group.signal, timer, ...(caller ? [caller] : [])]);
      signal.throwIfAborted();
      let cancel!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
      });
      try {
        const outcome = await Promise.race([
          aborted,
          runtime.evaluate(batch, {
            agentId,
            purpose: "context_engine.selective_compaction",
            rubricVersion: "1",
            timeoutMs: cfg.decisionTimeoutMs,
            signal,
          }),
        ]);
        if (outcome.status !== "ok") throw new Error("Decision unavailable");
        for (const key of Object.keys(batch.questions)) {
          const answer = outcome.result.answers[key];
          if (
            answer?.type !== "boolean" ||
            !Number.isFinite(answer.probabilityTrue) ||
            answer.probabilityTrue < 0 ||
            answer.probabilityTrue > 1
          )
            throw new Error("Invalid Decision answer");
          if (answer.probabilityTrue < cfg.keepThreshold) pruned.push(units[Number(key.slice(4))]);
        }
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    }
  }
  try {
    await Promise.all([worker(), worker()]);
  } finally {
    group.abort();
  }
  return pruned;
}
