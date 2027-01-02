import { expect, it } from "vitest";
import {
  buildEnvelope,
  captureEnvelopeBaseline,
  hasEnvelopeCopy,
  isClonedWorkspaceEnvMessage,
  markWorkspaceEnv,
  stripEnvelopes,
  stripEnvelopesBeforeCompaction,
  estimateTokens,
} from "./envelope.js";
import { WORKSPACE_ENV_HEADER } from "./workspace-env.js";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";

function freeze(value: unknown): void {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
}
it.each([false, true])("builds only cloneable frozen JSON, opt-out %s", (optOut) => {
  const envelope = buildEnvelope([" A ", "B "], 1000, optOut)!;
  const msg = envelope.message;
  expect(msg).toEqual({
    role: "user",
    content: [
      {
        type: "text",
        text: expect.stringMatching(
          /^<openclaw_turn_context version="1">\n.+\n\nA\n\nB\n<\/openclaw_turn_context>$/s,
        ),
      },
    ],
    timestamp: expect.any(Number),
    ...(optOut ? { cacheCheckpoint: false } : {}),
  });
  freeze(msg);
  expect(structuredClone(msg)).toEqual(JSON.parse(JSON.stringify(msg)));
});
it("counts the complete envelope towards the cap and preserves UTF-16 code points", () => {
  for (const cap of [999, 1000]) {
    const { message, truncated } = buildEnvelope(["😀".repeat(800)], cap, false)!;
    if (
      message.role !== "user" ||
      !Array.isArray(message.content) ||
      message.content[0].type !== "text"
    )
      throw Error();
    const text = message.content[0].text;
    expect(truncated).toBe(true);
    expect(text.isWellFormed()).toBe(true);
    expect(text.length).toBeLessThanOrEqual(cap);
    expect(text).toMatch(/\[truncated\]\n<\/openclaw_turn_context>$/);
  }
  expect(buildEnvelope([" "], 1000, false)).toBeUndefined();
});
it("strips marked synthetic envelopes and keeps a user message that only quotes the tags", () => {
  const quoted: AgentMessage = {
    role: "user",
    content:
      '[Sat 2026-12-05 14:00 GMT+8] <openclaw_turn_context version="1">a</openclaw_turn_context>',
    timestamp: 1,
  };
  const tool = {
    role: "toolResult",
    toolCallId: "t",
    content: [{ type: "text", text: quoted.content }],
  } as AgentMessage;
  const synthetic = buildEnvelope(["secret"], 1000, false)!.message;
  const marked = markWorkspaceEnv({ role: "user", content: "workspace", timestamp: 2 });
  const messages = [quoted, tool, synthetic, marked];
  expect(stripEnvelopes(messages)).toEqual([quoted, tool]);
  const plain = [quoted, tool];
  expect(stripEnvelopes(plain)).toBe(plain);
  expect(messages).toHaveLength(4);
  expect(estimateTokens([quoted])).toBeGreaterThan(0);
});

it("stripEnvelopesBeforeCompaction preserves normal turns and strips only pre-compaction synthetic envelopes", () => {
  const quoted: AgentMessage = {
    role: "user",
    content: '<openclaw_turn_context version="1">quoted</openclaw_turn_context>',
    timestamp: 1,
  };
  const oldSynthetic = buildEnvelope(["old-turn"], 1000, false, 2)!.message;
  const oldWs = markWorkspaceEnv(buildEnvelope(["old-ws"], 1000, false, 3)!.message);
  const summary = {
    role: "compactionSummary",
    summary: "Earlier summary",
    tokensBefore: 5000,
    timestamp: 4,
  } as unknown as AgentMessage;
  const postSynthetic = buildEnvelope(["post-compaction"], 1000, false, 5)!.message;

  const normalHistory = [quoted, oldSynthetic, oldWs];
  expect(stripEnvelopesBeforeCompaction(normalHistory)).toBe(normalHistory);

  const summaryAtStart = [summary, postSynthetic];
  expect(stripEnvelopesBeforeCompaction(summaryAtStart)).toBe(summaryAtStart);

  const withCompaction = [quoted, oldSynthetic, oldWs, summary, postSynthetic];
  expect(stripEnvelopesBeforeCompaction(withCompaction)).toEqual([quoted, summary, postSynthetic]);
});

it("deduplicates cloned, timestamp-prefixed, and merged envelopes against a baseline", () => {
  const env1 = buildEnvelope(["SAME"], 1000, false, 1)!.message;
  const env2 = buildEnvelope(["SAME"], 1000, false, 2)!.message;
  const rawText = (env2 as unknown as { content: [{ type: "text"; text: string }] }).content[0]
    .text;
  const mergedClone: AgentMessage = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawText}` },
      { type: "text", text: "Runtime: name=Ani | agent=main | session=agent:main:cron:test" },
    ],
    timestamp: 99,
  };
  const proseQuote: AgentMessage = {
    role: "user",
    content: `you said: ${rawText}`,
    timestamp: 100,
  };

  // No prior identical copy: cloned/timestamped/merged copy matches; prose quote does not.
  const emptyBaseline = captureEnvelopeBaseline([], env2);
  expect(hasEnvelopeCopy([mergedClone], env2, emptyBaseline)).toBe(true);
  expect(hasEnvelopeCopy([proseQuote], env2, emptyBaseline)).toBe(false);
  expect(hasEnvelopeCopy([structuredClone(env2)], env2, emptyBaseline)).toBe(true);

  // Prior-turn identical envelope raises baseline to 1 so replay is not suppressed.
  const withPrior = captureEnvelopeBaseline([env1], env2);
  expect(withPrior.priorCount).toBe(1);
  expect(hasEnvelopeCopy([structuredClone(env1)], env2, withPrior)).toBe(false);
  expect(hasEnvelopeCopy([env1, mergedClone], env2, withPrior)).toBe(true);

  // Adjacent identical envelopes merged into one user message still count as 2 parts.
  const twoMerged: AgentMessage = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawText}` },
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawText}` },
    ],
    timestamp: 101,
  };
  expect(hasEnvelopeCopy([twoMerged], env2, withPrior)).toBe(true);

  // Across compaction boundaries, only an exact object reference or a count strictly above
  // `priorCount` proves the current envelope is present; an unproven text match never suppresses replay.
  const summaryA = {
    role: "compactionSummary",
    summary: "Compacted A",
    tokensBefore: 5000,
    timestamp: 102,
  } as unknown as AgentMessage;
  const summaryB = {
    role: "compactionSummary",
    summary: "Compacted B",
    tokensBefore: 6000,
    timestamp: 103,
  } as unknown as AgentMessage;
  const withSummaryAEmpty = captureEnvelopeBaseline([summaryA], env2);
  expect(withSummaryAEmpty.priorCount).toBe(0);
  expect(hasEnvelopeCopy([summaryB, mergedClone], env2, withSummaryAEmpty)).toBe(true);

  const withSummaryAPrior = captureEnvelopeBaseline([summaryA, env1], env2);
  expect(withSummaryAPrior.priorCount).toBe(1);
  // Same summary retains baseline so cloned prior envelope does not suppress replay.
  expect(hasEnvelopeCopy([summaryA, structuredClone(env1)], env2, withSummaryAPrior)).toBe(false);
  // Replacing summaryA with summaryB (1->1): exact current ref dedups, excess count dedups,
  // omitted current replays, and surviving prior (same ref OR clone) never suppresses replay.
  expect(hasEnvelopeCopy([summaryB, env2], env2, withSummaryAPrior)).toBe(true);
  expect(hasEnvelopeCopy([summaryB], env2, withSummaryAPrior)).toBe(false);
  expect(hasEnvelopeCopy([summaryB, env1], env2, withSummaryAPrior)).toBe(false);
  expect(hasEnvelopeCopy([summaryB, structuredClone(env1)], env2, withSummaryAPrior)).toBe(false);
  expect(hasEnvelopeCopy([summaryB, mergedClone], env2, withSummaryAPrior)).toBe(false);
  expect(hasEnvelopeCopy([summaryB, env1, mergedClone], env2, withSummaryAPrior)).toBe(true);
  expect(
    hasEnvelopeCopy([summaryB, structuredClone(env1), mergedClone], env2, withSummaryAPrior),
  ).toBe(true);

  // Two summaries differing only by string timestamp follow the same fail-safe replay rule.
  const strTsA = {
    role: "compactionSummary",
    summary: "Same summary",
    tokensBefore: 5000,
    timestamp: "2027-01-03T00:00:00.000Z",
  } as unknown as AgentMessage;
  const strTsB = {
    role: "compactionSummary",
    summary: "Same summary",
    tokensBefore: 5000,
    timestamp: "2027-01-03T00:05:00.000Z",
  } as unknown as AgentMessage;
  const withStrTsA = captureEnvelopeBaseline([strTsA, env1], env2);
  expect(hasEnvelopeCopy([strTsB, structuredClone(env1)], env2, withStrTsA)).toBe(false);
  expect(hasEnvelopeCopy([strTsB, env1], env2, withStrTsA)).toBe(false);
  expect(hasEnvelopeCopy([strTsB, env1, mergedClone], env2, withStrTsA)).toBe(true);

  // Recall-hint text changes on the same raw summary do not disturb the baseline.
  const projectedSummaryA = {
    role: "compactionSummary",
    summary: "Compacted A\n\n[Compacted history: ...]",
    tokensBefore: 5000,
    timestamp: 102,
  } as unknown as AgentMessage;
  const rawBase = captureEnvelopeBaseline([projectedSummaryA, env1], env2);
  expect(hasEnvelopeCopy([summaryA, structuredClone(env1)], env2, rawBase)).toBe(false);

  // Cloned workspaceEnv helper requires canonical header line and ignores tool results and quoted prose.
  const ws = markWorkspaceEnv(
    buildEnvelope([`${WORKSPACE_ENV_HEADER}\nenv(/a/.env): KEY_A`], 1000, false, 1)!.message,
  );
  const wsText = (ws as unknown as { content: [{ type: "text"; text: string }] }).content[0].text;
  const wsMerged: AgentMessage = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${wsText}` },
      { type: "text", text: "Runtime: name=Ani | agent=main" },
    ],
    timestamp: 2,
  };
  const wsExtraHeaderText = wsText.replace(
    WORKSPACE_ENV_HEADER,
    `${WORKSPACE_ENV_HEADER} extra-same-line`,
  );
  const wsTool = {
    role: "toolResult",
    toolCallId: "t1",
    content: [{ type: "text", text: wsText }],
  } as AgentMessage;
  expect(isClonedWorkspaceEnvMessage(wsMerged, WORKSPACE_ENV_HEADER)).toBe(true);
  expect(
    isClonedWorkspaceEnvMessage(
      { role: "user", content: [{ type: "text", text: wsExtraHeaderText }], timestamp: 4 },
      WORKSPACE_ENV_HEADER,
    ),
  ).toBe(false);
  expect(isClonedWorkspaceEnvMessage(wsTool, WORKSPACE_ENV_HEADER)).toBe(false);
  expect(
    isClonedWorkspaceEnvMessage(
      { role: "user", content: `quoted ${wsText}`, timestamp: 3 },
      WORKSPACE_ENV_HEADER,
    ),
  ).toBe(false);
});
