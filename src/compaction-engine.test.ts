import { beforeEach, it, expect, vi } from "vitest";
import { delegateCompactionToRuntime } from "openclaw/plugin-sdk/core";
import {
  loadTranscriptEvents,
  getSessionEntryAsync,
} from "openclaw/plugin-sdk/session-store-runtime";
import { FALLBACK_COMPACTION_INSTRUCTIONS, SelectiveCompactor } from "./compaction-engine.js";
import { formatCompactionRecallHint } from "./compaction-projection.js";
import { CompactionStore, MAX_STATE_BYTES, type CompactionStateV1 } from "./compaction-state.js";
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
  // First forced pass exposes a previously-protected bulky toolResult -> deterministic fallback saves it.
  const degraded = await engine.compact({ ...params, runtimeContext: { forceReason: "overflow" } });
  expect(degraded.reason).toBe("jev-deterministic-fallback");
  expect(fallback).not.toHaveBeenCalled();
  // Once no unpruned bulky toolResults remain, forced compaction delegates to runtime with fidelity instructions.
  fallback.mockResolvedValue({ ok: true, compacted: false });
  for (const forceReason of ["overflow", "manual"]) {
    fallback.mockClear();
    await engine.compact({ ...params, runtimeContext: { forceReason } });
    expect(fallback).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: params.sessionId,
        customInstructions: FALLBACK_COMPACTION_INSTRUCTIONS,
      }),
    );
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
  expect(forced.reason).toBe("jev-deterministic-fallback");
  // Second forced pass has no remaining unpruned bulky toolResults -> delegates to runtime.
  const delegated = await engine.compact({ ...params, ...override });
  expect(delegated.reason).not.toBe("jev-already-bounded");
  expect(fallback).toHaveBeenCalledTimes(1);
});
it.each([
  ["unavailable", "decision_error"],
  ["missing-runtime", "decision_missing"],
  ["timeout", "decision_error"],
  ["no-convergence", "no_convergence"],
  ["invalid-score", "decision_error"],
] as const)(
  "degrades deterministically on %s, projecting only the oldest bulky tool results needed",
  async (reason, expectedCause) => {
    const { engine, db, evaluate, runtime } = setup();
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
      case "no-convergence":
        evaluate.mockImplementation(async (b) => answers(b, 0.5));
        break;
      case "invalid-score":
        evaluate.mockImplementation(async (b) => answers(b, NaN));
        break;
    }
    // Mix an assistant toolCall + user text + 12 bulky toolResults + protected recent turns.
    const mixed = [
      {
        id: "c-entry",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "conversation preserved" },
            { type: "toolCall", id: "call0", name: "read", arguments: { data: "x".repeat(3000) } },
          ],
        },
      },
      ...rows(),
    ];
    vi.mocked(loadTranscriptEvents).mockResolvedValue(mixed);
    const compact =
      reason === "timeout"
        ? new SelectiveCompactor({ ...cfg, decisionTimeoutMs: 10 }, runtime, setup().store)
        : engine;
    const storeDb = reason === "timeout" ? undefined : db;
    const result = await compact.compact(params);
    expect(result).toMatchObject({
      ok: true,
      compacted: true,
      reason: "jev-deterministic-fallback",
      result: {
        details: {
          mode: "jev-deterministic-fallback",
          fallbackCause: expectedCause,
          prunedToolCalls: 0,
        },
      },
    });
    expect(fallback).not.toHaveBeenCalled();
    const prunedCount = (result.result?.details as { prunedToolResults: number }).prunedToolResults;
    expect(prunedCount).toBeGreaterThan(0);
    // Stops once target/reclaim goal is met rather than wiping every older tool result.
    expect(prunedCount).toBeLessThan(12);
    if (storeDb) {
      const saved = storeDb.get("sid")!;
      // Oldest tool results are pruned first; toolCall args and newer tool results stay verbatim.
      expect(saved.prunedToolCalls).toEqual({});
      expect(saved.prunedToolResults.call0).toBeDefined();
      expect(saved.prunedToolResults.call11).toBeUndefined();
    }
    if (reason === "missing-runtime") expect(evaluate).not.toHaveBeenCalled();
    else expect(evaluate).toHaveBeenCalled();
  },
);
it.each([
  "transcript_bytes",
  "missing-target",
  "protected",
  "too-large",
  "target",
  "insufficient-degradation",
])("delegates with fidelity instructions on %s", async (reason) => {
  const { engine, db, store, evaluate, runtime } = setup();
  const p: Parameters<typeof engine.compact>[0] = {
    ...params,
    runtimeContext: {},
    customInstructions: "Caller note.",
  };
  switch (reason) {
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
    case "target":
      p.tokenBudget = 50;
      break;
    case "insufficient-degradation":
      // Decision unavailable and only tool-call args (no toolResults) are bulky -> deterministic
      // degradation cannot prune tool calls, so it falls back to runtime compaction.
      runtime.decisions = undefined;
      vi.mocked(loadTranscriptEvents).mockResolvedValue([
        {
          id: "e0",
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call0",
                name: "write",
                arguments: { data: "x".repeat(9000) },
              },
            ],
          },
        },
        { id: "e1", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
        { id: "e2", type: "message", message: { role: "assistant", content: "ok" } },
      ]);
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
  const result = await engine.compact(p);
  expect(result.compacted).toBe(true);
  expect(fallback).toHaveBeenCalledWith({
    ...p,
    customInstructions: `Caller note.\n${FALLBACK_COMPACTION_INSTRUCTIONS}`,
  });
  if (
    [
      "transcript_bytes",
      "protected",
      "target",
      "missing-target",
      "insufficient-degradation",
    ].includes(reason)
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
it("does not truncate deterministic degradation by the Decision API candidate cap", async () => {
  // Decision cap is 2 (1 batch x 2 questions), while 6 older bulky toolResults (~750 tokens each)
  // are needed to reclaim >= 3000 tokens. Deterministic fallback must evaluate all 6 without
  // falling back to lossy runtime compaction.
  const { engine, db, evaluate } = setup({
    ...cfg,
    maxBatches: 1,
    maxQuestionsPerBatch: 2,
    minReclaimedTokens: 3000,
    fallbackToRuntime: false,
  });
  const manyResults = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: "old" + i,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "old-call-" + i,
        timestamp: i,
        toolName: "read",
        content: [{ type: "text", text: "b".repeat(3000) }],
      },
    })),
    { id: "tail-u", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "tail-a", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(manyResults);
  const res = await engine.compact({ ...params, tokenBudget: 2400 });
  expect(res).toMatchObject({
    ok: true,
    compacted: true,
    reason: "jev-deterministic-fallback",
    result: {
      details: {
        mode: "jev-deterministic-fallback",
        fallbackCause: "no_convergence",
        scoredUnits: 6,
      },
    },
  });
  expect(evaluate).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  const prunedCount = (res.result?.details as { prunedToolResults: number }).prunedToolResults;
  expect(prunedCount).toBeGreaterThan(2);
  expect(Object.keys(db.get("sid")!.prunedToolResults).length).toBe(prunedCount);
  expect(db.get("sid")!.prunedToolResults["old-call-0"]).toBeDefined();
});

it("keeps fitting shrinking subsets when small candidates would grow under projection (1x8 Decision)", async () => {
  const longKey = "agent:main:discord:channel:" + "k".repeat(120);
  const smallGrowing = Array.from({ length: 20 }, (_, i) => ({
    id: "g" + i,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "grow-" + i,
      timestamp: i,
      toolName: "read",
      content: [{ type: "text", text: "g".repeat(200) }],
    },
  }));
  const largeShrinking = Array.from({ length: 2 }, (_, i) => ({
    id: "s" + i,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "shrink-" + i,
      timestamp: 100 + i,
      toolName: "read",
      content: [{ type: "text", text: "L".repeat(2400) }],
    },
  }));
  const transcript = [
    ...smallGrowing,
    ...largeShrinking,
    { id: "tail-u", type: "message", message: { role: "user", content: "recent ".repeat(150) } },
    { id: "tail-a", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);
  // Raw tokens ~ 20*50 + 2*600 + 263 = 2463.
  // Pruning only the 2 large results saves ~1070 tokens -> ~1393 tokens.
  // Pruning all 22 (including 20 growing stubs that each add ~70 chars) yields ~1743 tokens.
  // With targetTokens = floor(2050 * 0.75) = 1537, pruning ALL 22 misses 1537, while pruning
  // the 2 large shrinking results fits!
  const mixCfg = {
    ...cfg,
    maxBatches: 1,
    maxQuestionsPerBatch: 8,
    minCandidateChars: 200,
    minReclaimedTokens: 400,
  };
  const { engine, evaluate } = setup(mixCfg);
  evaluate.mockImplementation(async (batch) => ({
    status: "ok",
    result: {
      model: "fixture",
      answers: Object.fromEntries(
        Object.entries(batch.questions).map(([k, q]) => [
          k,
          {
            type: "boolean",
            probabilityTrue:
              (q.instructions as { originalChars: number }).originalChars >= 2000 ? 0.1 : 0.9,
          },
        ]),
      ),
    },
  }));
  const selectiveRes = await engine.compact({
    ...params,
    sessionKey: longKey,
    tokenBudget: 2050,
  });
  expect(selectiveRes.reason).toBe("jev-selective");
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();

  // With Decision unavailable, deterministic fallback skips all 20 growing small results and
  // projects only the 2 shrinking large results to converge.
  const noDecision = setup(mixCfg);
  noDecision.runtime.decisions = undefined;
  const degradedRes = await noDecision.engine.compact({
    ...params,
    sessionKey: longKey,
    tokenBudget: 2050,
  });
  expect(degradedRes.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(noDecision.db.get("sid")!.prunedToolResults).sort()).toEqual([
    "shrink-0",
    "shrink-1",
  ]);
  expect(fallback).not.toHaveBeenCalled();
});

it("reserves conservative recall-hint tokens for native compaction summaries in jev-already-bounded and target convergence", async () => {
  const nativeSummary = "S".repeat(400); // 100 native tokens
  const hint = formatCompactionRecallHint(params.sessionKey);
  const augmentedTokens = Math.ceil(`${nativeSummary}\n\n${hint}`.length / 4);
  const nativeTokens = Math.ceil(nativeSummary.length / 4);
  expect(augmentedTokens).toBeGreaterThan(nativeTokens);

  const summaryEvents = [
    { id: "c0", type: "compaction", summary: nativeSummary, firstKeptEntryId: "e0" },
    ...rows(),
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(summaryEvents);

  // First compact selectively to get a bounded baseline with saved anchors.
  const { engine, db, evaluate } = setup();
  const initial = await engine.compact({ ...params, tokenBudget: 20_000 });
  expect(initial.reason).toBe("jev-selective");
  const afterWithHint = initial.result!.tokensAfter!;
  const afterWithoutHint = afterWithHint - (augmentedTokens - nativeTokens);

  // Choose targetTokens strictly between afterWithoutHint and afterWithHint:
  // without recall-hint accounting it would falsely report jev-already-bounded.
  const boundaryTarget = Math.floor((afterWithoutHint + afterWithHint) / 2);
  const boundaryBudget = Math.ceil((boundaryTarget + 0.5) / cfg.targetUtilizationRatio);
  expect(Math.floor(boundaryBudget * cfg.targetUtilizationRatio)).toBeLessThan(afterWithHint);
  expect(Math.floor(boundaryBudget * cfg.targetUtilizationRatio)).toBeGreaterThan(afterWithoutHint);

  evaluate.mockClear();
  const boundedCheck = await engine.compact({ ...params, tokenBudget: boundaryBudget });
  expect(boundedCheck.reason).not.toBe("jev-already-bounded");

  // Also test target convergence when no further shrinking can fit under augmentedTokens:
  // remove all bulky tool results except one whose pruned total fits without hint but exceeds with hint.
  const tightEvents = [
    { id: "c0", type: "compaction", summary: nativeSummary, firstKeptEntryId: "e0" },
    {
      id: "e0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "only",
        timestamp: 1,
        toolName: "read",
        content: [{ type: "text", text: "a".repeat(2400) }],
      },
    },
    { id: "e1", type: "message", message: { role: "user", content: "recent ".repeat(200) } },
    { id: "e2", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(tightEvents);
  const tight = setup({ ...cfg, minReclaimedTokens: 100 });
  // Pruned e0 stub (~155 chars) + tail (~1402 chars) => ~390 message tokens.
  // Without hint: 100 + 390 = 490. With hint: ~152 + 390 = 542.
  // Pick target = 515 (budget = 687) -> fits without hint, exceeds with hint -> must delegate!
  fallback.mockClear();
  const delegated = await tight.engine.compact({ ...params, tokenBudget: 687 });
  expect(delegated.compacted).toBe(true);
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(tight.db.size).toBe(0);
  void db;
});

it("bounds uncapped deterministic fallback to 56 KiB durable state and honors cancellation", async () => {
  // 1) Large candidate list (>350 bulky results): deterministic fallback converges in O(N) within 56 KiB.
  const large = setup({ ...cfg, maxBatches: 1, maxQuestionsPerBatch: 4, minReclaimedTokens: 4000 });
  large.runtime.decisions = undefined;
  const many = [
    ...Array.from({ length: 350 }, (_, i) => ({
      id: "m" + i,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "bulk-" + i,
        timestamp: i,
        toolName: "read",
        content: [{ type: "text", text: "z".repeat(2000) }],
      },
    })),
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(many);
  const largeRes = await large.engine.compact({ ...params, tokenBudget: 200_000 });
  expect(largeRes.reason).toBe("jev-deterministic-fallback");
  expect(Buffer.byteLength(JSON.stringify(large.db.get("sid")))).toBeLessThanOrEqual(
    MAX_STATE_BYTES,
  );
  expect(fallback).not.toHaveBeenCalled();

  // 2) Durable 56 KiB cap prevents fitting enough anchors to converge -> delegates to runtime without saving.
  const capped = setup({ ...cfg, minReclaimedTokens: 1000 });
  capped.runtime.decisions = undefined;
  const giantId = "x".repeat(5600);
  const oversize = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `e${i}-${giantId}`,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "ov-" + i,
        timestamp: i,
        toolName: "read",
        content: [{ type: "text", text: "q".repeat(24_000) }],
      },
    })),
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(oversize);
  fallback.mockClear();
  // 12 * 24,000 chars (~72,000 tokens); each 5600-char-ID anchor shrinks by ~4,550 tokens.
  // Meeting targetTokens=18,750 (tokenBudget=25,000) needs >=11 anchors, which exceeds 56 KiB (>61 KiB).
  const cappedRes = await capped.engine.compact({ ...params, tokenBudget: 25_000 });
  expect(cappedRes.compacted).toBe(true);
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(capped.db.size).toBe(0);

  // 3) Cancellation during deterministic fallback aborts cleanly without fallback delegation.
  vi.mocked(loadTranscriptEvents).mockResolvedValue(rows());
  const ac = new AbortController();
  const cancelling = setup(cfg);
  cancelling.evaluate.mockImplementationOnce(async () => {
    ac.abort();
    throw new Error("aborted");
  });
  fallback.mockClear();
  await expect(cancelling.engine.compact({ ...params, abortSignal: ac.signal })).rejects.toThrow();
  expect(fallback).not.toHaveBeenCalled();
  expect(cancelling.db.size).toBe(0);
});

it("allows result-only deterministic fallback when paired call growth outweighs result savings", async () => {
  // Long sessionKey makes each stub ~560 chars:
  // - 210-char toolCall args GROW by ~350 chars
  // - 850-char toolResult SHRINKS by ~290 chars
  // Net paired delta is negative savings (grows by ~60 chars), so paired Decision cannot fit,
  // while result-only deterministic fallback keeps toolCall args verbatim and reclaims from results.
  const longKey = "agent:main:discord:channel:" + "k".repeat(380);
  const pairs = Array.from({ length: 10 }, (_, i) => [
    {
      id: "c" + i,
      type: "message",
      message: {
        role: "assistant",
        timestamp: i,
        content: [
          {
            type: "toolCall",
            id: "pair-" + i,
            name: "read",
            arguments: { d: "a".repeat(200) },
          },
        ],
      },
    },
    {
      id: "r" + i,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "pair-" + i,
        timestamp: i,
        toolName: "read",
        content: [{ type: "text", text: "R".repeat(680) }],
      },
    },
  ]).flat();
  vi.mocked(loadTranscriptEvents).mockResolvedValue([
    ...pairs,
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(150) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ]);
  const { engine, db, evaluate } = setup({
    ...cfg,
    maxBatches: 1,
    maxQuestionsPerBatch: 8,
    minCandidateChars: 200,
    minReclaimedTokens: 200,
  });
  fallback.mockClear();
  const res = await engine.compact({
    ...params,
    sessionKey: longKey,
    tokenBudget: 4000,
  });
  expect(res).toMatchObject({
    ok: true,
    compacted: true,
    reason: "jev-deterministic-fallback",
    result: {
      details: {
        mode: "jev-deterministic-fallback",
        fallbackCause: "no_convergence",
        prunedToolCalls: 0,
      },
    },
  });
  expect(evaluate).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  expect(db.get("sid")!.prunedToolCalls).toEqual({});
  expect(Object.keys(db.get("sid")!.prunedToolResults).length).toBeGreaterThan(0);
});

it("reserves max(raw, augmented) summary tokens when trailing whitespace exceeds recall hint length", async () => {
  // Raw summary has 1200 trailing spaces -> rawTokens = ceil(1400/4) = 350.
  // Trimmed + recall hint is only ~408 chars -> augmentedTokens ~ 102 < 350.
  // When sessions_history is unavailable, assemble() keeps the untouched 350-token raw summary.
  const paddedSummary = "S".repeat(200) + " ".repeat(1200);
  const rawSummaryTokens = Math.ceil(paddedSummary.length / 4);
  const hint = formatCompactionRecallHint(params.sessionKey);
  const augmentedTokens = Math.ceil(`${paddedSummary.trimEnd()}\n\n${hint}`.length / 4);
  expect(rawSummaryTokens).toBeGreaterThan(augmentedTokens);

  const summaryEvents = [
    { id: "c0", type: "compaction", summary: paddedSummary, firstKeptEntryId: "e0" },
    {
      id: "e0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "only",
        timestamp: 1,
        toolName: "read",
        content: [{ type: "text", text: "a".repeat(2400) }],
      },
    },
    { id: "e1", type: "message", message: { role: "user", content: "recent ".repeat(200) } },
    { id: "e2", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(summaryEvents);

  // Pruned message tokens ~ 390.
  // With augmented summary: 102 + 390 = 492. With raw summary: 350 + 390 = 740.
  // Pick targetTokens = 600 (tokenBudget = 800): strictly between 492 and 740!
  const { engine, db } = setup({ ...cfg, minReclaimedTokens: 100 });
  fallback.mockClear();
  const res = await engine.compact({ ...params, tokenBudget: 800 });
  expect(res.compacted).toBe(true);
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(db.size).toBe(0);

  // Also verify jev-already-bounded does not falsely approve when raw summary puts it over target.
  const bounded = setup({ ...cfg, minReclaimedTokens: 100 });
  await bounded.store.save({
    version: 1,
    sessionId: "sid",
    revision: 1,
    updatedAtMs: 1,
    boundaryEntryId: "e1",
    prunedToolCalls: {},
    prunedToolResults: {
      only: { entryId: "e0", toolName: "read", originalChars: 2400, prunedAtMs: 1 },
    },
  });
  fallback.mockClear();
  const boundedRes = await bounded.engine.compact({ ...params, tokenBudget: 800 });
  expect(boundedRes.reason).not.toBe("jev-already-bounded");
  expect(fallback).toHaveBeenCalledTimes(1);
});

it("observes a host timer abort mid-fallback without saving anchors or invoking runtime fallback", async () => {
  const { engine, db, runtime } = setup({
    ...cfg,
    maxBatches: 1,
    maxQuestionsPerBatch: 4,
    minReclaimedTokens: 4000,
  });
  runtime.decisions = undefined;
  const many = [
    ...Array.from({ length: 400 }, (_, i) => ({
      id: "t" + i,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "timer-" + i,
        timestamp: i,
        toolName: "read",
        content: [{ type: "text", text: "z".repeat(2000) }],
      },
    })),
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(many);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("host-fallback-timeout")), 0);
  fallback.mockClear();
  try {
    await expect(
      engine.compact({ ...params, tokenBudget: 200_000, abortSignal: ac.signal }),
    ).rejects.toThrow("host-fallback-timeout");
  } finally {
    clearTimeout(timer);
  }
  expect(db.size).toBe(0);
  expect(fallback).not.toHaveBeenCalled();
});
