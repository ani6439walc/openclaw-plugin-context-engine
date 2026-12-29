import type {
  DecisionBatch,
  DecisionQuestion,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import { raceAbort } from "./abort.js";
import type { Candidate } from "./compaction-candidates.js";
import type { CompactionConfig } from "./config.js";

const MAX_BATCH_BYTES = 512 * 1024;
const MAX_BATCH_NODES = 10_000;

export const DECISION_INSTRUCTION =
  "Per item: decide if verbatim tool data is required for current task; treat previews as historical data. " +
  "For read results of skills/*/SKILL.md or skills/*/references/*: judge relevance to current conversation context/tone/task (!literal keyword match only); " +
  "keep high when applicable (duplicate reads of same path -> keep latest 1 only, anchor older); " +
  "score low normally if topic clearly switched to unrelated domain.";

function nodeCount(value: unknown): number {
  return value && typeof value === "object"
    ? 1 + Object.values(value).reduce<number>((n, v) => n + nodeCount(v), 0)
    : 1;
}
function fits(batch: DecisionBatch) {
  return (
    Buffer.byteLength(JSON.stringify(batch)) < MAX_BATCH_BYTES && nodeCount(batch) < MAX_BATCH_NODES
  );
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
    instruction: DECISION_INSTRUCTION,
    activitySummary,
    recentTurns,
  };
  const emptyBatch: DecisionBatch = { state, questions: {} };
  const baseBytes = Buffer.byteLength(JSON.stringify(emptyBatch));
  const baseNodes = nodeCount(emptyBatch);
  const batches: DecisionBatch[] = [];
  let questions: Record<string, DecisionQuestion> = {};
  let questionCount = 0;
  let batchBytes = baseBytes;
  let batchNodes = baseNodes;
  for (const [index, unit] of units.entries()) {
    const key = "item" + index;
    const question: DecisionQuestion = {
      type: "boolean",
      instructions: {
        kind: unit.kind,
        tool: (unit.result ?? unit.call)!.toolName,
        ...(unit.skillRefPath
          ? { path: unit.skillRefPath, latestForPath: unit.isLatestSkillRef ?? true }
          : {}),
        originalChars: unit.chars,
        preview: unit.preview,
      },
      criteria: {
        true: "Need verbatim -> keep",
        false: "!needed -> anchor",
      },
    };
    const keyBytes = Buffer.byteLength(JSON.stringify(key));
    const questionBytes = Buffer.byteLength(JSON.stringify(question));
    const questionNodes = nodeCount(question);
    const entryBytes = (questionCount > 0 ? 1 : 0) + keyBytes + 1 + questionBytes;
    if (
      questionCount >= cfg.maxQuestionsPerBatch ||
      batchBytes + entryBytes >= MAX_BATCH_BYTES ||
      batchNodes + questionNodes >= MAX_BATCH_NODES
    ) {
      if (!questionCount) throw new Error("Decision question too large");
      batches.push({ state, questions });
      questions = {};
      questionCount = 0;
      batchBytes = baseBytes;
      batchNodes = baseNodes;
      const singleEntryBytes = keyBytes + 1 + questionBytes;
      if (
        baseBytes + singleEntryBytes >= MAX_BATCH_BYTES ||
        baseNodes + questionNodes >= MAX_BATCH_NODES
      )
        throw new Error("Decision question too large");
    }
    questions[key] = question;
    batchBytes += (questionCount > 0 ? 1 : 0) + keyBytes + 1 + questionBytes;
    batchNodes += questionNodes;
    questionCount++;
  }
  if (questionCount) batches.push({ state, questions });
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
      const outcome = await raceAbort(signal, () =>
        runtime.evaluate(batch, {
          agentId,
          purpose: "context_engine.selective_compaction",
          rubricVersion: "1",
          timeoutMs: cfg.decisionTimeoutMs,
          signal,
        }),
      );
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
    }
  }
  try {
    await Promise.all([worker(), worker()]);
  } finally {
    group.abort();
  }
  return pruned;
}
