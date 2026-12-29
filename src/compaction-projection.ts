import { createHash } from "node:crypto";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CompactionStateV1, PrunedAnchorRecord } from "./compaction-state.js";

// Transcript adapters also supply tool_use / functionCall and the legacy tool role.
export type Fields = Record<string, unknown>;
export function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function visibleText(content: unknown) {
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .flatMap((b) =>
          record(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [],
        )
        .join("\n")
    : "";
}
export function isToolCall(b: unknown): b is Fields & { id: string } {
  return (
    record(b) &&
    typeof b.id === "string" &&
    !!b.id.trim() &&
    (b.type === "toolCall" || b.type === "tool_use" || b.type === "functionCall")
  );
}
export function argsField(b: Fields) {
  return b.type === "tool_use" && "input" in b ? "input" : "arguments";
}
export function isMidTurn(msg: unknown) {
  return (
    record(msg) &&
    (msg.role === "toolResult" ||
      msg.role === "tool" ||
      (msg.role === "assistant" && Array.isArray(msg.content) && msg.content.some(isToolCall)))
  );
}
export interface FingerprintCache {
  results: WeakMap<Fields, string>;
  calls: WeakMap<Fields, WeakMap<Fields, string>>;
}
export function createFingerprintCache(): FingerprintCache {
  return { results: new WeakMap(), calls: new WeakMap() };
}

// Exclude provider-assigned IDs and transient argument buffers. A canonical JSON
// encoding also tolerates adapters reordering object keys between processes.
export function replayFingerprint(message: Fields, block?: Fields, cache?: FingerprintCache) {
  if (cache) {
    if (block) {
      const cached = cache.calls.get(message)?.get(block);
      if (cached !== undefined) return cached;
    } else {
      const cached = cache.results.get(message);
      if (cached !== undefined) return cached;
    }
  }
  const payload = block ? block[argsField(block)] : message.content;
  const canonical = JSON.stringify(payload, (_key, value) =>
    record(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  const payloadHash = createHash("sha256")
    .update(canonical ?? "undefined")
    .digest("hex");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        block ? "call" : "result",
        message.timestamp ?? null,
        block ? block.name : message.toolName,
        block ? null : message.isError === true,
        payloadHash,
      ]),
    )
    .digest("hex");
  if (cache) {
    if (block) {
      let byBlock = cache.calls.get(message);
      if (!byBlock) {
        byBlock = new WeakMap();
        cache.calls.set(message, byBlock);
      }
      byBlock.set(block, digest);
    } else {
      cache.results.set(message, digest);
    }
  }
  return digest;
}
type ReplayPart = { message: Fields; part: Fields; id: string };
function count<K>(counts: Map<K, number>, key: K) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function resolveParts(
  parts: ReplayPart[],
  anchors: Record<string, PrunedAnchorRecord>,
  isCall: boolean,
  accounting: boolean,
  cache?: FingerprintCache,
) {
  const byFingerprint = new Map<string, PrunedAnchorRecord | null>();
  const names = new Set<string>();
  for (const rec of Object.values(anchors)) {
    if (!rec.replayFingerprint) continue;
    names.add(rec.toolName);
    byFingerprint.set(rec.replayFingerprint, byFingerprint.has(rec.replayFingerprint) ? null : rec);
  }
  const ids = new Map<string, number>(),
    fingerprints = new Map<string, number>();
  const digests = new Map<ReplayPart, string>();
  for (const item of parts) {
    count(ids, item.id);
    const name = isCall ? item.part.name : item.message.toolName;
    if (!names.has(safeToolName(name))) continue;
    const digest = replayFingerprint(item.message, isCall ? item.part : undefined, cache);
    digests.set(item, digest);
    count(fingerprints, digest);
  }
  const matches = new Map<Fields, PrunedAnchorRecord>();
  for (const item of parts) {
    if (ids.get(item.id) !== 1) continue;
    const exact = Object.hasOwn(anchors, item.id) ? anchors[item.id] : undefined;
    const digest = digests.get(item);
    const unique = digest && fingerprints.get(digest) === 1 ? byFingerprint.get(digest) : undefined;
    // Count only conservatively reproducible savings before the provider has chosen replay IDs.
    if (
      exact &&
      (!exact.replayFingerprint ||
        (exact.replayFingerprint === digest && (!accounting || unique === exact)))
    )
      matches.set(item.part, exact);
    else if (unique) matches.set(item.part, unique);
  }
  return matches;
}
export function safeToolName(name: unknown) {
  return typeof name === "string" ? name.replace(/[^\w.:-]/g, "_").slice(0, 128) || "tool" : "tool";
}
type Projection = {
  replayAccounting?: boolean;
  fingerprintCache?: FingerprintCache;
  sessionKey?: string;
  sessionId: string;
  availableTools?: ReadonlySet<string>;
};
function stub(kind: string, rec: PrunedAnchorRecord, ctx: Projection) {
  const hint =
    ctx.sessionKey &&
    (ctx.availableTools === undefined || ctx.availableTools.has("sessions_history"))
      ? ` -> sessions_history(sessionKey=${JSON.stringify(ctx.sessionKey)}, sessionId=${JSON.stringify(ctx.sessionId)}, messageId=${JSON.stringify(rec.entryId)}, includeTools=true, limit=1)`
      : " omitted";
  return `[Compacted ${kind}: ${rec.toolName}; ${rec.originalChars} chars${hint}]`;
}
export const COMPACTION_RECALL_HINT_MARKER = "[Compacted history:";

export function formatCompactionRecallHint(sessionKey: string): string {
  return `${COMPACTION_RECALL_HINT_MARKER} full transcript intact -> sessions_history(sessionKey=${JSON.stringify(sessionKey)}, conversationOnly:true | view:"exec"|"files", cursor:olderCursor, maxChars<=64000) for omitted text/cmds/files]`;
}

export function appendCompactionSummaryRecallHint(
  messages: AgentMessage[],
  ctx: Pick<Projection, "sessionKey" | "availableTools">,
): AgentMessage[] {
  if (!ctx.sessionKey || !ctx.availableTools?.has("sessions_history")) return messages;
  let output = messages;
  let hint: string | undefined;
  for (const [i, original] of messages.entries()) {
    const m = original as unknown as Fields;
    if (m.role !== "compactionSummary" || typeof m.summary !== "string") continue;
    if (m.summary.includes(COMPACTION_RECALL_HINT_MARKER)) continue;
    hint ??= formatCompactionRecallHint(ctx.sessionKey);
    const summary = m.summary.trim().length > 0 ? `${m.summary.trimEnd()}\n\n${hint}` : hint;
    if (output === messages) output = [...messages];
    output[i] = { ...m, summary } as unknown as AgentMessage;
  }
  return output;
}

export function projectCompactedMessages(
  messages: AgentMessage[],
  state: CompactionStateV1 | undefined,
  ctx: Projection,
): AgentMessage[] {
  if (!state) return messages;
  const calls: ReplayPart[] = [],
    results: ReplayPart[] = [];
  const hasCalls = Object.keys(state.prunedToolCalls).length > 0,
    hasResults = Object.keys(state.prunedToolResults).length > 0;
  if (!hasCalls && !hasResults) return messages;
  for (const original of messages) {
    const m = original as unknown as Fields;
    if (
      hasResults &&
      (m.role === "tool" || m.role === "toolResult") &&
      typeof m.toolCallId === "string"
    )
      results.push({ message: m, part: m, id: m.toolCallId });
    if (hasCalls && m.role === "assistant" && Array.isArray(m.content))
      for (const b of m.content) if (isToolCall(b)) calls.push({ message: m, part: b, id: b.id });
  }
  const callMatches = resolveParts(
    calls,
    state.prunedToolCalls,
    true,
    !!ctx.replayAccounting,
    ctx.fingerprintCache,
  );
  const resultMatches = resolveParts(
    results,
    state.prunedToolResults,
    false,
    !!ctx.replayAccounting,
    ctx.fingerprintCache,
  );
  let output = messages;
  for (const [i, original] of messages.entries()) {
    const m = original as unknown as Fields;
    let content: unknown;
    const result = resultMatches.get(m);
    if (result) {
      content = [{ type: "text", text: stub("tool result", result, ctx) }];
    } else if (
      m.role === "assistant" &&
      Array.isArray(m.content) &&
      !(m.phase === "commentary" && !visibleText(m.content).trim())
    ) {
      let blocks = m.content;
      for (const [j, b] of m.content.entries()) {
        const call = callMatches.get(b);
        if (!call || "thoughtSignature" in b) continue;
        const clone = {
          ...b,
          [argsField(b)]: { _compacted: stub("tool call args", call, ctx) },
        };
        delete clone.partialJson;
        delete clone.argumentsSignature;
        if (blocks === m.content) blocks = [...blocks];
        blocks[j] = clone;
      }
      if (blocks !== m.content) content = blocks;
    }
    if (content !== undefined) {
      if (output === messages) output = [...messages];
      output[i] = { ...m, content } as AgentMessage;
    }
  }
  return output;
}
