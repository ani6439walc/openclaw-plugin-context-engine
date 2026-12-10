import { beforeEach, it, expect, vi } from "vitest";
import { delegateCompactionToRuntime } from "openclaw/plugin-sdk/core";
import {
  loadTranscriptEvents,
  getSessionEntryAsync,
} from "openclaw/plugin-sdk/session-store-runtime";
import { SelectiveCompactor } from "./compaction-engine.js";
import { CompactionStore, type CompactionStateV1 } from "./compaction-state.js";
import { scoreCandidates } from "./compaction-decisions.js";
import type { Candidate } from "./compaction-candidates.js";
import { parseConfig } from "./config.js";
import type { DecisionBatch, DecisionRuntimeV1 } from "openclaw/plugin-sdk/decisions";
vi.mock("openclaw/plugin-sdk/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  delegateCompactionToRuntime: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/session-store-runtime", () => ({
  loadTranscriptEvents: vi.fn(),
  getSessionEntryAsync: vi.fn(),
}));
const params = {
  sessionId: "sid",
  sessionKey: "agent:main:s",
  sessionTarget: { agentId: "main", storePath: "fixture-store" },
  tokenBudget: 16000,
};
const cfg = {
  ...parseConfig().compaction,
  enabled: true,
  minReclaimedTokens: 500,
  minProtectedMessages: 2,
  maxProtectedShare: 0.1,
};
const fallback = vi.mocked(delegateCompactionToRuntime);
function rows(idSize = 0) {
  const rows = [];
  for (let i = 0; i < 12; i++)
    rows.push({
      role: "toolResult",
      toolCallId: "call" + i,
      timestamp: i,
      toolName: "read",
      content: [{ type: "text", text: "a".repeat(3000) }],
    });
  rows.push({ role: "user", content: "recent ".repeat(400) }, { role: "assistant", content: "ok" });
  return rows.map((message, i) => ({ id: "e" + i + "x".repeat(idSize), type: "message", message }));
}
const answers = (batch: DecisionBatch, score: number) => ({
  status: "ok",
  result: {
    model: "fixture",
    answers: Object.fromEntries(
      Object.keys(batch.questions).map((k) => [k, { type: "boolean", probabilityTrue: score }]),
    ),
  },
});
function setup(config = cfg) {
  const db = new Map<string, CompactionStateV1>();
  const evaluate = vi.fn(async (b: DecisionBatch) => answers(b, 0));
  const runtime = {
    decisions: { evaluate },
    state: {
      openKeyedStoreV2: () => ({
        lookup: async (k: string) => db.get(k),
        register: async (k: string, v: CompactionStateV1) => db.set(k, v),
        delete: async (k: string) => db.delete(k),
      }),
    },
  } as any;
  const store = new CompactionStore(runtime);
  return { engine: new SelectiveCompactor(config, runtime, store), store, db, runtime, evaluate };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(loadTranscriptEvents).mockResolvedValue(rows());
  vi.mocked(getSessionEntryAsync).mockResolvedValue({
    activitySummary: { sessionId: "sid", text: "work" },
  } as any);
  fallback.mockResolvedValue({
    ok: true,
    compacted: true,
    result: { tokensBefore: 4, sessionTarget: { sessionId: "next" } },
  });
});
it("selectively commits and refreshes stale counts and drifted anchors without another Decision", async () => {
  const { engine, db, evaluate } = setup();
  const first = await engine.compact(params);
  expect(first).toMatchObject({
    ok: true,
    compacted: true,
    reason: "jev-selective",
    result: { details: { usedActivitySummary: true, revision: 1 } },
  });
  expect(JSON.stringify(db.get("sid"))).not.toContain("aaaa");
  vi.mocked(loadTranscriptEvents).mockResolvedValue(rows(3));
  const bounded = await engine.compact(params);
  expect(bounded.reason).toBe("jev-already-bounded");
  expect(bounded.result?.tokensAfter).toBe(bounded.result?.tokensBefore);
  expect(db.get("sid")!.prunedToolResults.call0.entryId).toBe("e0xxx");
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();
  evaluate.mockImplementation(async (batch) => answers(batch, 1));
  for (const forceReason of ["overflow", "manual"]) {
    await engine.compact({ ...params, runtimeContext: { forceReason } });
    expect(fallback).toHaveBeenCalled();
  }
});
it.each([
  { label: 'top-level reason="manual"', override: { reason: "manual" as const } },
  { label: 'top-level reason="overflow"', override: { reason: "overflow" as const } },
  { label: "top-level force=true without reason", override: { force: true } },
])("bypasses jev-already-bounded for $label", async ({ override }) => {
  const { engine, evaluate } = setup();
  const first = await engine.compact(params);
  expect(first.reason).toBe("jev-selective");
  expect((await engine.compact(params)).reason).toBe("jev-already-bounded");
  evaluate.mockClear();
  evaluate.mockImplementation(async (batch) => answers(batch, 1));
  fallback.mockClear();
  const forced = await engine.compact({ ...params, ...override });
  expect(forced.reason).not.toBe("jev-already-bounded");
  expect(fallback).toHaveBeenCalledTimes(1);
});
it.each([
  "unavailable",
  "missing-runtime",
  "timeout",
  "transcript_bytes",
  "missing-target",
  "protected",
  "too-large",
  "no-convergence",
  "invalid-score",
  "target",
])("delegates on %s", async (reason) => {
  const { engine, db, store, evaluate, runtime } = setup();
  const p = { ...params, runtimeContext: {} };
  switch (reason) {
    case "unavailable":
      evaluate.mockResolvedValue({ status: "unavailable" } as any);
      break;
    case "missing-runtime":
      runtime.decisions = undefined;
      break;
    case "timeout":
      evaluate.mockImplementation(() => new Promise(() => {}));
      break;
    case "transcript_bytes":
      p.runtimeContext = { preflightCompactionTrigger: "transcript_bytes" };
      break;
    case "missing-target":
      Object.assign(p, { sessionTarget: undefined });
      break;
    case "protected":
      vi.mocked(loadTranscriptEvents).mockResolvedValue(rows().slice(-2));
      break;
    case "too-large":
      vi.mocked(loadTranscriptEvents).mockResolvedValue(rows(5400));
      p.sessionKey = "";
      break;
    case "no-convergence":
      evaluate.mockImplementation(async (b) => answers(b, 0.5));
      break;
    case "invalid-score":
      evaluate.mockImplementation(async (b) => answers(b, NaN));
      break;
    case "target":
      p.tokenBudget = 50;
      break;
  }
  // Distinguish the durable limit from the optimistic target check (large IDs in stubs).
  if (reason === "too-large") {
    const huge = rows(5400);
    for (const e of huge)
      if (e.message.role === "toolResult")
        e.message.content = [{ type: "text", text: "a".repeat(24_000) }];
    vi.mocked(loadTranscriptEvents).mockResolvedValue(huge);
    p.tokenBudget = 200_000;
  }
  const seed: CompactionStateV1 = {
    sessionId: "next",
    version: 1,
    revision: 1,
    boundaryEntryId: "b",
    prunedToolCalls: {},
    prunedToolResults: {},
    updatedAtMs: 1,
  };
  await store.save(seed);
  await store.save({ ...seed, sessionId: "sid" });
  const compact =
    reason === "timeout"
      ? new SelectiveCompactor({ ...cfg, decisionTimeoutMs: 10 }, runtime, store)
      : engine;
  const result = await compact.compact(p);
  expect(result.compacted).toBe(true);
  expect(fallback).toHaveBeenCalledWith(p);
  if (
    ["transcript_bytes", "protected", "target", "missing-target", "missing-runtime"].includes(
      reason,
    )
  )
    expect(evaluate).not.toHaveBeenCalled();
  else expect(evaluate).toHaveBeenCalled();
  expect(db.size).toBe(0);
  expect(await store.get("next")).toBeUndefined();
});
it("keeps anchors if delegation fails and honors the fallback opt-out", async () => {
  const { engine, db } = setup();
  await engine.compact(params);
  fallback.mockResolvedValue({ ok: false, compacted: false });
  const p = { ...params, runtimeContext: { preflightCompactionTrigger: "transcript_bytes" } };
  expect((await engine.compact(p)).ok).toBe(false);
  expect(db.has("sid")).toBe(true);
  const disabled = setup({ ...cfg, fallbackToRuntime: false });
  await disabled.engine.compact(p);
  expect(fallback).toHaveBeenCalledTimes(1);
});
it("honors cancellation during transcript loading and pending decisions", async () => {
  for (const phase of ["load", "decision"]) {
    const ac = new AbortController();
    const { engine, evaluate, db } = setup();
    if (phase === "load")
      vi.mocked(loadTranscriptEvents).mockImplementationOnce(async () => {
        ac.abort();
        return [];
      });
    else
      evaluate.mockImplementation(async () => {
        ac.abort();
        return new Promise(() => {});
      });
    await expect(engine.compact({ ...params, abortSignal: ac.signal })).rejects.toThrow();
    expect(db.size).toBe(0);
  }
  expect(fallback).not.toHaveBeenCalled();
});
it("limits v1 batches, concurrent calls, payload bytes and uses strict threshold comparison", async () => {
  const unit: Candidate = {
    id: "a",
    kind: "toolResult",
    preview: "x",
    chars: 1000,
    result: { entryId: "e", toolName: "read", originalChars: 1000, prunedAtMs: 1 },
  };
  let active = 0,
    peak = 0;
  const sizes: number[] = [];
  const evaluate = vi.fn(async (batch: DecisionBatch, options: any) => {
    active++;
    peak = Math.max(peak, active);
    sizes.push(Object.keys(batch.questions).length);
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(512 * 1024);
    expect(options).toMatchObject({
      agentId: "main",
      purpose: "context_engine.selective_compaction",
      rubricVersion: "1",
    });
    await new Promise((r) => setTimeout(r, 1));
    active--;
    return answers(batch, 0.49);
  });
  const units = Array.from({ length: 23 }, (_, i) => ({ ...unit, id: String(i) }));
  expect(
    await scoreCandidates(
      { evaluate } as unknown as DecisionRuntimeV1,
      units,
      "a",
      "b",
      { ...cfg, maxQuestionsPerBatch: 8 },
      "main",
    ),
  ).toHaveLength(23);
  expect(sizes).toEqual([8, 8, 7]);
  expect(peak).toBe(2);
  await expect(
    scoreCandidates(
      { evaluate } as any,
      [{ ...unit, preview: "a".repeat(512 * 1024) }],
      "",
      "",
      cfg,
    ),
  ).rejects.toThrow();
});
