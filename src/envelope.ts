import { createHash } from "node:crypto";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";

const OPEN = '<openclaw_turn_context version="1">';
const CLOSE = "</openclaw_turn_context>";
const PREFIX =
  OPEN +
  "\nTurn-scoped context assembled for the upcoming user message (ephemeral, not part of user input).\n\n";
const SUFFIX = "\n" + CLOSE;
const TRUNCATED = "\n[truncated]";
export const ENVELOPE_OVERHEAD = PREFIX.length + SUFFIX.length;
export const MIN_ENVELOPE_CHARS = ENVELOPE_OVERHEAD + TRUNCATED.length + 1;

const markers = [
  "[Subagent Context]",
  "[Internal task completion event]",
  "[Inter-session message]",
  "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
  "Continue the OpenClaw runtime event.",
];
export function isInternalTurn(prompt: string): boolean {
  return markers.some((marker) => prompt.includes(marker));
}

function hasEnvelope(text: string): boolean {
  const start = text.indexOf(OPEN);
  return start >= 0 && text.includes(CLOSE, start + OPEN.length);
}

function userText(msg: AgentMessage): string {
  if (msg.role !== "user") return "";
  return typeof msg.content === "string"
    ? msg.content
    : msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
}
export function isEnvelopeMessage(msg: AgentMessage) {
  return hasEnvelope(userText(msg));
}
const built = new WeakSet<AgentMessage>();
/** Built here. The text alone does not show that, because a person can type the same tags. */
export const isOwnEnvelope = (msg: AgentMessage) => built.has(msg);
/** Non-enumerable. The host keeps the object; text that mentions the tags is not this marker. */
export const WORKSPACE_ENV_MARKER = Symbol.for("openclaw.contextEngine.workspaceEnv");
export function markWorkspaceEnv(msg: AgentMessage): AgentMessage {
  Object.defineProperty(msg, WORKSPACE_ENV_MARKER, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return msg;
}
export function isWorkspaceEnvMessage(msg: object): boolean {
  return (msg as { [WORKSPACE_ENV_MARKER]?: unknown })[WORKSPACE_ENV_MARKER] === true;
}
// A field on the message, not its text: contributor output may contain the same tags. The
// host keeps it on replayed messages and does not send it to the provider.
const NOTES = "contextEngineNotes";
export function markNotes(msg: AgentMessage): AgentMessage {
  return Object.assign(msg, { [NOTES]: true });
}
/** The engine's own notes travel in a separate envelope from contributor output. */
export function isNotesMessage(msg: AgentMessage) {
  return NOTES in msg && msg[NOTES] === true;
}
const LEADING_TIMESTAMP_RE = /^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] */;

export interface EnvelopePresenceBaseline {
  priorCount: number;
  priorPartCounts: WeakMap<AgentMessage, number>;
  summaryFingerprint?: string;
}

function stripLeadingTimestamp(text: string): string {
  return text.replace(LEADING_TIMESTAMP_RE, "");
}

function userTextParts(msg: AgentMessage): string[] {
  if (msg.role !== "user") return [];
  if (typeof msg.content === "string") return [msg.content];
  if (!Array.isArray(msg.content)) return [];
  return msg.content
    .filter(
      (b): b is { type: "text"; text: string } =>
        Boolean(b) && typeof b === "object" && b.type === "text" && typeof b.text === "string",
    )
    .map((b) => b.text);
}

function summaryBoundaryFingerprint(messages: readonly AgentMessage[]): string | undefined {
  const summaryIndex = messages.findLastIndex((msg) => msg.role === "compactionSummary");
  if (summaryIndex < 0) return undefined;
  const record = messages[summaryIndex] as {
    id?: unknown;
    firstKeptEntryId?: unknown;
    timestamp?: unknown;
    tokensBefore?: unknown;
    summary?: unknown;
  };
  const raw = JSON.stringify([
    typeof record.id === "string" ? record.id : null,
    typeof record.firstKeptEntryId === "string" ? record.firstKeptEntryId : null,
    typeof record.timestamp === "number" || typeof record.timestamp === "string"
      ? record.timestamp
      : null,
    typeof record.tokensBefore === "number" ? record.tokensBefore : null,
    typeof record.summary === "string" ? record.summary : null,
  ]);
  return createHash("sha256").update(raw).digest("hex");
}

function countMatchingPartsInMessage(msg: AgentMessage, expected: string): number {
  let count = 0;
  for (const part of userTextParts(msg)) {
    if (stripLeadingTimestamp(part) === expected) count++;
  }
  return count;
}

/**
 * Records how many post-compaction text parts (and per-message counts) already carry
 * `target`'s envelope text before `target` is appended, keyed to the raw host compaction
 * boundary so identical prior-turn envelopes never suppress replay (even when surviving
 * across a replaced compactionSummary or when a recall hint toggles on the same summary)
 * while cloned/timestamp-prefixed/merged same-turn copies still deduplicate.
 */
export function captureEnvelopeBaseline(
  messages: readonly AgentMessage[],
  target: AgentMessage,
  rawBoundaryMessages: readonly AgentMessage[] = messages,
): EnvelopePresenceBaseline {
  const expected = userText(target);
  const priorPartCounts = new WeakMap<AgentMessage, number>();
  let priorCount = 0;
  if (expected && hasEnvelope(expected)) {
    const summaryIndex = messages.findLastIndex((msg) => msg.role === "compactionSummary");
    for (let i = summaryIndex + 1; i < messages.length; i++) {
      const msg = messages[i]!;
      const hits = countMatchingPartsInMessage(msg, expected);
      if (hits > 0) {
        priorPartCounts.set(msg, hits);
        priorCount += hits;
      }
    }
  }
  return {
    priorCount,
    priorPartCounts,
    summaryFingerprint: summaryBoundaryFingerprint(rawBoundaryMessages),
  };
}

/**
 * True when `target` is already present in `messages`, either by object identity or as
 * a cloned user message (optionally timestamp-prefixed and/or merged into multi-part
 * content) beyond the count that existed prior to emitting `target`.
 */
export function hasEnvelopeCopy(
  messages: readonly AgentMessage[],
  target: AgentMessage,
  baseline: EnvelopePresenceBaseline,
  rawBoundaryMessages: readonly AgentMessage[] = messages,
): boolean {
  if (messages.includes(target)) return true;
  const expected = userText(target);
  if (!expected || !hasEnvelope(expected)) return false;
  const summaryIndex = messages.findLastIndex((msg) => msg.role === "compactionSummary");
  let total = 0;
  let survivingPrior = 0;
  for (let i = summaryIndex + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    const hits = countMatchingPartsInMessage(msg, expected);
    if (hits > 0) {
      total += hits;
      const recorded = baseline.priorPartCounts.get(msg) ?? 0;
      survivingPrior += Math.min(hits, recorded);
    }
  }
  const currentSummary = summaryBoundaryFingerprint(rawBoundaryMessages);
  const priorCount =
    currentSummary !== baseline.summaryFingerprint ? survivingPrior : baseline.priorCount;
  return total > priorCount;
}

/**
 * Recognizes a host-cloned/timestamp-prefixed/merged `workspaceEnv` envelope without
 * relying on the non-enumerable symbol marker (used only for same-turn dedup, never
 * for stripping history).
 */
export function isClonedWorkspaceEnvMessage(msg: AgentMessage, header: string): boolean {
  if (!header) return false;
  return userTextParts(msg).some((part) => {
    const text = stripLeadingTimestamp(part);
    return text.startsWith(PREFIX + header + "\n") && text.endsWith(SUFFIX);
  });
}

export function hasSameText(msg: AgentMessage, other: AgentMessage) {
  return userText(msg) === userText(other);
}
/** A synthetic envelope this process marked. Quoted tag text is not enough. */
export function isSyntheticEnvelope(msg: object): boolean {
  return (
    isOwnEnvelope(msg as AgentMessage) ||
    isWorkspaceEnvMessage(msg) ||
    isNotesMessage(msg as AgentMessage)
  );
}

/**
 * Drops synthetic turn-context envelopes on explicit cleanup.
 * Same-array when nothing is marked, so a replayed history keeps its identity.
 */
export function stripEnvelopes(messages: AgentMessage[]) {
  if (!messages.some((msg) => isSyntheticEnvelope(msg))) return messages;
  return messages.filter((msg) => !isSyntheticEnvelope(msg));
}

/**
 * Strips synthetic turn-context envelopes only before the latest compactionSummary.
 * Across normal turns (no compaction boundary), prior envelopes stay in place (append-only)
 * so message indices are never rewritten and provider prompt prefix caches remain intact.
 */
export function stripEnvelopesBeforeCompaction(messages: AgentMessage[]): AgentMessage[] {
  const summaryIndex = messages.findLastIndex((msg) => msg.role === "compactionSummary");
  if (summaryIndex <= 0) return messages;
  let hasPriorSynthetic = false;
  for (let i = 0; i < summaryIndex; i++) {
    if (isSyntheticEnvelope(messages[i]!)) {
      hasPriorSynthetic = true;
      break;
    }
  }
  if (!hasPriorSynthetic) return messages;
  const kept: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (i < summaryIndex && isSyntheticEnvelope(messages[i]!)) continue;
    kept.push(messages[i]!);
  }
  return kept;
}

export function buildEnvelope(
  blocks: string[],
  maxChars: number,
  optOut: boolean,
  timestamp = Date.now(),
): { message: AgentMessage; truncated: boolean } | undefined {
  let body = blocks
    .map((value) => value.trim())
    .filter(Boolean)
    .join("\n\n");
  if (!body || maxChars < MIN_ENVELOPE_CHARS) return;
  const limit = maxChars - ENVELOPE_OVERHEAD;
  const truncated = body.length > limit;
  if (truncated) {
    let end = limit - TRUNCATED.length;
    const last = body.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    body = body.slice(0, end) + TRUNCATED;
  }
  const message: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: PREFIX + body + SUFFIX }],
    timestamp,
    ...(optOut ? { cacheCheckpoint: false } : {}),
  };
  built.add(message);
  return { message, truncated };
}

export function contentBlockChars(block: unknown): number {
  if (!block || typeof block !== "object") return 0;
  const b = block as { type?: unknown; text?: unknown };
  if (b.type === "text" && typeof b.text === "string") return b.text.length;
  if (b.type === "image") return 0;
  return JSON.stringify(block).length;
}

export function messageTextChars(msg: AgentMessage): number {
  // Count structured tool arguments/results as well as text. Image bytes are not text tokens.
  if (!("content" in msg)) {
    return "summary" in msg && typeof msg.summary === "string" ? msg.summary.length : 0;
  }
  if (typeof msg.content === "string") return msg.content.length;
  if (!Array.isArray(msg.content)) return 0;
  let chars = 0;
  for (const block of msg.content) chars += contentBlockChars(block);
  return chars;
}

export function estimateTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  for (const msg of messages) chars += messageTextChars(msg);
  return Math.ceil(chars / 4);
}
