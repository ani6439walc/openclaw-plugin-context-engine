import { beforeEach, it, expect, vi } from "vitest";
import { delegateCompactionToRuntime } from "openclaw/plugin-sdk/core";
import {
  loadTranscriptEvents,
  getSessionEntryAsync,
} from "openclaw/plugin-sdk/session-store-runtime";
import { FALLBACK_COMPACTION_INSTRUCTIONS, SelectiveCompactor } from "./compaction-engine.js";
import { formatCompactionRecallHint } from "./compaction-projection.js";
import { CompactionStore, MAX_STATE_BYTES, type CompactionStateV1 } from "./compaction-state.js";
import { DECISION_INSTRUCTION, scoreCandidates } from "./compaction-decisions.js";
import { canonicalizeSkillRefPath, type Candidate } from "./compaction-candidates.js";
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

it("includes BT-L1 skill/reference scoring guidance and per-item path metadata in Decision batches", async () => {
  // Pure-ASCII, concise BT-L1 rule, zero hardcoded persona names, no blind allowlist.
  expect(DECISION_INSTRUCTION).toMatch(/^[\x20-\x7e]+$/);
  expect(DECISION_INSTRUCTION).toContain("skills/*/SKILL.md");
  expect(DECISION_INSTRUCTION).toContain("skills/*/references/*");
  expect(DECISION_INSTRUCTION).toContain("context/tone/task");
  expect(DECISION_INSTRUCTION).toContain("latest 1");
  expect(DECISION_INSTRUCTION).toContain("unrelated domain");
  expect(DECISION_INSTRUCTION.toLowerCase()).not.toMatch(/ani|yumi|muse|grok|persona/);

  const captured: DecisionBatch[] = [];
  const { engine, evaluate } = setup();
  evaluate.mockImplementation(async (batch) => {
    captured.push(batch);
    return answers(batch, 0);
  });
  const transcript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "dup-old",
            name: "read",
            arguments: { path: "skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "dup-new",
            name: "read",
            arguments: { file_path: "./skills//alpha/./SKILL.md" },
          },
          {
            type: "toolCall",
            id: "gen-0",
            name: "exec",
            arguments: { command: "cat log.txt" },
          },
        ],
      },
    },
    {
      id: "r0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "dup-old",
        timestamp: 2,
        toolName: "read",
        content: [{ type: "text", text: "S".repeat(3000) }],
      },
    },
    {
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "dup-new",
        timestamp: 3,
        toolName: "read",
        content: [{ type: "text", text: "S".repeat(3000) }],
      },
    },
    {
      id: "r2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "gen-0",
        timestamp: 4,
        toolName: "exec",
        content: [{ type: "text", text: "L".repeat(3000) }],
      },
    },
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(200) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);
  const res = await engine.compact({ ...params, tokenBudget: 4000 });
  expect(res.reason).toBe("jev-selective");
  expect(captured).toHaveLength(1);
  expect((captured[0].state as { instruction: string }).instruction).toBe(DECISION_INSTRUCTION);
  const qInstructions = Object.values(captured[0].questions).map(
    (q) => q.instructions as Record<string, unknown>,
  );
  expect(qInstructions).toContainEqual(
    expect.objectContaining({
      tool: "read",
      path: "skills/alpha/SKILL.md",
      latestForPath: false,
    }),
  );
  expect(qInstructions).toContainEqual(
    expect.objectContaining({
      tool: "read",
      path: "skills/alpha/SKILL.md",
      latestForPath: true,
    }),
  );
  const execQ = qInstructions.find((q) => q.tool === "exec");
  expect(execQ).toBeDefined();
  expect(execQ).not.toHaveProperty("path");
  expect(execQ).not.toHaveProperty("latestForPath");
});

it("defers latest-1 skill/reference reads after general outputs and older duplicates in deterministic fallback", async () => {
  const makePair = (
    idx: number,
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    bodyChar: string,
  ) => [
    {
      id: `c-${idx}`,
      type: "message",
      message: {
        role: "assistant",
        timestamp: idx * 2,
        content: [{ type: "toolCall", id, name: toolName, arguments: args }],
      },
    },
    {
      id: `r-${idx}`,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        timestamp: idx * 2 + 1,
        toolName,
        content: [{ type: "text", text: bodyChar.repeat(3200) }],
      },
    },
  ];
  // Chronological order (oldest -> newest):
  // 0: skill-a-old (older duplicate of skills/alpha/SKILL.md -> normal tier)
  // 1: skill-ref-latest (latest of skills/beta/references/guide.md -> deferred tier)
  // 2: skill-a-latest (latest of skills/alpha/SKILL.md via normalized relative path -> deferred tier)
  // 3: gen-exec (general exec output -> normal tier)
  // 4: gen-read (general non-skill read -> normal tier)
  const transcript = [
    ...makePair(0, "skill-a-old", "read", { path: "skills/alpha/SKILL.md" }, "A"),
    ...makePair(
      1,
      "skill-ref-latest",
      "read",
      { target_file: "skills/beta/references/guide.md" },
      "B",
    ),
    ...makePair(2, "skill-a-latest", "read", { file_path: "./skills//alpha/SKILL.md" }, "C"),
    ...makePair(3, "gen-exec", "exec", { command: "journalctl -n 200" }, "D"),
    ...makePair(4, "gen-read", "read", { path: "src/index.ts" }, "E"),
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);

  // Each result is ~800 tokens (~760 net tokens saved). 5 results = ~4000 tokens + ~700 tail = ~4700.
  // With minReclaimedTokens = 1800 and tokenBudget = 3600 (target = 2700):
  // Pruning the 3 normal-tier results (skill-a-old, gen-exec, gen-read) saves ~2280 tokens -> ~2420 <= 2700.
  // Both latest-1 skill/ref reads (skill-ref-latest, skill-a-latest) MUST stay verbatim!
  const { engine, db, runtime } = setup({
    ...cfg,
    minReclaimedTokens: 1800,
    minReclaimedRatio: 0.1,
  });
  runtime.decisions = undefined;
  const res = await engine.compact({ ...params, tokenBudget: 3600 });
  expect(res.reason).toBe("jev-deterministic-fallback");
  const prunedIds = Object.keys(db.get("sid")!.prunedToolResults).sort();
  expect(prunedIds).toEqual(["gen-exec", "gen-read", "skill-a-old"]);
  expect(db.get("sid")!.prunedToolResults["skill-a-latest"]).toBeUndefined();
  expect(db.get("sid")!.prunedToolResults["skill-ref-latest"]).toBeUndefined();

  // Now tighten tokenBudget = 2400 (target = 1800) so normal-tier alone (~2420 tokens) is insufficient:
  // deterministic fallback MUST continue into deferred tier oldest-first, compacting skill-ref-latest
  // (order 1) before skill-a-latest (order 2).
  const tighter = setup({
    ...cfg,
    minReclaimedTokens: 1800,
    minReclaimedRatio: 0.1,
  });
  tighter.runtime.decisions = undefined;
  const tighterRes = await tighter.engine.compact({ ...params, tokenBudget: 2400 });
  expect(tighterRes.reason).toBe("jev-deterministic-fallback");
  const tighterPruned = Object.keys(tighter.db.get("sid")!.prunedToolResults).sort();
  expect(tighterPruned).toEqual(["gen-exec", "gen-read", "skill-a-old", "skill-ref-latest"]);
  expect(tighter.db.get("sid")!.prunedToolResults["skill-a-latest"]).toBeUndefined();
});

it("treats older skill read as duplicate when a newer read of the same path is in the protected tail", async () => {
  const transcript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "old-skill",
            name: "read",
            arguments: { path: "skills/gamma/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "gen-later",
            name: "exec",
            arguments: { command: "ls -la" },
          },
        ],
      },
    },
    {
      id: "r0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "old-skill",
        timestamp: 2,
        toolName: "read",
        content: [{ type: "text", text: "G".repeat(3200) }],
      },
    },
    {
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "gen-later",
        timestamp: 3,
        toolName: "exec",
        content: [{ type: "text", text: "X".repeat(3200) }],
      },
    },
    // Protected tail contains a fresh read of the same canonical skill path.
    {
      id: "c-tail",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 4,
        content: [
          {
            type: "toolCall",
            id: "fresh-skill",
            name: "read",
            arguments: { path: "./skills/gamma/SKILL.md" },
          },
        ],
      },
    },
    {
      id: "r-tail",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "fresh-skill",
        timestamp: 5,
        toolName: "read",
        content: [{ type: "text", text: "fresh ".repeat(200) }],
      },
    },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);
  const { engine, db, runtime } = setup({
    ...cfg,
    minReclaimedTokens: 600,
    minReclaimedRatio: 0.1,
    minProtectedMessages: 2,
  });
  runtime.decisions = undefined;
  // Reclaiming 1 result (~760 tokens) meets target -> since old-skill is a duplicate of fresh-skill
  // in the protected tail, it stays in the normal tier and is compacted BEFORE gen-later!
  const res = await engine.compact({ ...params, tokenBudget: 2400 });
  expect(res.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(db.get("sid")!.prunedToolResults)).toEqual(["old-skill"]);
});

it("canonicalizes skill/reference paths safely and avoids false positives on traversal, malformed args, or non-read tools", async () => {
  expect(canonicalizeSkillRefPath("skills/foo/SKILL.md")).toBe("skills/foo/SKILL.md");
  expect(canonicalizeSkillRefPath("./skills//foo/./SKILL.md")).toBe("skills/foo/SKILL.md");
  expect(canonicalizeSkillRefPath("/home/wei/.openclaw/workspace/skills/foo/SKILL.md")).toBe(
    "/home/wei/.openclaw/workspace/skills/foo/SKILL.md",
  );
  expect(canonicalizeSkillRefPath("C:\\work\\skills\\foo\\references\\sub\\doc.md")).toBe(
    "C:/work/skills/foo/references/sub/doc.md",
  );
  expect(canonicalizeSkillRefPath("skills/foo/references/skills/notes.md")).toBe(
    "skills/foo/references/skills/notes.md",
  );
  expect(canonicalizeSkillRefPath("/tmp/skills/outer/skills/inner/SKILL.md")).toBe(
    "/tmp/skills/outer/skills/inner/SKILL.md",
  );
  // Root-aware full-path keys MUST NOT collide across different roots or nested skill references.
  expect(canonicalizeSkillRefPath("/workspace/skills/alpha/SKILL.md")).not.toBe(
    canonicalizeSkillRefPath("/other/skills/alpha/SKILL.md"),
  );
  expect(canonicalizeSkillRefPath("skills/alpha/references/skills/beta/SKILL.md")).not.toBe(
    canonicalizeSkillRefPath("skills/beta/SKILL.md"),
  );
  expect(canonicalizeSkillRefPath("/workspace/skills/alpha/SKILL.md")).not.toBe(
    canonicalizeSkillRefPath("skills/alpha/SKILL.md"),
  );

  // Reject traversal, non-matching paths, directories, URLs, NUL bytes, non-strings.
  for (const bad of [
    "",
    "   ",
    null,
    undefined,
    123,
    "../skills/foo/SKILL.md",
    "skills/foo/../bar/SKILL.md",
    "skills/foo/references/../../etc/passwd",
    "skills/SKILL.md",
    "skills/foo/README.md",
    "skills/foo/sub/SKILL.md",
    "skills/foo/references",
    "skills/foo/references/",
    "skills/foo/references/.",
    "my-skills/foo/SKILL.md",
    "skills/foo/SKILL.md/extra",
    "https://example.com/skills/foo/SKILL.md",
    "skills/foo/SKILL.md\0.txt",
  ]) {
    expect(canonicalizeSkillRefPath(bad)).toBeUndefined();
  }

  // Verify fallback does NOT defer: traversal path, non-read tool ("write"), malformed JSON args,
  // or isError read; DOES defer valid toolResult metadata path when toolCall is absent.
  const transcript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "trav",
            name: "read",
            arguments: { path: "skills/foo/../bar/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "non-read",
            name: "write",
            arguments: { path: "skills/foo/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "bad-json",
            name: "read",
            arguments: "{not-json",
          },
          {
            type: "toolCall",
            id: "err-read",
            name: "read",
            arguments: { path: "skills/err/SKILL.md" },
          },
        ],
      },
    },
    {
      id: "r-meta",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "meta-only-skill",
        timestamp: 2,
        toolName: "read",
        details: { path: "skills/meta/references/guide.md" },
        content: [{ type: "text", text: "M".repeat(3200) }],
      },
    },
    {
      id: "r-trav",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "trav",
        timestamp: 3,
        toolName: "read",
        content: [{ type: "text", text: "T".repeat(3200) }],
      },
    },
    {
      id: "r-non-read",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "non-read",
        timestamp: 4,
        toolName: "write",
        content: [{ type: "text", text: "W".repeat(3200) }],
      },
    },
    {
      id: "r-bad-json",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "bad-json",
        timestamp: 5,
        toolName: "read",
        content: [{ type: "text", text: "J".repeat(3200) }],
      },
    },
    {
      id: "r-err",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "err-read",
        timestamp: 6,
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "E".repeat(3200) }],
      },
    },
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);
  const { engine, db, runtime } = setup({
    ...cfg,
    minReclaimedTokens: 2500,
    minReclaimedRatio: 0.1,
  });
  runtime.decisions = undefined;
  // 4 non-deferred results (trav, non-read, bad-json, err-read) save ~3040 tokens -> enough to converge
  // (~4700 - 3040 = ~1660 <= 1800), while meta-only-skill (even though it is the oldest!) is deferred
  // and stays verbatim!
  const res = await engine.compact({ ...params, tokenBudget: 2400 });
  expect(res.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(db.get("sid")!.prunedToolResults).sort()).toEqual([
    "bad-json",
    "err-read",
    "non-read",
    "trav",
  ]);
  expect(db.get("sid")!.prunedToolResults["meta-only-skill"]).toBeUndefined();
});

it("does not let repeat-read receipts in older window or protected tail supersede a full skill read", async () => {
  const receiptText =
    "Skill instructions were already served whole earlier in the current model context. Reuse that content; the full document will be served again if compaction removes it.";

  // Case 1: repeat-read receipt appears in the OLDER window after the full read.
  const olderReceiptTranscript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "full-skill",
            name: "read",
            arguments: { path: "/workspace/skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "older-receipt",
            name: "read",
            arguments: { path: "/workspace/skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "gen-log",
            name: "exec",
            arguments: { command: "cat build.log" },
          },
        ],
      },
    },
    {
      id: "r0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "full-skill",
        timestamp: 2,
        toolName: "read",
        content: [{ type: "text", text: "S".repeat(3200) }],
      },
    },
    {
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "older-receipt",
        timestamp: 3,
        toolName: "read",
        details: { kind: "text", content: receiptText },
        content: [{ type: "text", text: receiptText }],
      },
    },
    {
      id: "r2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "gen-log",
        timestamp: 4,
        toolName: "exec",
        content: [{ type: "text", text: "L".repeat(3200) }],
      },
    },
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(olderReceiptTranscript);

  // Even if minCandidateChars is lowered below receipt length, the receipt MUST NOT supersede full-skill.
  const captured: DecisionBatch[] = [];
  const decisionCase = setup({ ...cfg, minCandidateChars: 100, minReclaimedTokens: 600 });
  decisionCase.evaluate.mockImplementation(async (batch) => {
    captured.push(batch);
    return answers(batch, 0);
  });
  await decisionCase.engine.compact({ ...params, tokenBudget: 2600 });
  const qInstructions = Object.values(captured[0].questions).map(
    (q) => q.instructions as Record<string, unknown>,
  );
  expect(qInstructions).toContainEqual(
    expect.objectContaining({
      tool: "read",
      path: "/workspace/skills/alpha/SKILL.md",
      latestForPath: true,
    }),
  );

  // In deterministic fallback (with minCandidateChars lowered to 100), older-receipt itself stays
  // in the normal tier alongside gen-log, while full-skill stays deferred & verbatim.
  const olderFallback = setup({ ...cfg, minCandidateChars: 100, minReclaimedTokens: 600 });
  olderFallback.runtime.decisions = undefined;
  const olderRes = await olderFallback.engine.compact({ ...params, tokenBudget: 2600 });
  expect(olderRes.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(olderFallback.db.get("sid")!.prunedToolResults)).toEqual([
    "older-receipt",
    "gen-log",
  ]);
  expect(olderFallback.db.get("sid")!.prunedToolResults["full-skill"]).toBeUndefined();

  // With default minCandidateChars (600), the 162-char receipt is below threshold and ignored,
  // gen-log is compacted, and full-skill still stays deferred & verbatim.
  const olderDefaultFallback = setup({ ...cfg, minReclaimedTokens: 600 });
  olderDefaultFallback.runtime.decisions = undefined;
  const olderDefaultRes = await olderDefaultFallback.engine.compact({
    ...params,
    tokenBudget: 2600,
  });
  expect(olderDefaultRes.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(olderDefaultFallback.db.get("sid")!.prunedToolResults)).toEqual(["gen-log"]);
  expect(olderDefaultFallback.db.get("sid")!.prunedToolResults["full-skill"]).toBeUndefined();

  // Case 2: repeat-read receipt appears in the PROTECTED TAIL.
  const protectedReceiptTranscript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "full-skill",
            name: "read",
            arguments: { path: "/workspace/skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "gen-log",
            name: "exec",
            arguments: { command: "cat build.log" },
          },
        ],
      },
    },
    {
      id: "r0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "full-skill",
        timestamp: 2,
        toolName: "read",
        content: [{ type: "text", text: "S".repeat(3200) }],
      },
    },
    {
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "gen-log",
        timestamp: 3,
        toolName: "exec",
        content: [{ type: "text", text: "L".repeat(3200) }],
      },
    },
    {
      id: "c-tail",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 4,
        content: [
          {
            type: "toolCall",
            id: "tail-receipt",
            name: "read",
            arguments: { path: "/workspace/skills/alpha/SKILL.md" },
          },
        ],
      },
    },
    {
      id: "r-tail",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tail-receipt",
        timestamp: 5,
        toolName: "read",
        details: { kind: "text", content: receiptText },
        content: [{ type: "text", text: receiptText }],
      },
    },
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(protectedReceiptTranscript);

  const tailFallback = setup({ ...cfg, minCandidateChars: 100, minReclaimedTokens: 600 });
  tailFallback.runtime.decisions = undefined;
  const tailRes = await tailFallback.engine.compact({ ...params, tokenBudget: 2600 });
  expect(tailRes.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(tailFallback.db.get("sid")!.prunedToolResults)).toEqual(["gen-log"]);
  expect(tailFallback.db.get("sid")!.prunedToolResults["full-skill"]).toBeUndefined();
});

it("keeps distinct root-aware full paths from colliding across roots or nested skill references", async () => {
  const transcript = [
    {
      id: "c0",
      type: "message",
      message: {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "toolCall",
            id: "root-a",
            name: "read",
            arguments: { path: "/workspace/skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "root-b",
            name: "read",
            arguments: { path: "/other/skills/alpha/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "nested-ref",
            name: "read",
            arguments: { path: "skills/alpha/references/skills/beta/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "direct-beta",
            name: "read",
            arguments: { path: "skills/beta/SKILL.md" },
          },
          {
            type: "toolCall",
            id: "gen-0",
            name: "exec",
            arguments: { command: "cat log.txt" },
          },
        ],
      },
    },
    {
      id: "r0",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "root-a",
        timestamp: 2,
        toolName: "read",
        content: [{ type: "text", text: "A".repeat(3200) }],
      },
    },
    {
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "root-b",
        timestamp: 3,
        toolName: "read",
        content: [{ type: "text", text: "B".repeat(3200) }],
      },
    },
    {
      id: "r2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "nested-ref",
        timestamp: 4,
        toolName: "read",
        content: [{ type: "text", text: "C".repeat(3200) }],
      },
    },
    {
      id: "r3",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "direct-beta",
        timestamp: 5,
        toolName: "read",
        content: [{ type: "text", text: "D".repeat(3200) }],
      },
    },
    {
      id: "r4",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "gen-0",
        timestamp: 6,
        toolName: "exec",
        content: [{ type: "text", text: "G".repeat(3200) }],
      },
    },
    { id: "tu", type: "message", message: { role: "user", content: "recent ".repeat(400) } },
    { id: "ta", type: "message", message: { role: "assistant", content: "ok" } },
  ];
  vi.mocked(loadTranscriptEvents).mockResolvedValue(transcript);

  // All 4 distinct skill/ref paths MUST report latestForPath: true in Decision batches.
  const captured: DecisionBatch[] = [];
  const decisionCase = setup({ ...cfg, minReclaimedTokens: 600 });
  decisionCase.evaluate.mockImplementation(async (batch) => {
    captured.push(batch);
    return answers(batch, 0);
  });
  await decisionCase.engine.compact({ ...params, tokenBudget: 5600 });
  const qInstructions = Object.values(captured[0].questions).map(
    (q) => q.instructions as Record<string, unknown>,
  );
  for (const expectedPath of [
    "/workspace/skills/alpha/SKILL.md",
    "/other/skills/alpha/SKILL.md",
    "skills/alpha/references/skills/beta/SKILL.md",
    "skills/beta/SKILL.md",
  ]) {
    expect(qInstructions).toContainEqual(
      expect.objectContaining({
        tool: "read",
        path: expectedPath,
        latestForPath: true,
      }),
    );
  }

  // In deterministic fallback, gen-0 is compacted first while ALL 4 distinct skill/ref reads stay deferred.
  const fb = setup({ ...cfg, minReclaimedTokens: 600 });
  fb.runtime.decisions = undefined;
  const fbRes = await fb.engine.compact({ ...params, tokenBudget: 5600 });
  expect(fbRes.reason).toBe("jev-deterministic-fallback");
  expect(Object.keys(fb.db.get("sid")!.prunedToolResults)).toEqual(["gen-0"]);
});
