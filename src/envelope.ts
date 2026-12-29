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
export function hasSameText(msg: AgentMessage, other: AgentMessage) {
  return userText(msg) === userText(other);
}
export function stripEnvelopes(messages: AgentMessage[]) {
  return messages.filter((msg) => !isEnvelopeMessage(msg));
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

export function estimateTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    // Count structured tool arguments/results as well as text. Image bytes are not text tokens.
    if (!("content" in msg)) {
      if ("summary" in msg && typeof msg.summary === "string") chars += msg.summary.length;
      continue;
    }
    if (typeof msg.content === "string") chars += msg.content.length;
    else if (Array.isArray(msg.content))
      for (const block of msg.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type !== "image") chars += JSON.stringify(block).length;
      }
  }
  return Math.ceil(chars / 4);
}
