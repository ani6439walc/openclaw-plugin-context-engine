import { createHash } from "node:crypto";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";

export const TURN_CONTEXT_REGISTRY_SYMBOL = Symbol.for("openclaw.turnContextContributors.v1");

/**
 * Subset of PluginHookAgentContext reliably delivered by OpenClaw 2026.12.1's
 * before_model_resolve (buildModelResolveContext + identity). Note: inputProvenance,
 * memoryAudience, assertMemoryAudienceCurrent, sandboxed, and trace are NOT
 * populated by buildModelResolveContext on gateway paths and remain optional.
 */
export interface TurnContextRunMetadata {
  runId?: string;
  jobId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  trigger?: string;
  channel?: string;
  chatId?: string;
  channelId?: string;
  messageProvider?: string;
  accountId?: string;
  senderId?: string;
  capturedAtMs: number;
}

export interface TurnContextRequest {
  /** A contributor requiring all-or-nothing insertion must check this capability. */
  supportsAtomicContext?: boolean;
  /** Monotonic per-assemble invocation ID for logging and correlation. */
  assemblyId: string;
  sessionId: string;
  sessionKey?: string;
  /** Derived agentId (from captured before_model_resolve ctx or parsed from sessionKey). */
  agentId?: string;
  /** Current user prompt text supplied to assemble(). */
  prompt: string;
  /** Read-only view of prior sanitized history messages (does NOT include current user turn). */
  messages: readonly AgentMessage[];
  /** Remaining history token budget from OpenClaw host. */
  tokenBudget?: number;
  availableTools?: ReadonlySet<string>;
  citationsMode?: string;
  modelId?: string;
  modelProviderId?: string;
  workspaceDir?: string;
  /** Metadata captured from before_model_resolve when available (undefined if modelSelectionLocked). */
  run?: TurnContextRunMetadata;
  /** Per-contributor deadline + CE disposal AbortSignal. */
  signal: AbortSignal;
  /** Effective wall-clock budget in ms allocated to this contributor. */
  budgetMs: number;
}

export interface TurnContextContribution {
  /** Offer the entire trimmed result only after ordinary blocks, or omit it. */
  atomic?: boolean;
  /**
   * Ephemeral turn-only context text (e.g. `<hindsight_memory_plugin>...</hindsight_memory_plugin>`
   * or `<skill_harness_plugin>...</skill_harness_plugin>`). Injected ONLY into the current turn's
   * ephemeral synthetic user message — never persisted to canonical transcript or modelPromptProjection.
   */
  ephemeralContext?: string;
  /** Optional contributor-reported telemetry for CE summary logging. */
  telemetry?: {
    status: "injected" | "skipped" | "timeout" | "error";
    reason?: string;
    durationMs?: number;
    chars?: number;
    itemsCount?: number;
  };
}

export interface TurnContextContributor {
  /** Stable unique ID (e.g., "hindsight-memory", "skill-harness"). */
  readonly id: string;
  /** Lower renders first in deterministic output order (10 = hindsight-memory, 20 = skill-harness). */
  readonly priority: number;
  readonly label?: string;
  /** Prepare turn-scoped context. Must honor `request.signal` and never mutate `request.messages`. */
  prepareTurnContext(
    request: TurnContextRequest,
  ): Promise<TurnContextContribution | null | undefined>;
}

export interface TurnContextAttemptRecord {
  assemblyId: string;
  attemptedAtMs: number;
  status: "injected" | "skipped" | "timeout" | "error";
  /** Prompt SHA-256 prefix (16 hex chars) to disambiguate turns when runId is absent. */
  promptHash: string;
}

export interface TurnContextRegistryV1 {
  readonly version: 1;
  /**
   * Register a contributor for its ID. The returned callback idempotently
   * removes this registration, revealing the previous one if it is still active.
   */
  register(contributor: TurnContextContributor): () => void;
  /** Latest active registration per ID, sorted by `(priority asc, id asc)`. */
  list(): readonly TurnContextContributor[];
  /** Records that CE attempted `contributorId` for this turn (including skip/timeout/error). */
  markAttempted(params: {
    contributorId: string;
    runId?: string;
    sessionId: string;
    /** Retained for cross-plugin (e.g. hindsight-memory) v1 interface compatibility. */
    sessionKey?: string;
    record: TurnContextAttemptRecord;
  }): void;
  /**
   * Checks whether CE already attempted `contributorId` for this turn.
   * Primary match: `(contributorId, runId)` when `runId` is present.
   * Fallback match (no `runId`, e.g. modelSelectionLocked): `(contributorId, sessionId, promptHash)` within a 60s window.
   */
  wasAttempted(params: {
    contributorId: string;
    runId?: string;
    sessionId?: string;
    /** Retained for cross-plugin (e.g. hindsight-memory) v1 interface compatibility. */
    sessionKey?: string;
    promptHash?: string;
  }): TurnContextAttemptRecord | undefined;
  /** Removes attempt records for a settled run/session. */
  clearAttempts(params: { runId?: string; sessionId?: string }): void;
}

const MAX_ATTEMPTS = 512;
const ATTEMPT_TTL_MS = 300_000;
const FALLBACK_WINDOW_MS = 60_000;

export function hashTurnPrompt(prompt: string): string {
  return createHash("sha256").update(prompt.trim()).digest("hex").slice(0, 16);
}

function isRegistry(value: unknown): value is TurnContextRegistryV1 {
  const candidate = value as Partial<TurnContextRegistryV1> | null;
  return (
    candidate?.version === 1 &&
    typeof candidate.register === "function" &&
    typeof candidate.list === "function" &&
    typeof candidate.markAttempted === "function" &&
    typeof candidate.wasAttempted === "function" &&
    typeof candidate.clearAttempts === "function"
  );
}

export function getOrCreateTurnContextRegistry(): TurnContextRegistryV1 {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[TURN_CONTEXT_REGISTRY_SYMBOL];
  if (isRegistry(existing)) return existing;

  let generation = 0;
  const registrations = new Map<string, { token: number; contributor: TurnContextContributor }[]>();
  type Attempt = Parameters<TurnContextRegistryV1["markAttempted"]>[0];
  let attempts: Attempt[] = [];
  const prune = (now: number) => {
    attempts = attempts.filter(({ record }) => now - record.attemptedAtMs < ATTEMPT_TTL_MS);
  };
  const registry: TurnContextRegistryV1 = {
    version: 1,
    register(contributor) {
      const token = ++generation;
      const { id } = contributor;
      const stack = registrations.get(id) ?? [];
      stack.push({ token, contributor });
      registrations.set(id, stack);
      return () => {
        const currentStack = registrations.get(id);
        if (!currentStack) return;
        const index = currentStack.findIndex((entry) => entry.token === token);
        if (index === -1) return;
        currentStack.splice(index, 1);
        if (currentStack.length === 0) registrations.delete(id);
      };
    },
    list() {
      return Array.from(
        registrations.values(),
        (stack) => stack[stack.length - 1]!.contributor,
      ).sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    markAttempted(attempt) {
      prune(Date.now());
      attempts.push(attempt);
      if (attempts.length > MAX_ATTEMPTS) attempts.shift();
    },
    wasAttempted({ contributorId, runId, sessionId, promptHash }) {
      const now = Date.now();
      prune(now);
      let fallback: TurnContextAttemptRecord | undefined;
      for (let index = attempts.length - 1; index >= 0; index--) {
        const entry = attempts[index];
        if (entry.contributorId !== contributorId) continue;
        if (runId && entry.runId === runId) return entry.record;
        // A locked model can omit runId at assemble even if the later hook has one.
        if (
          !fallback &&
          (!runId || !entry.runId) &&
          sessionId === entry.sessionId &&
          promptHash === entry.record.promptHash &&
          now - entry.record.attemptedAtMs < FALLBACK_WINDOW_MS
        )
          fallback = entry.record;
      }
      return fallback;
    },
    clearAttempts({ runId, sessionId }) {
      if (runId) attempts = attempts.filter((entry) => entry.runId !== runId);
      else if (sessionId) attempts = attempts.filter((entry) => entry.sessionId !== sessionId);
    },
  };
  host[TURN_CONTEXT_REGISTRY_SYMBOL] = registry;
  return registry;
}
