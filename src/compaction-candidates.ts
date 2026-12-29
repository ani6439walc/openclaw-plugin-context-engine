import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CompactionConfig } from "./config.js";
import { estimateTokens, isEnvelopeMessage } from "./envelope.js";
import {
  argsField,
  isToolCall,
  visibleText,
  replayFingerprint,
  safeToolName,
  type Fields,
  type FingerprintCache,
} from "./compaction-projection.js";
import type { CompactionStateV1, PrunedAnchorRecord } from "./compaction-state.js";
import type { ActiveMessage } from "./compaction-transcript.js";

export function protectedSplit(
  messages: AgentMessage[],
  tokensBefore: number,
  cfg: CompactionConfig,
) {
  const budget = Math.min(cfg.keepRecentTokens, tokensBefore * cfg.maxProtectedShare);
  let split = messages.length,
    tokens = 0;
  while (split > 0 && (tokens < budget || messages.length - split < cfg.minProtectedMessages))
    tokens += estimateTokens([messages[--split]]);
  // A newly protected call may itself pull other results into the suffix.
  const calls = new Map<string, number>();
  for (let i = 0; i < split; i++) {
    const m = messages[i];
    if (m.role === "assistant" && Array.isArray(m.content))
      for (const block of m.content) if (isToolCall(block)) calls.set(block.id, i);
  }
  for (let i = messages.length - 1; i >= split; i--) {
    const m = messages[i] as unknown as Fields;
    if ((m.role === "tool" || m.role === "toolResult") && typeof m.toolCallId === "string")
      split = Math.min(split, calls.get(m.toolCallId) ?? split);
  }
  return split;
}
export interface Candidate {
  id: string;
  kind: "toolCall" | "toolResult" | "pair";
  call?: PrunedAnchorRecord;
  result?: PrunedAnchorRecord;
  resultOrder?: number;
  preview: string;
  chars: number;
}
function preview(s: string, max: number) {
  if (s.length <= max) return s;
  if (max <= 3) return s.slice(0, max);
  const tail = Math.floor((max - 3) / 3);
  return tail > 0
    ? s.slice(0, max - tail - 3) + "..." + s.slice(-tail)
    : s.slice(0, max - 3) + "...";
}
export function candidates(
  older: ActiveMessage[],
  state: CompactionStateV1,
  cfg: CompactionConfig,
  now: number,
  fingerprintCache?: FingerprintCache,
  limit = Math.min(256, cfg.maxBatches * cfg.maxQuestionsPerBatch),
) {
  const units = new Map<string, Candidate>();
  function add(
    side: "call" | "result",
    id: string,
    entryId: string,
    name: unknown,
    body: string,
    message: Fields,
    block?: Fields,
    order?: number,
  ) {
    if (body.length < cfg.minCandidateChars || !entryId || !id.trim()) return;
    const unit =
      units.get(id) ??
      ({
        id,
        kind: side === "call" ? "toolCall" : "toolResult",
        chars: 0,
        preview: "",
      } as Candidate);
    if (unit[side]) return;
    unit[side] = {
      entryId,
      toolName: safeToolName(name),
      originalChars: body.length,
      prunedAtMs: now,
      replayFingerprint: replayFingerprint(message, block, fingerprintCache),
    };
    if (side === "result" && order !== undefined) unit.resultOrder = order;
    unit.chars += body.length;
    unit.preview = preview(
      [unit.preview, preview(body, cfg.previewChars)].filter(Boolean).join("\n"),
      cfg.previewChars,
    );
    if (unit.call && unit.result) unit.kind = "pair";
    units.set(id, unit);
  }
  for (const [order, { entryId, message }] of older.entries()) {
    const m = message as unknown as Fields;
    if (
      (m.role === "toolResult" || m.role === "tool") &&
      typeof m.toolCallId === "string" &&
      !Object.hasOwn(state.prunedToolResults, m.toolCallId)
    )
      add("result", m.toolCallId, entryId, m.toolName, visibleText(m.content), m, undefined, order);
    if (
      !cfg.pruneToolCallArgs ||
      m.role !== "assistant" ||
      !Array.isArray(m.content) ||
      (m.phase === "commentary" && !visibleText(m.content).trim())
    )
      continue;
    for (const b of m.content) {
      if (!isToolCall(b) || "thoughtSignature" in b || Object.hasOwn(state.prunedToolCalls, b.id))
        continue;
      add("call", b.id, entryId, b.name, JSON.stringify(b[argsField(b)]) ?? "", m, b);
    }
  }
  const sorted = [...units.values()].sort((a, b) => b.chars - a.chars);
  return Number.isFinite(limit) ? sorted.slice(0, Math.max(0, limit)) : sorted;
}
export function recentContext(messages: AgentMessage[], limit: number) {
  const parts: string[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0 && total < limit; i--) {
    const m = messages[i];
    if ((m.role !== "user" && m.role !== "assistant") || isEnvelopeMessage(m)) continue;
    const line = visibleText(m.content).trim();
    if (!line) continue;
    const entry = m.role + ": " + line;
    parts.push(entry);
    total += entry.length + 1;
  }
  return parts.reverse().join("\n").slice(-limit).trim();
}
