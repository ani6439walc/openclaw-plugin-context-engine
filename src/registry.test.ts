import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TURN_CONTEXT_REGISTRY_SYMBOL,
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  type TurnContextContributor,
  type TurnContextAttemptRecord,
} from "./registry.js";

const host = globalThis as Record<PropertyKey, unknown>;
const original = Object.getOwnPropertyDescriptor(host, TURN_CONTEXT_REGISTRY_SYMBOL);
beforeEach(() => {
  delete host[TURN_CONTEXT_REGISTRY_SYMBOL];
});
afterEach(() => {
  if (original) Object.defineProperty(host, TURN_CONTEXT_REGISTRY_SYMBOL, original);
  else delete host[TURN_CONTEXT_REGISTRY_SYMBOL];
  vi.useRealTimers();
});
const make = (id: string, priority: number): TurnContextContributor => ({
  id,
  priority,
  async prepareTurnContext() {
    return null;
  },
});
function record(id: string): TurnContextAttemptRecord {
  return {
    assemblyId: id,
    status: "skipped",
    attemptedAtMs: Date.now(),
    promptHash: hashTurnPrompt("ask"),
  };
}

describe("turn context registry v1", () => {
  it("uses the process-wide symbol and respects an earlier compatible implementation", () => {
    expect(TURN_CONTEXT_REGISTRY_SYMBOL).toBe(Symbol.for("openclaw.turnContextContributors.v1"));
    const other = {
      version: 1,
      register: vi.fn(),
      list: vi.fn(),
      markAttempted: vi.fn(),
      wasAttempted: vi.fn(),
      clearAttempts: vi.fn(),
    };
    host[TURN_CONTEXT_REGISTRY_SYMBOL] = other;
    expect(getOrCreateTurnContextRegistry()).toBe(other);
    host[TURN_CONTEXT_REGISTRY_SYMBOL] = { ...other, markAttempted: undefined };
    const own = getOrCreateTurnContextRegistry();
    const entry = make("first", 10);
    own.register(entry);
    expect(getOrCreateTurnContextRegistry()).toBe(own);
    expect(own.list()).toEqual([entry]);
  });
  it("sorts snapshots by priority and ID, and only unregisters its own generation", () => {
    const registry = getOrCreateTurnContextRegistry();
    const first = make("a", 20);
    const last = make("z", 20);
    const early = make("x", 10);
    registry.register(last);
    const stale = registry.register(first);
    registry.register(early);
    const snapshot = registry.list();
    const replacement = make("a", 30);
    const remove = registry.register(replacement);
    stale();
    expect(snapshot).toEqual([early, first, last]);
    expect(registry.list()).toEqual([early, last, replacement]);
    remove();
    remove();
    expect(registry.list()).toEqual([early, last]);
  });
  it("hashes trimmed UTF-8 prompt bytes as the leading SHA-256 hex digits", () => {
    expect(hashTurnPrompt("  abc\n")).toBe("ba7816bf8f01cfea");
    expect(hashTurnPrompt("a b")).not.toBe(hashTurnPrompt("a  b"));
  });
  it("prioritizes run identity, scopes fallback by session and contributor, and expires both windows", () => {
    vi.useFakeTimers();
    const registry = getOrCreateTurnContextRegistry();
    const key = {
      contributorId: "one",
      sessionId: "s",
      promptHash: hashTurnPrompt("ask"),
    };
    const byRun = record("r1"),
      noRun = record("r2");
    registry.markAttempted({ ...key, runId: "r", record: byRun });
    expect(registry.wasAttempted({ ...key, runId: "next" })).toBeUndefined();
    registry.markAttempted({ ...key, record: noRun });
    expect(registry.wasAttempted({ contributorId: "one", runId: "r" })).toEqual(byRun);
    expect(registry.wasAttempted({ ...key, runId: "r" })).toEqual(byRun);
    expect(registry.wasAttempted(key)).toEqual(noRun);
    expect(registry.wasAttempted({ ...key, runId: "new" })).toEqual(noRun);
    for (const override of [
      { sessionId: "other" },
      { contributorId: "other" },
      { promptHash: "other" },
    ])
      expect(registry.wasAttempted({ ...key, ...override })).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(registry.wasAttempted(key)).toBeUndefined();
    expect(registry.wasAttempted({ ...key, runId: "r" })).toEqual(byRun);
    vi.advanceTimersByTime(240_000);
    expect(registry.wasAttempted({ ...key, runId: "r" })).toBeUndefined();
  });
  it("evicts the oldest of 513 attempts and clears only the settled run or session", () => {
    const registry = getOrCreateTurnContextRegistry();
    const key = { contributorId: "one", sessionId: "s" };
    for (let index = 0; index < 513; index++) {
      const runId = String(index);
      registry.markAttempted({ ...key, runId, record: record(runId) });
    }
    const find = (runId: string) => registry.wasAttempted({ ...key, runId });
    expect(find("0")).toBeUndefined();
    expect(find("1")).toBeDefined();
    registry.clearAttempts({ ...key, runId: "1" });
    expect(find("1")).toBeUndefined();
    expect(find("512")).toBeDefined();
    registry.markAttempted({
      ...key,
      sessionId: "other",
      runId: "other",
      record: record("other"),
    });
    registry.clearAttempts(key);
    expect(find("512")).toBeUndefined();
    expect(find("other")).toBeDefined();
  });
});
