import { expect, it } from "vitest";
import {
  buildEnvelope,
  markWorkspaceEnv,
  stripEnvelopes,
  stripEnvelopesBeforeCompaction,
  estimateTokens,
} from "./envelope.js";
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
