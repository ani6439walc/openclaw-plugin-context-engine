import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CompactionConfig } from "./config.js";
import { estimateTokens, isEnvelopeMessage } from "./envelope.js";
import {
  argsField,
  isToolCall,
  record,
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
  skillRefPath?: string;
  isLatestSkillRef?: boolean;
  preview: string;
  chars: number;
}
const PATH_KEYS = ["path", "file_path", "filePath", "target_file", "targetFile"] as const;
const SKILL_REF_PATH_RE = /(?:^|\/)skills\/[^/]+\/(?:SKILL\.md|references\/.+)$/;
const ALREADY_DELIVERED_SKILL_RECEIPT_RE =
  /^Skill instructions were already served whole earlier in the current model context\b/i;

export function canonicalizeSkillRefPath(rawPath: unknown): string | undefined {
  if (typeof rawPath !== "string") return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("://")) return undefined;
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return undefined;
  const posix = trimmed.replace(/\\/g, "/");
  let rootPrefix = "";
  let remainder = posix;
  if (/^[A-Za-z]:\//.test(posix)) {
    rootPrefix = posix.slice(0, 2).toUpperCase() + "/";
    remainder = posix.slice(3);
  } else if (posix.startsWith("/")) {
    rootPrefix = "/";
    remainder = posix.slice(1);
  }
  const segments: string[] = [];
  for (const seg of remainder.split("/")) {
    if (seg === "..") return undefined;
    if (!seg || seg === ".") continue;
    segments.push(seg);
  }
  if (!segments.length) return undefined;
  const normalized = rootPrefix + segments.join("/");
  return SKILL_REF_PATH_RE.test(normalized) ? normalized : undefined;
}
function isRepeatReadReceipt(message: Fields, body: string): boolean {
  if (record(message.details)) {
    if (
      message.details.alreadyDelivered === true ||
      message.details.repeatRead === true ||
      message.details.deduped === true ||
      message.details.kind === "already_delivered" ||
      message.details.kind === "repeat_read"
    ) {
      return true;
    }
  }
  return ALREADY_DELIVERED_SKILL_RECEIPT_RE.test(body.trim());
}
function firstPathString(obj: unknown): string | undefined {
  if (!record(obj)) return undefined;
  for (const key of PATH_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}
function parseCallArgs(block: Fields): unknown {
  const raw = block[argsField(block)];
  if (record(raw)) return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
function extractReadSkillRefPath(
  message: Fields,
  body: string,
  pairedCall?: Fields,
): string | undefined {
  if (message.isError === true || isRepeatReadReceipt(message, body)) return undefined;
  const toolName =
    typeof message.toolName === "string" && message.toolName.trim()
      ? safeToolName(message.toolName)
      : pairedCall && typeof pairedCall.name === "string" && pairedCall.name.trim()
        ? safeToolName(pairedCall.name)
        : "";
  if (toolName.toLowerCase() !== "read") return undefined;
  const rawPath =
    (pairedCall ? firstPathString(parseCallArgs(pairedCall)) : undefined) ??
    firstPathString(message.details) ??
    firstPathString(message);
  return canonicalizeSkillRefPath(rawPath);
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
  protectedMessages: readonly ActiveMessage[] = [],
) {
  const units = new Map<string, Candidate>();
  const callsById = new Map<string, Fields>();
  for (const { message } of older) {
    const m = message as unknown as Fields;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (isToolCall(b)) callsById.set(b.id, b);
    }
  }
  for (const { message } of protectedMessages) {
    const m = message as unknown as Fields;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (isToolCall(b)) callsById.set(b.id, b);
    }
  }
  const protectedSkillRefPaths = new Set<string>();
  for (const { message } of protectedMessages) {
    const m = message as unknown as Fields;
    if (
      (m.role === "toolResult" || m.role === "tool") &&
      typeof m.toolCallId === "string" &&
      !Object.hasOwn(state.prunedToolResults, m.toolCallId)
    ) {
      const body = visibleText(m.content);
      if (body.length < cfg.minCandidateChars) continue;
      const skillRefPath = extractReadSkillRefPath(m, body, callsById.get(m.toolCallId));
      if (skillRefPath) protectedSkillRefPaths.add(skillRefPath);
    }
  }
  const latestOlderSkillRefOrder = new Map<string, number>();
  function add(
    side: "call" | "result",
    id: string,
    entryId: string,
    name: unknown,
    body: string,
    message: Fields,
    block?: Fields,
    order?: number,
    skillRefPath?: string,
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
    if (side === "result") {
      if (order !== undefined) unit.resultOrder = order;
      if (skillRefPath) unit.skillRefPath = skillRefPath;
    }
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
    ) {
      const body = visibleText(m.content);
      const skillRefPath =
        body.length >= cfg.minCandidateChars
          ? extractReadSkillRefPath(m, body, callsById.get(m.toolCallId))
          : undefined;
      if (skillRefPath) latestOlderSkillRefOrder.set(skillRefPath, order);
      add("result", m.toolCallId, entryId, m.toolName, body, m, undefined, order, skillRefPath);
    }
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
  for (const unit of units.values()) {
    if (unit.skillRefPath && unit.result && unit.resultOrder !== undefined) {
      unit.isLatestSkillRef =
        !protectedSkillRefPaths.has(unit.skillRefPath) &&
        latestOlderSkillRefOrder.get(unit.skillRefPath) === unit.resultOrder;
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
