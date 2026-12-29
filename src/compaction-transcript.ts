import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { loadTranscriptEvents } from "openclaw/plugin-sdk/session-store-runtime";
import { record, isToolCall, type Fields } from "./compaction-projection.js";
import type { CompactionStateV1 } from "./compaction-state.js";

export interface ActiveMessage {
  entryId: string;
  message: AgentMessage;
}
// OpenClaw 2026.12.1 canonical entry types. Opaque records may link parents but never move the leaf.
const canonicalTypes = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "compaction",
  "reset",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
]);
export function reconstructWindow(events: readonly unknown[]) {
  const byId = new Map<string, { entry: Fields; parent: string | null }>();
  let leaf: string | null = null;
  let appendParent: string | null = null;
  let resetBranch: Set<string> | undefined;
  for (const entry of events) {
    if (!record(entry) || entry.type === "session" || typeof entry.id !== "string") continue;
    if (entry.type === "leaf") {
      if (
        entry.targetId !== null &&
        (typeof entry.targetId !== "string" || !byId.has(entry.targetId))
      )
        throw new Error("Unknown transcript leaf");
      const outsideReset =
        resetBranch && (entry.targetId === null || !resetBranch.has(entry.targetId));
      leaf = outsideReset ? leaf : entry.targetId;
      appendParent = outsideReset
        ? leaf
        : typeof entry.appendParentId === "string"
          ? entry.appendParentId
          : entry.appendParentId === null
            ? null
            : leaf;
      byId.set(entry.id, { entry, parent: leaf });
    } else {
      let parent =
        typeof entry.parentId === "string" ? entry.parentId : entry.parentId === null ? null : leaf;
      const advances = canonicalTypes.has(String(entry.type)) && entry.appendMode !== "side";
      if (
        advances &&
        ((resetBranch && (!parent || !resetBranch.has(parent))) ||
          (parent !== null && !byId.has(parent)) ||
          parent === appendParent)
      )
        parent = leaf;
      byId.set(entry.id, { entry, parent });
      if (entry.type === "reset") resetBranch = new Set([entry.id]);
      else if (parent && resetBranch?.has(parent)) resetBranch.add(entry.id);
      appendParent = entry.id;
      if (advances) leaf = entry.id;
    }
  }
  const path: Fields[] = [];
  const seen = new Set<string>();
  while (leaf !== null) {
    const node = byId.get(leaf);
    if (!node || seen.has(leaf)) throw new Error("Invalid transcript branch");
    seen.add(leaf);
    if (node.entry.type !== "leaf") path.push(node.entry);
    leaf = node.parent;
  }
  path.reverse();
  const last = path.findLastIndex((e) => e.type === "reset" || e.type === "compaction");
  const boundary = path[last];
  const kept = boundary?.firstKeptEntryId
    ? path.findIndex((e) => e.id === boundary.firstKeptEntryId)
    : -1;
  const start = kept >= 0 && kept < last ? kept : last + 1;
  const messages: ActiveMessage[] = [];
  for (const e of path.slice(start)) {
    if (
      e.type === "message" &&
      record(e.message) &&
      typeof e.message.role === "string" &&
      e.message.excludeFromContext !== true &&
      e.excludeFromContext !== true
    )
      messages.push({ entryId: e.id as string, message: e.message as AgentMessage });
  }
  const compactionSummary =
    boundary?.type === "compaction" && typeof boundary.summary === "string"
      ? boundary.summary
      : undefined;
  const compactionSummaryTokens =
    compactionSummary !== undefined ? Math.ceil(compactionSummary.length / 4) : 0;
  return { messages, compactionSummary, compactionSummaryTokens };
}
export async function readWindow(
  params: Parameters<typeof loadTranscriptEvents>[0],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const events = await loadTranscriptEvents(params);
  signal?.throwIfAborted();
  return reconstructWindow(events);
}

export function refreshAnchors(
  state: CompactionStateV1,
  messages: ActiveMessage[],
): CompactionStateV1 {
  const refreshed: CompactionStateV1 = {
    ...state,
    prunedToolResults: Object.create(null),
    prunedToolCalls: Object.create(null),
  };
  for (const { entryId, message } of messages) {
    const m = message as unknown as Fields;
    if (
      (m.role === "toolResult" || m.role === "tool") &&
      typeof m.toolCallId === "string" &&
      Object.hasOwn(state.prunedToolResults, m.toolCallId)
    )
      refreshed.prunedToolResults[m.toolCallId] = {
        ...state.prunedToolResults[m.toolCallId],
        entryId,
      };
    if (m.role === "assistant" && Array.isArray(m.content))
      for (const b of m.content)
        if (isToolCall(b) && Object.hasOwn(state.prunedToolCalls, b.id))
          refreshed.prunedToolCalls[b.id] = { ...state.prunedToolCalls[b.id], entryId };
  }
  if (!messages.some((m) => m.entryId === state.boundaryEntryId))
    refreshed.boundaryEntryId = messages.at(-1)?.entryId ?? "";
  return refreshed;
}
