import { describe, it, expect, vi } from "vitest";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  CompactionStore,
  MAX_STATE_BYTES,
  stateKey,
  type CompactionStateV1,
} from "./compaction-state.js";
import {
  COMPACTION_RECALL_HINT_MARKER,
  appendCompactionSummaryRecallHint,
  formatCompactionRecallHint,
  projectCompactedMessages,
} from "./compaction-projection.js";
import { candidates, protectedSplit, recentContext } from "./compaction-candidates.js";
import { reconstructWindow, refreshAnchors } from "./compaction-transcript.js";
import { parseConfig } from "./config.js";
const cfg = parseConfig().compaction;
const sessionId = "s",
  sessionKey = 'agent:x:"q';
const rec = { entryId: 'entry"1', toolName: "read", originalChars: 2000, prunedAtMs: 1 };
const empty: CompactionStateV1 = {
  version: 1,
  sessionId,
  revision: 1,
  updatedAtMs: 1,
  boundaryEntryId: "end",
  prunedToolResults: {},
  prunedToolCalls: {},
};
const state = { ...empty, prunedToolResults: { call: rec }, prunedToolCalls: { call: rec } };
const body = "head" + "M".repeat(1992) + "tail";
const result = {
  role: "toolResult",
  toolName: "read",
  toolCallId: "call",
  content: [{ type: "text", text: body }],
  timestamp: 1,
  isError: true,
};
const b = {
  type: "toolCall",
  id: "call",
  name: "read",
  arguments: { data: body },
  partialJson: body,
  argumentsSignature: "old",
};
const assistant = { role: "assistant", content: [{ type: "thinking", thinking: "sibling" }, b] };
const user = { role: "user", content: "go" };
const asMessages = (v: unknown[]) => v as AgentMessage[];
const entries = (v: unknown[]) =>
  asMessages(v).map((message, i) => ({ entryId: "e" + i, message }));
describe("active transcript projection", () => {
  it("follows leaf targets, side appends and the latest summary/kept boundary", () => {
    const event = (id: string, parentId: string | null, rest = {}) => ({
      type: "message",
      id,
      parentId,
      message: user,
      ...rest,
    });
    const events = [
      { type: "session" },
      event("a", null),
      event("b", "a"),
      event("side", "a", { appendMode: "side" }),
      event("control", "b", { type: "leaf", targetId: "side" }),
      event("c", "side"),
      event("summary", "c", { type: "compaction", firstKeptEntryId: "c", summary: "123456789" }),
      event("d", "summary"),
      event("hidden", "d", { message: { ...user, excludeFromContext: true } }),
      event("branch", "c", { appendMode: "side" }),
    ];
    const active = reconstructWindow(events);
    expect(active.messages.map((x) => x.entryId)).toEqual(["c", "d"]);
    expect(active.compactionSummaryTokens).toBe(3);
    const reset = events.concat([
      event("reset", "hidden", { type: "reset" }),
      event("after", "reset"),
    ]);
    expect(reconstructWindow(reset).messages.map((x) => x.entryId)).toEqual(["after"]);
    Object.assign(reset.at(-2)!, { firstKeptEntryId: "d" });
    expect(reconstructWindow(reset).messages.map((x) => x.entryId)).toEqual(["d", "after"]);
  });
  it("refreshes surviving anchor IDs and drops inactive ones", () => {
    const revised = refreshAnchors(
      { ...state, prunedToolCalls: { call: rec, gone: rec } },
      entries([assistant, result]),
    );
    expect(revised.prunedToolCalls).toEqual({ call: { ...rec, entryId: "e0" } });
    expect(revised.prunedToolResults.call.entryId).toBe("e1");
    expect(state.prunedToolResults.call.entryId).toBe(rec.entryId);
  });
  it.each(["toolCall", "tool_use", "functionCall"])(
    "preserves siblings and strips stale argument buffers on %s",
    (type) => {
      const field = type === "tool_use" ? "input" : "arguments";
      const block = {
        type,
        id: "call",
        name: "read",
        [field]: { data: body },
        partialJson: body,
        argumentsSignature: "old",
      };
      const m = { ...assistant, content: [assistant.content[0], Object.freeze(block)] };
      const raw = asMessages([user, m, result]);
      const out = projectCompactedMessages(raw, state, { sessionId, sessionKey }) as any[];
      expect(out[0]).toBe(user);
      expect(out[1].content[0]).toBe(m.content[0]);
      expect(out[1].content[1]).toEqual({
        type,
        id: "call",
        name: "read",
        [field]: { _compacted: expect.stringContaining("includeTools=true, limit=1") },
      });
      expect(out[2]).toEqual({
        ...result,
        content: [
          {
            type: "text",
            text:
              "[Compacted tool result: read; 2000 chars -> sessions_history(sessionKey=" +
              JSON.stringify(sessionKey) +
              ', sessionId="s", messageId=' +
              JSON.stringify(rec.entryId) +
              ", includeTools=true, limit=1)]",
          },
        ],
      });
      expect(m.content[1]).toHaveProperty("partialJson");
      expect(result.content[0].text).toBe(body);
    },
  );
  it("omits unusable retrieval hints and protects signed or invisible commentary calls", () => {
    const signed = { ...assistant, content: [{ ...b, thoughtSignature: "" }] },
      commentary = { ...assistant, phase: "commentary" };
    const raw = asMessages([signed, commentary, { ...result, role: "tool" }]);
    for (const ctx of [
      { sessionId, sessionKey, availableTools: new Set<string>() },
      { sessionId },
    ]) {
      const out = projectCompactedMessages(raw, state, ctx);
      expect(out[0]).toBe(signed);
      expect(out[1]).toBe(commentary);
      expect(JSON.stringify(out[2])).not.toMatch(/sessions_history/);
    }
    expect(candidates(entries([signed, commentary]), empty, cfg, 0)).toEqual([]);
  });
  it("pairs and previews bulky sides, and excludes previously pruned sides", () => {
    const v = entries([assistant, result]);
    const [pair] = candidates(v, empty, cfg, 0);
    expect(pair.kind).toBe("pair");
    expect(pair.preview.length).toBeLessThanOrEqual(cfg.previewChars);
    expect(pair.preview).toContain("tail");
    expect(pair.preview).toContain("...");
    expect(pair.preview).not.toMatch(/[^\x00-\x7F]/);
    expect(candidates(v, { ...state, prunedToolCalls: {} }, cfg, 0)[0].kind).toBe("toolCall");
    expect(candidates(v, empty, { ...cfg, pruneToolCallArgs: false }, 0)[0].kind).toBe(
      "toolResult",
    );
    expect(
      recentContext(
        asMessages([
          user,
          {
            role: "user",
            content: '<openclaw_turn_context version="1">secret</openclaw_turn_context>',
          },
          assistant,
        ]),
        500,
      ),
    ).toBe("user: go");
  });
  it("bounds a single-turn loop and aligns the protected tail across all parallel results", () => {
    const loop = asMessages([
      user,
      ...Array.from({ length: 24 }, (_, i) => [
        { ...assistant, content: [{ ...b, id: "c" + i }] },
        { ...result, toolCallId: "c" + i },
      ]).flat(),
    ]);
    expect(protectedSplit(loop, 26000, { ...cfg, maxProtectedShare: 0.1 })).toBeGreaterThan(30);
    const interleaved = asMessages([user, assistant, user, result, user]);
    expect(protectedSplit(interleaved, 0, { ...cfg, minProtectedMessages: 2 })).toBe(1);
  });
});
it("bounds durable UTF-8 bytes and the 64-session read-through cache", async () => {
  const db = new Map<string, CompactionStateV1>();
  const lookup = vi.fn(async (k: string) => db.get(k));
  const open = vi.fn(() => ({
    lookup,
    register: async (k: string, v: CompactionStateV1) => db.set(k, v),
    delete: async (k: string) => db.delete(k),
  }));
  const store = new CompactionStore({ state: { openKeyedStoreV2: open } } as any);
  await store.get("s");
  await store.get("s");
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(await store.save(state)).toBe(true);
  expect(await store.get("s")).toEqual(state);
  await store.get("x");
  for (let i = 0; i < 64; i++) await store.get(String(i));
  await store.get("s");
  expect(lookup.mock.calls.filter(([k]) => k === "s")).toHaveLength(2);
  expect(await store.save({ ...state, boundaryEntryId: "字".repeat(MAX_STATE_BYTES / 2) })).toBe(
    false,
  );
  expect(db.get("s")).toEqual(state);
  await store.delete("s");
  expect(await store.get("s")).toBeUndefined();
  expect(open.mock.results.length).toBeGreaterThan(0);
  expect(open.mock.calls[0]).toEqual([
    {
      namespace: "compaction-state",
      retention: "bounded",
      maxEntries: 1024,
      overflowPolicy: "evict-oldest",
    },
  ]);
  expect(stateKey("x".repeat(512))).toHaveLength(512);
  for (const unsafe of ["x".repeat(513), "  a", "a\u0000b"])
    expect(stateKey(unsafe)).toMatch(/^[a-f0-9]{64}$/);
});

it("resolves rewritten calls and results and skips ambiguous replay identities", () => {
  const [unit] = candidates(entries([assistant, result]), empty, cfg, 1);
  const stored = {
    ...empty,
    prunedToolCalls: { call: unit.call! },
    prunedToolResults: { call: unit.result! },
  };
  expect(unit.call!.replayFingerprint).toMatch(/^[a-f0-9]{64}$/);
  const replayCall = { ...assistant, content: [{ ...b, id: "replayed" }] };
  const replayResult = { ...result, toolCallId: "replayed" };
  const projected = (raw: unknown[], s: CompactionStateV1 = stored) =>
    projectCompactedMessages(asMessages(raw), s, { sessionId, sessionKey });
  expect(JSON.stringify(projected([replayCall, replayResult]))).not.toContain(body);
  const twins = [replayResult, { ...replayResult, toolCallId: "twin" }];
  expect(projected(twins)).toBe(twins);
  const duplicates = {
    ...stored,
    prunedToolResults: {
      ...stored.prunedToolResults,
      other: { ...unit.result!, entryId: "different" },
    },
  };
  expect(projected([replayResult], duplicates)[0]).toBe(replayResult);
  const exact = projected([result], duplicates);
  expect(exact[0]).not.toBe(result);
  expect(projected([{ ...result, timestamp: 2 }])[0]).toMatchObject({ content: result.content });
  // Legacy records have no fallback identity.
  expect(projected([replayResult], state)[0]).toBe(replayResult);
});

it("recomputes replayFingerprint when a message or block is mutated without a snapshot cache", async () => {
  const { replayFingerprint } = await import("./compaction-projection.js");
  const mutableResult: Record<string, unknown> = {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    timestamp: 1,
    content: [{ type: "text", text: "first" }],
  };
  const fp1 = replayFingerprint(mutableResult);
  mutableResult.content = [{ type: "text", text: "second" }];
  expect(replayFingerprint(mutableResult)).not.toBe(fp1);
});

describe("fallback compaction summary recall hint", () => {
  const compactionSummary = {
    role: "compactionSummary",
    summary: "## Goal\nCondensed earlier turns.",
    tokensBefore: 12000,
    timestamp: 100,
  };
  const branchSummary = {
    role: "branchSummary",
    summary: "Returned from branch.",
    fromId: "b1",
    timestamp: 101,
  };

  it("appends an ephemeral single-line recall hint when sessions_history is available", () => {
    const raw = asMessages([Object.freeze({ ...compactionSummary }), branchSummary, user]);
    const out = appendCompactionSummaryRecallHint(raw, {
      sessionKey,
      availableTools: new Set(["read", "sessions_history"]),
    }) as any[];
    expect(out).not.toBe(raw);
    expect(out[0]).not.toBe(raw[0]);
    expect(out[1]).toBe(branchSummary);
    expect(out[2]).toBe(user);
    const hint = formatCompactionRecallHint(sessionKey);
    expect(hint).not.toContain("\n");
    expect(hint).toContain(COMPACTION_RECALL_HINT_MARKER);
    expect(hint).toContain(`sessionKey=${JSON.stringify(sessionKey)}`);
    expect(hint).toContain("conversationOnly:true");
    expect(hint).toContain('view:"exec"|"files"');
    expect(hint).toContain("cursor:olderCursor");
    expect(hint).toContain("maxChars<=64000");
    expect(out[0].summary).toBe(`${compactionSummary.summary}\n\n${hint}`);
    expect((raw[0] as any).summary).toBe(compactionSummary.summary);
  });

  it("omits the hint without sessions_history permission or sessionKey", () => {
    const raw = asMessages([compactionSummary, user]);
    for (const ctx of [
      { sessionKey, availableTools: new Set<string>() },
      { sessionKey, availableTools: new Set(["read", "exec"]) },
      { sessionKey, availableTools: undefined },
      { sessionKey: "", availableTools: new Set(["sessions_history"]) },
      { availableTools: new Set(["sessions_history"]) },
    ]) {
      expect(appendCompactionSummaryRecallHint(raw, ctx)).toBe(raw);
    }
  });

  it("is idempotent on replayed summaries and a no-op without compaction summaries", () => {
    const ctx = { sessionKey, availableTools: new Set(["sessions_history"]) };
    const noSummary = asMessages([branchSummary, user]);
    expect(appendCompactionSummaryRecallHint(noSummary, ctx)).toBe(noSummary);

    const raw = asMessages([compactionSummary, user]);
    const once = appendCompactionSummaryRecallHint(raw, ctx);
    const twice = appendCompactionSummaryRecallHint(once, ctx);
    expect(twice).toBe(once);
    const summaryText = (once[0] as any).summary as string;
    expect(summaryText.split(COMPACTION_RECALL_HINT_MARKER)).toHaveLength(2);
  });
});
