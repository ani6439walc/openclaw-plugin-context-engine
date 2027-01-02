import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { delegateCompactionToRuntime, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import plugin from "./index.js";
import { UnifiedContextEngine } from "./engine.js";
import {
  TURN_CONTEXT_REGISTRY_SYMBOL,
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  type TurnContextRequest,
} from "./registry.js";

const globalRegistry = globalThis as Record<PropertyKey, unknown>;
beforeEach(() => {
  delete globalRegistry[TURN_CONTEXT_REGISTRY_SYMBOL];
});
afterEach(() => {
  delete globalRegistry[TURN_CONTEXT_REGISTRY_SYMBOL];
  vi.useRealTimers();
});
const identity = { sessionId: "s", sessionKey: "agent:example:main" };
const params = { ...identity, prompt: "ask", messages: [] };
function setup(
  config: Record<string, unknown> = {},
  receipts = new Map<string, boolean>(),
  hostConfig = {},
) {
  const hooks = new Map<string, (...args: any[]) => unknown>();
  const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  const emitAgentEvent = vi.fn();
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: () => ({
          lookup: async () => undefined,
          registerIfAbsent: async (key: string, value: boolean) => {
            if (receipts.has(key)) return false;
            receipts.set(key, value);
            return true;
          },
        }),
      },
    },
    logger,
    pluginConfig: config,
    config: hostConfig,
    registerContextEngine: (id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      expect(id).toBe("context-engine");
      engine = factory({ workspaceDir: "/factory" });
    },
    on: (id: string, fn: () => void) => hooks.set(id, fn),
    lifecycle: { onDispose: (fn: () => void) => hooks.set("dispose", fn) },
    agent: {
      events: {
        emitAgentEvent,
        registerAgentEventSubscription: (sub: {
          streams: string[];
          phases: string[];
          handle: () => void;
        }) => {
          expect(sub.streams).toEqual(["lifecycle"]);
          expect(sub.phases).toEqual(["end", "error"]);
          hooks.set("lifecycle", sub.handle);
        },
      },
    },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  const registry = getOrCreateTurnContextRegistry();
  function add(id: string, fn: (r: TurnContextRequest) => Promise<any>, priority = 10) {
    registry.register({ id, priority, prepareTurnContext: fn });
  }
  function hook(name: string, ...args: unknown[]) {
    return hooks.get(name)!(...args);
  }
  function capture(runId = "r1", extra = {}) {
    return hook("before_model_resolve", { prompt: "ask" }, { ...identity, runId, ...extra });
  }
  function attempt(contributorId: string, runId?: string) {
    return registry.wasAttempted({
      contributorId,
      runId,
      sessionId: "s",
      promptHash: hashTurnPrompt("ask"),
    });
  }
  return { engine, add, hook, capture, attempt, logger, emitAgentEvent };
}

it("keeps the runtime contract and omits any projection of host parameters", async () => {
  const { engine } = setup();
  expect(engine.info.id).toBe("context-engine");
  expect(engine.info.ownsCompaction).toBe(false);
  expect(engine.info).not.toHaveProperty("acceptedHostParams");
  expect(engine.compact).toBe(delegateCompactionToRuntime);
  expect(await engine.ingest()).toEqual({ ingested: false });
});
it("preserves captures on failover and ignores stale terminal events", async () => {
  const { engine, add, capture, hook, attempt } = setup();
  const received: TurnContextRequest[] = [];
  add("a", async (request) => {
    received.push(request);
    return null;
  });
  expect(
    capture("r1", { senderId: "sender", workspaceDir: "/captured", trigger: "user" }),
  ).toBeUndefined();
  await engine.assemble(params);
  hook("agent_end", { success: false }, { ...identity, runId: "r1" });
  expect(attempt("a", "r1")).toBeDefined();
  // Same prompt hits intra-turn memo; a distinct prompt under the same run still sees r1 capture.
  await engine.assemble({ ...params, prompt: "ask-failover" });
  expect(received.map((r) => [r.run?.runId, r.run?.senderId, r.workspaceDir])).toEqual([
    ["r1", "sender", "/captured"],
    ["r1", "sender", "/captured"],
  ]);
  capture("r2");
  hook("agent_end", { success: true }, { ...identity, runId: "r1" });
  hook("agent_end", { success: true }, identity);
  await engine.assemble(params);
  expect(received.at(-1)?.run?.runId).toBe("r2");
  hook("agent_end", { success: true }, { ...identity, runId: "r2" });
  expect(attempt("a", "r2")).toBeUndefined();
  await engine.assemble(params);
  expect(received.at(-1)?.run).toBeUndefined();
  expect(received.at(-1)).toMatchObject({ agentId: "example", workspaceDir: "/factory" });
  expect(attempt("a", "locked-run")?.status).toBe("skipped");
});

it.each(["end", "error"])("cleans only execution-settled lifecycle %s", async (phase) => {
  const { engine, add, capture, hook, attempt } = setup();
  add("a", async () => null);
  capture();
  await engine.assemble(params);
  for (const event of [
    { stream: "other", data: { phase, executionSettled: true } },
    { stream: "lifecycle", data: { phase: "start", executionSettled: true } },
    { stream: "lifecycle", data: { phase, executionSettled: false } },
  ]) {
    hook("lifecycle", { runId: "r1", ...event });
    expect(attempt("a", "r1")).toBeDefined();
  }
  hook("lifecycle", { runId: "r1", stream: "lifecycle", data: { phase, executionSettled: true } });
  expect(attempt("a", "r1")).toBeUndefined();
});
it.each(["session_end", "dispose", "gateway_stop"])(
  "cleans captures, attempts and aborts in-flight work on %s",
  async (end) => {
    const { engine, add, capture, hook, attempt } = setup();
    add("a", async () => null);
    capture();
    await engine.assemble(params);
    let signal: AbortSignal | undefined;
    add("pending", async (r) => {
      signal = r.signal;
      return new Promise(() => {});
    });
    const pending = engine.assemble({ ...params, prompt: "ask-pending" });
    hook(end, identity);
    expect(signal?.aborted).toBe(true);
    expect((await pending).messages).toEqual([]);
    expect(attempt("a", "r1")).toBeUndefined();
    expect(attempt("pending", "r1")).toBeUndefined();
  },
);
it.each([
  "",
  "  ",
  "[Subagent Context]",
  "[Internal task completion event]",
  "[Inter-session message]",
  "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
  "Continue the OpenClaw runtime event.",
])("retains hook provenance authority for %j", async (prompt) => {
  const { engine, add, attempt } = setup();
  const fn = vi.fn();
  add("a", fn);
  expect((await engine.assemble({ ...params, prompt })).messages).toEqual([]);
  expect(fn).not.toHaveBeenCalled();
  expect(
    getOrCreateTurnContextRegistry().wasAttempted({
      contributorId: "a",
      sessionId: "s",
      promptHash: hashTurnPrompt(prompt),
    }),
  ).toBeUndefined();
});
it("marks every registered contributor as skipped on memory flush", async () => {
  const { engine, add, capture, attempt } = setup({ disabledContributors: ["off"] });
  const fn = vi.fn();
  add("a", fn);
  add("off", fn);
  capture("r1", { trigger: "memory" });
  await engine.assemble(params);
  expect(fn).not.toHaveBeenCalled();
  for (const id of ["a", "off"]) expect(attempt(id, "r1")?.status).toBe("skipped");
});
it("passes the original history through verbatim when disabled", async () => {
  const { engine, add, attempt } = setup({ enabled: false });
  const fn = vi.fn();
  add("a", fn);
  expect((await engine.assemble(params)).messages).toBe(params.messages);
  expect(fn).not.toHaveBeenCalled();
  expect(attempt("a")).toBeUndefined();
});
it("marks tight budgets and skips disabled contributors", async () => {
  const { engine, add, attempt, logger } = setup({ disabledContributors: ["off"] });
  const fn = vi.fn();
  add("off", fn);
  add("a", fn);
  await engine.assemble({ ...params, tokenBudget: 511 });
  expect(fn).not.toHaveBeenCalled();
  expect(attempt("a")?.status).toBe("skipped");
  expect(attempt("off")).toBeUndefined();
  expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("skipped_budget_tight"));
});
it("isolates error, skip and timeout, forwards overrides, clamps total and emits safe telemetry", async () => {
  const { engine, add, attempt, capture, logger, emitAgentEvent } = setup({
    contributorTimeoutMs: 500,
    totalTimeoutMs: 650,
    contributorTimeouts: { hang: 9000 },
    debugPerfTiming: true,
  });
  const budgets: number[] = [];
  let signal: AbortSignal | undefined;
  add("hang", async (r) => {
    signal = r.signal;
    budgets.push(r.budgetMs);
    return new Promise(() => {});
  });
  add("broken", async () => {
    throw new Error("sensitive");
  });
  add("empty", async () => null);
  add("fast", async (r) => {
    budgets.push(r.budgetMs);
    return { ephemeralContext: "private evidence" };
  });
  capture();
  const output = await engine.assemble(params);
  expect(JSON.stringify(output.messages)).toContain("private evidence");
  expect(signal?.aborted).toBe(true);
  expect(budgets).toContain(500);
  expect(Math.max(...budgets)).toBeGreaterThan(600);
  expect(Math.max(...budgets)).toBeLessThanOrEqual(650);
  for (const [id, status] of [
    ["hang", "timeout"],
    ["broken", "error"],
    ["empty", "skipped"],
    ["fast", "injected"],
  ])
    expect(attempt(id, "r1")?.status).toBe(status);
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.debug).toHaveBeenCalled();
  expect(emitAgentEvent).toHaveBeenCalledWith(
    expect.objectContaining({ stream: "plugin:context-engine", runId: "r1" }),
  );
  expect(JSON.stringify(emitAgentEvent.mock.calls)).not.toMatch(/private evidence|sensitive/);
});
it("runs both 120ms contributors concurrently across the two-turn hook sequence", async () => {
  const { engine, add, capture, hook, attempt } = setup();
  const calls: string[] = [];
  for (const [id, priority] of [
    ["hindsight-memory", 10],
    ["skill-harness", 20],
  ] as const) {
    add(
      id,
      async (r) => {
        calls.push(id);
        await delay(120);
        return { ephemeralContext: id + " for " + r.prompt };
      },
      priority,
    );
  }
  const canonical: { role: "user"; content: string; timestamp: number }[] = [];
  for (const n of [1, 2]) {
    const prompt = "question " + n,
      runId = "r" + n;
    capture(runId);
    const start = performance.now();
    const result = await engine.assemble({ ...params, prompt, messages: canonical });
    const duration = performance.now() - start;
    expect(duration).toBeLessThan(190);
    const rendered = JSON.stringify(result.messages.at(-1));
    expect(rendered.indexOf("hindsight-memory")).toBeLessThan(rendered.indexOf("skill-harness"));
    expect(rendered).toContain(prompt);
    if (n === 2) expect(rendered).not.toContain("question 1");
    // The two simulated legacy hooks use the shared ledger just like the integrations.
    const hookStart = performance.now();
    const memoryHook = attempt("hindsight-memory", runId) ? undefined : "duplicate recall";
    const skillsHook = attempt("skill-harness", runId)
      ? { appendSystemContext: "static working set" }
      : { prependContext: "duplicate routing" };
    const hookTime = performance.now() - hookStart;
    expect(hookTime).toBeLessThan(1);
    expect(memoryHook).toBeUndefined();
    expect(skillsHook).toEqual({ appendSystemContext: "static working set" });
    canonical.push({ role: "user", content: prompt, timestamp: n });
    expect(result.messages).toHaveLength(n);
    hook("agent_end", { success: true }, { ...identity, runId });
    expect(JSON.stringify(canonical)).not.toMatch(/openclaw_turn_context|modelPromptProjection/);
  }
  expect(calls).toHaveLength(4);
});

it("acknowledges an advancement key exactly once, even across engine instances", async () => {
  const receipts = new Map<string, boolean>();
  const first = setup({}, receipts).engine;
  const next = setup({}, receipts).engine;
  const key = { advancementKey: "host-private-key" };
  const concurrent = await Promise.all([first.commitTurn(key), next.commitTurn(key)]);
  expect(concurrent.map((r) => r.status).sort()).toEqual(["committed", "duplicate"]);
  expect(await next.commitTurn(key)).toEqual({ status: "duplicate" });
  expect([...receipts]).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/), true]]);
});
it("forwards the SDK model, provider and tool parameters on a locked-model turn", async () => {
  const { engine, add } = setup();
  const spy = vi.fn(async (_request: TurnContextRequest) => null);
  add("a", spy);
  const runtimeSettings = { model: { provider: "fixture" } } as NonNullable<
    Parameters<typeof engine.assemble>[0]["runtimeSettings"]
  >;
  const tools = new Set(["echo"]);
  await engine.assemble({
    ...params,
    model: "mock",
    runtimeSettings,
    availableTools: tools,
    citationsMode: "auto",
  });
  expect(spy).toHaveBeenCalledWith(
    expect.objectContaining({
      modelId: "mock",
      modelProviderId: "fixture",
      availableTools: tools,
      citationsMode: "auto",
      workspaceDir: "/factory",
      agentId: "example",
      run: undefined,
    }),
  );
});
it("limits the wrapper to available history headroom and records skipped if it cannot fit", async () => {
  const { engine, add, attempt, logger } = setup({ minHeadroomTokens: 0, maxInjectedChars: 2000 });
  const fn = vi.fn(async () => ({ ephemeralContext: "文".repeat(5000) }));
  add("big", fn);
  await engine.assemble({ ...params, tokenBudget: 1 });
  expect(attempt("big")?.status).toBe("skipped");
  expect(fn).not.toHaveBeenCalled();
  const result = await engine.assemble({ ...params, tokenBudget: 250 });
  expect(result.estimatedTokens).toBeLessThanOrEqual(250);
  expect(JSON.stringify(result.messages)).toContain("[truncated]");
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("truncated"));
});

it.each([
  [false, "cache-ttl", undefined, false],
  [true, "off", undefined, false],
  [true, "cache-ttl", false, false],
  [true, "cache-ttl", true, true],
  [true, "cache-ttl", undefined, true],
])("warns only for enabled hard clear conflicts", (enabled, mode, hardClear, warn) => {
  const { logger, engine } = setup({ compaction: { enabled } }, undefined, {
    agents: {
      defaults: {
        contextPruning: { mode, hardClear: { enabled: hardClear } },
        compaction: { midTurnPrecheck: { enabled: true } },
      },
    },
  });
  expect(engine.info.ownsCompaction).toBe(enabled);
  expect(logger.warn).toHaveBeenCalledTimes(warn ? 1 : 0);
});
it("keeps the exact envelope in both loop placements, and reuses it on overflow", async () => {
  const { engine, add, capture, hook } = setup({ compaction: { enabled: true } });
  capture();
  const contributor = vi.fn(async () => ({ ephemeralContext: "memoized" }));
  add("memo", contributor);
  const initial = await engine.assemble(params);
  const envelope = initial.messages[0];
  expect(envelope).toBeDefined();
  const tool = { role: "toolResult", toolCallId: "c", content: [] } as any;
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c" }] } as any;
  for (const messages of [[envelope], [envelope, call, tool]]) {
    const loop = await engine.assemble({
      ...params,
      prompt: messages.length === 1 ? "ask" : undefined,
      messages,
    });
    expect(loop.messages).toEqual(messages);
    expect(loop.messages[0]).toBe(envelope);
  }
  for (const tail of [tool, call])
    expect((await engine.assemble({ ...params, messages: [tail] })).messages).toEqual([tail]);
  expect((await engine.assemble({ ...params, tokenBudget: 1 })).messages).toEqual([]);
  expect((await engine.assemble(params)).messages[0]).toBe(envelope);
  expect(contributor).toHaveBeenCalledTimes(1);
  hook("agent_end", { success: true }, { ...identity, runId: "r1" });
  await engine.assemble(params);
  expect(contributor).toHaveBeenCalledTimes(2);
});

it("expires a fallback memo after 60 seconds and clears it on successful agent end without a run ID", async () => {
  vi.useFakeTimers();
  const { engine, add, hook } = setup({ compaction: { enabled: true } });
  const prepare = vi.fn(async () => null);
  add("empty", prepare);
  await engine.assemble(params);
  await engine.assemble(params);
  expect(prepare).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60_000);
  await engine.assemble(params);
  expect(prepare).toHaveBeenCalledTimes(2);
  hook("agent_end", { success: true }, identity);
  await engine.assemble(params);
  expect(prepare).toHaveBeenCalledTimes(3);
});

it("memoizes and reuses the exact envelope even when compaction.enabled is false", async () => {
  const { engine, add, capture, hook } = setup({ compaction: { enabled: false } });
  expect(engine.info.ownsCompaction).toBe(false);
  capture("r-default");
  const contributor = vi.fn(async () => ({ ephemeralContext: "memoized-default" }));
  add("memo", contributor);
  const first = await engine.assemble(params);
  const envelope = first.messages[0];
  expect(envelope).toBeDefined();
  const retry = await engine.assemble(params);
  expect(retry.messages[0]).toBe(envelope);
  const toolLoop = await engine.assemble({ ...params, prompt: undefined, messages: [envelope] });
  expect(toolLoop.messages).toEqual([envelope]);
  expect(toolLoop.messages[0]).toBe(envelope);
  expect(contributor).toHaveBeenCalledTimes(1);
  hook("agent_end", { success: true }, { ...identity, runId: "r-default" });
  await engine.assemble(params);
  expect(contributor).toHaveBeenCalledTimes(2);
});

it("slides no-runId memo expiry across active tool loops and enforces the 300s hard cap", async () => {
  vi.useFakeTimers();
  const { engine, add } = setup();
  const prepare = vi.fn(async () => ({ ephemeralContext: "sliding" }));
  add("slide", prepare);
  const first = await engine.assemble(params);
  const envelope = first.messages[0];
  expect(prepare).toHaveBeenCalledTimes(1);
  // Continuous hits every 20s across 100s (> 60s idle limit) keep reusing the exact envelope.
  for (let i = 0; i < 5; i++) {
    vi.advanceTimersByTime(20_000);
    const hit = await engine.assemble({ ...params, prompt: undefined, messages: [] });
    expect(hit.messages[0]).toBe(envelope);
  }
  expect(prepare).toHaveBeenCalledTimes(1);
  // Continue sliding up to 280s (still < 300s hard cap).
  for (let i = 0; i < 9; i++) {
    vi.advanceTimersByTime(20_000);
    const hit = await engine.assemble(params);
    expect(hit.messages[0]).toBe(envelope);
  }
  expect(prepare).toHaveBeenCalledTimes(1);
  // Crossing 300s total lifetime expires the memo even though lastAccessedAtMs was recent.
  vi.advanceTimersByTime(20_000);
  await engine.assemble(params);
  expect(prepare).toHaveBeenCalledTimes(2);
});

it("uses bounded turn-advancement store and migrates legacy retained receipts once", async () => {
  const boundedMap = new Map<string, boolean>();
  const legacyEntries = [
    { key: "k-old", value: true, createdAt: 100 },
    { key: "k-new", value: true, createdAt: 200 },
  ];
  const legacyDeleteKeys = vi.fn(async (keys: string[]) => {
    for (const k of keys) {
      const idx = legacyEntries.findIndex((e) => e.key === k);
      if (idx >= 0) legacyEntries.splice(idx, 1);
    }
  });
  const openCalls: Record<string, unknown>[] = [];
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: (opts: Record<string, unknown>) => {
          openCalls.push(opts);
          if (opts.retention === "retained") {
            return {
              entries: async () => legacyEntries.slice(),
              deleteKeys: legacyDeleteKeys,
              lookup: async (k: string) => legacyEntries.find((e) => e.key === k)?.value,
              registerIfAbsent: async () => false,
            };
          }
          return {
            registerIfAbsent: async (key: string, value: boolean) => {
              if (boundedMap.has(key)) return false;
              boundedMap.set(key, value);
              return true;
            },
          };
        },
      },
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: {},
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  expect(await engine.commitTurn({ advancementKey: "turn-1" })).toEqual({ status: "committed" });
  expect(await engine.commitTurn({ advancementKey: "turn-1" })).toEqual({ status: "duplicate" });
  expect(legacyDeleteKeys).toHaveBeenCalledWith(["k-old", "k-new"]);
  expect(boundedMap.has("k-old")).toBe(true);
  expect(boundedMap.has("k-new")).toBe(true);
  expect(openCalls).toContainEqual({
    namespace: "turn-advancement",
    retention: "bounded",
    maxEntries: 8192,
    overflowPolicy: "evict-oldest",
    defaultTtlMs: 7 * 86_400_000,
  });
});

it("retries failed legacy receipt migration and still detects legacy duplicates via lookup", async () => {
  const { createHash } = await import("node:crypto");
  const legacyKey = createHash("sha256").update("already-accepted").digest("hex");
  const boundedMap = new Map<string, boolean>();
  const legacyMap = new Map<string, { key: string; value: boolean; createdAt: number }>([
    [legacyKey, { key: legacyKey, value: true, createdAt: 100 }],
  ]);
  let failEntries = true;
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: (opts: Record<string, unknown>) => {
          if (opts.retention === "retained") {
            return {
              entries: async () => {
                if (failEntries) throw new Error("transient sqlite busy");
                return [...legacyMap.values()];
              },
              lookup: async (k: string) => legacyMap.get(k)?.value,
              deleteKeys: async (keys: string[]) => {
                for (const k of keys) legacyMap.delete(k);
              },
            };
          }
          return {
            registerIfAbsent: async (key: string, value: boolean) => {
              if (boundedMap.has(key)) return false;
              boundedMap.set(key, value);
              return true;
            },
          };
        },
      },
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: {},
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  // First attempt: migration fails, but legacy.lookup() still catches the duplicate!
  expect(await engine.commitTurn({ advancementKey: "already-accepted" })).toEqual({
    status: "duplicate",
  });
  expect(legacyMap.size).toBe(1);
  // Second attempt: migration succeeds and cleans up the snapshotted legacy key.
  failEntries = false;
  expect(await engine.commitTurn({ advancementKey: "new-turn" })).toEqual({ status: "committed" });
  expect(legacyMap.size).toBe(0);
  expect(boundedMap.has(legacyKey)).toBe(true);
  // Even after migration drained legacyMap, a late legacy key is still detected on bounded miss
  // without writing back to boundedMap (preserving bounded capacity).
  const lateKey = createHash("sha256").update("late-legacy-writer").digest("hex");
  legacyMap.set(lateKey, { key: lateKey, value: true, createdAt: 300 });
  expect(await engine.commitTurn({ advancementKey: "late-legacy-writer" })).toEqual({
    status: "duplicate",
  });
  expect(boundedMap.has(lateKey)).toBe(false);
});

it("propagates legacy lookup errors while migration is incomplete so host outbox retries", async () => {
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: (opts: Record<string, unknown>) => {
          if (opts.retention === "retained") {
            return {
              entries: async () => {
                throw new Error("sqlite busy");
              },
              lookup: async () => {
                throw new Error("sqlite busy on lookup");
              },
            };
          }
          return {
            lookup: async () => undefined,
            registerIfAbsent: async () => true,
          };
        },
      },
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: {},
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  await expect(engine.commitTurn({ advancementKey: "unknown-state" })).rejects.toThrow(
    "sqlite busy on lookup",
  );
});

it("reflects dynamic compaction disable in info.ownsCompaction immediately", () => {
  let liveConfig: unknown = { compaction: { enabled: true } };
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      config: {
        current: () => ({ plugins: { entries: { "context-engine": { config: liveConfig } } } }),
      },
      state: {
        openKeyedStoreV2: () => ({
          lookup: async () => undefined,
          registerIfAbsent: async () => true,
        }),
      },
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: { compaction: { enabled: true } },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  expect(engine.info.ownsCompaction).toBe(true);
  liveConfig = { compaction: { enabled: false } };
  expect(engine.info.ownsCompaction).toBe(false);
});

it("reads live config updates dynamically and degrades gracefully on invalid config", async () => {
  let liveConfig: unknown = { enabled: true, disabledContributors: [] };
  const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      config: {
        current: () => ({ plugins: { entries: { "context-engine": { config: liveConfig } } } }),
      },
      state: {
        openKeyedStoreV2: () => ({
          lookup: async () => undefined,
          registerIfAbsent: async () => true,
        }),
      },
    },
    logger,
    pluginConfig: { enabled: true },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  const registry = getOrCreateTurnContextRegistry();
  const fn = vi.fn(async () => ({ ephemeralContext: "live" }));
  registry.register({ id: "c1", priority: 10, prepareTurnContext: fn });

  expect(JSON.stringify((await engine.assemble({ ...params, prompt: "p1" })).messages)).toContain(
    "live",
  );
  // Dynamically disable contributor without restarting.
  liveConfig = { enabled: true, disabledContributors: ["c1"] };
  expect((await engine.assemble({ ...params, prompt: "p2" })).messages).toEqual([]);
  // Invalid runtime config logs once and preserves last valid config (disabledContributors: ["c1"]).
  const badConfig = { contributorTimeoutMs: 1 };
  liveConfig = badConfig;
  expect((await engine.assemble({ ...params, prompt: "p3" })).messages).toEqual([]);
  expect((await engine.assemble({ ...params, prompt: "p4" })).messages).toEqual([]);
  expect(logger.warn).toHaveBeenCalledTimes(1);
});

it("admits whole blocks after normal context, skipping only those that do not fit", async () => {
  const { engine, add, attempt, capture } = setup({ maxInjectedChars: 1000 });
  add(
    "large",
    async (r) => ({
      ephemeralContext: r.supportsAtomicContext ? "PRIVATE".repeat(200) : "legacy",
      atomic: true,
    }),
    1,
  );
  add("small", async () => ({ ephemeralContext: "WHOLE", atomic: true }), 2);
  add("normal", async () => ({ ephemeralContext: "NORMAL" }), 30);
  capture();
  const output = JSON.stringify((await engine.assemble(params)).messages);
  expect(output).not.toMatch(/PRIVATE|legacy|truncated/);
  expect(output).toContain("NORMAL");
  expect(output).toContain("WHOLE");
  expect(output.indexOf("NORMAL")).toBeLessThan(output.indexOf("WHOLE"));
  expect(attempt("large", "r1")?.status).toBe("skipped");
  expect(attempt("small", "r1")?.status).toBe("injected");
});
it("omits an oversized atomic-only result without adding an empty envelope", async () => {
  const { engine, add, capture } = setup({ maxInjectedChars: 24000, minHeadroomTokens: 0 });
  add("only", async () => ({ ephemeralContext: "x".repeat(4000), atomic: true }));
  capture();
  expect((await engine.assemble({ ...params, tokenBudget: 600 })).messages).toEqual([]);
});

it("attaches an idempotent ephemeral recall hint to compactionSummary only with sessions_history permission", async () => {
  const { engine, capture } = setup({
    modelGuidance: { enabled: true },
  });
  capture("r1", { trigger: "user" });
  const summaryMsg = Object.freeze({
    role: "compactionSummary",
    summary: "## Goal\nEarlier context summary.",
    tokensBefore: 8000,
    timestamp: 10,
  });
  const priorReply = {
    role: "assistant",
    provider: "bifrost",
    content: [{ type: "text", text: "previous answer" }],
    stopReason: "stop",
    timestamp: 11,
    __openclaw: { runId: "r0" },
  };
  const inputMessages = [summaryMsg, priorReply] as unknown as Parameters<
    typeof engine.assemble
  >[0]["messages"];

  // Without sessions_history permission: untouched; estimatedTokens still counts summary text.
  let withoutHintTokens = 0;
  for (const availableTools of [undefined, new Set(["read"])]) {
    const res = await engine.assemble({
      ...params,
      messages: inputMessages,
      availableTools,
    });
    expect(res.messages[0]).toBe(summaryMsg);
    expect(res.estimatedTokens).toBeGreaterThanOrEqual(Math.ceil(summaryMsg.summary.length / 4));
    withoutHintTokens = res.estimatedTokens;
  }

  // With sessions_history permission: ephemeral hint added, input unmutated, estimatedTokens
  // reflects the appended recall hint delta, and modelGuidance placement is unaffected.
  const tools = new Set(["read", "sessions_history"]);
  const withHintNoGuidance = await engine.assemble({
    ...params,
    messages: inputMessages,
    availableTools: tools,
  });
  expect(withHintNoGuidance.estimatedTokens).toBeGreaterThan(withoutHintTokens);
  const first = await engine.assemble({
    ...params,
    model: "grok-4.7",
    runtimeSettings: { model: { provider: "bifrost" } } as Parameters<
      typeof engine.assemble
    >[0]["runtimeSettings"],
    messages: inputMessages,
    availableTools: tools,
  });
  expect(first.systemPromptAddition).toBeUndefined();
  expect(first.messages).toHaveLength(3);
  expect(first.messages[0]).not.toBe(summaryMsg);
  const annotated = first.messages[0] as unknown as { summary: string };
  expect(annotated.summary).toContain("## Goal\nEarlier context summary.");
  expect(annotated.summary).toContain("sessions_history");
  expect(annotated.summary).toContain(`sessionKey=${JSON.stringify(identity.sessionKey)}`);
  expect(annotated.summary).toContain("conversationOnly:true");
  expect(annotated.summary).toContain('view:"exec"|"files"');
  expect(annotated.summary).toContain("cursor:olderCursor");
  expect(annotated.summary).toContain("maxChars<=64000");
  expect(summaryMsg.summary).toBe("## Goal\nEarlier context summary.");
  // modelGuidance remains a separate trailing user message.
  expect(first.messages[2]).toMatchObject({ role: "user" });
  expect(JSON.stringify(first.messages[2])).toContain("<model_guidance>");

  // Replaying already-annotated messages is idempotent (no duplicate hint stacking).
  const replayed = await engine.assemble({
    ...params,
    prompt: undefined,
    model: "grok-4.7",
    runtimeSettings: { model: { provider: "bifrost" } } as Parameters<
      typeof engine.assemble
    >[0]["runtimeSettings"],
    messages: first.messages,
    availableTools: tools,
  });
  expect(replayed.messages[0]).toEqual(first.messages[0]);
  expect(
    (
      (replayed.messages[0] as unknown as { summary: string }).summary.match(
        /\[Compacted history:/g,
      ) ?? []
    ).length,
  ).toBe(1);
});

it("applies compactionSummary recall hint alongside selective tool-result compaction without interference", async () => {
  const compactionState = {
    version: 1,
    sessionId: "s",
    revision: 1,
    updatedAtMs: 1,
    boundaryEntryId: "e2",
    prunedToolCalls: {},
    prunedToolResults: {
      c1: { entryId: "e1", toolName: "read", originalChars: 2000, prunedAtMs: 1 },
    },
  };
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: (opts: { namespace: string }) => ({
          lookup: async () => (opts.namespace === "compaction-state" ? compactionState : undefined),
          register: async () => {},
          registerIfAbsent: async () => true,
          delete: async () => {},
        }),
      },
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: { compaction: { enabled: true } },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    agent: { events: { registerAgentEventSubscription: vi.fn() } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);

  const summaryMsg = {
    role: "compactionSummary",
    summary: "Earlier summary.",
    tokensBefore: 5000,
    timestamp: 1,
  };
  const toolResult = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "c1",
    content: [{ type: "text", text: "X".repeat(2000) }],
    timestamp: 2,
    isError: false,
  };
  const res = await engine.assemble({
    ...params,
    messages: [summaryMsg, toolResult] as unknown as Parameters<
      typeof engine.assemble
    >[0]["messages"],
    availableTools: new Set(["sessions_history"]),
  });
  expect((res.messages[0] as unknown as { summary: string }).summary).toContain(
    "[Compacted history:",
  );
  expect(JSON.stringify(res.messages[1])).toContain("[Compacted tool result: read; 2000 chars ->");
  expect(JSON.stringify(res.messages[1])).toContain("includeTools=true, limit=1");
  expect(summaryMsg.summary).toBe("Earlier summary.");
  expect(toolResult.content[0].text).toBe("X".repeat(2000));
});

it("preserves prior-turn envelopes append-only across turns and strips only before compactionSummary", async () => {
  const { engine, add, capture, hook } = setup();
  let turnNum = 0;
  add("hindsight-memory", async () => ({ ephemeralContext: `MEMORY-${++turnNum}` }));

  // Turn 1 (request=1)
  capture("r1");
  const u0 = { role: "user", content: "hi", timestamp: 1 } as never;
  const turn1 = await engine.assemble({ ...params, prompt: "first", messages: [u0] });
  expect(turn1.messages).toHaveLength(2);
  const env1 = turn1.messages[1];
  expect(JSON.stringify(env1)).toContain("MEMORY-1");
  hook("agent_end", { success: true }, { ...identity, runId: "r1" });

  // Turn 2 (request=1): prior history including env1 must keep exact indices & object identity.
  capture("r2");
  const u1 = { role: "user", content: "first", timestamp: 2 } as never;
  const a1 = { role: "assistant", content: "reply 1", timestamp: 3 } as never;
  const turn2History = [u0, env1, u1, a1];
  const turn2 = await engine.assemble({
    ...params,
    prompt: "second",
    messages: turn2History as never,
  });
  expect(turn2.messages).toHaveLength(turn2History.length + 1);
  for (let i = 0; i < turn2History.length; i++) {
    expect(turn2.messages[i]).toBe(turn2History[i]);
  }
  expect(JSON.stringify(turn2.messages[4])).toContain("MEMORY-2");
  hook("agent_end", { success: true }, { ...identity, runId: "r2" });

  // Turn 3 after compactionSummary: synthetic envelopes before compactionSummary are stripped.
  capture("r3");
  const summary = {
    role: "compactionSummary",
    summary: "Compacted",
    tokensBefore: 10000,
    timestamp: 4,
  } as never;
  const turn3Raw = [u0, env1, summary] as never;
  const turn3 = await engine.assemble({
    ...params,
    prompt: "third",
    messages: turn3Raw,
  });
  expect(turn3.messages[0]).toBe(u0);
  expect(turn3.messages[1]).toBe(summary);
  expect(turn3.messages).toHaveLength(3);
  const env3 = turn3.messages[2];
  expect(JSON.stringify(env3)).toContain("MEMORY-3");

  // Memoized retry of Turn 3 with the same raw history must still strip env1 and reuse env3.
  const turn3Retry = await engine.assemble({
    ...params,
    prompt: "third",
    messages: turn3Raw,
  });
  expect(turn3Retry.messages).toEqual([u0, summary, env3]);
  expect(turn3Retry.messages[2]).toBe(env3);
});

it("does not let a text-identical prior-turn envelope suppress current-turn memo replay", async () => {
  const { engine, add, capture, hook } = setup();
  add("hindsight-memory", async () => ({ ephemeralContext: "IDENTICAL-MEMORY" }));

  // Turn 1 builds env1.
  capture("r1");
  const u0 = { role: "user", content: "first", timestamp: 1 } as never;
  const turn1 = await engine.assemble({ ...params, prompt: "first", messages: [u0] });
  const env1 = turn1.messages[1];
  hook("agent_end", { success: true }, { ...identity, runId: "r1" });

  // Turn 2 builds env2 with identical text while env1 sits at the tail of raw history.
  capture("r2");
  const turn2Raw = [u0, env1] as never;
  const turn2 = await engine.assemble({ ...params, prompt: "second", messages: turn2Raw });
  expect(turn2.messages).toHaveLength(3);
  const env2 = turn2.messages[2];
  expect(env2).not.toBe(env1);

  // Memoized retry with the same raw history (retaining env1 at tail, omitting env2) must replay env2.
  const turn2Retry = await engine.assemble({ ...params, prompt: "second", messages: turn2Raw });
  expect(turn2Retry.messages).toEqual([u0, env1, env2]);
  expect(turn2Retry.messages[2]).toBe(env2);

  // If OpenClaw clones env1 with a timestamp prefix and still omits env2, env2 is still replayed.
  const rawEnv1 = (env1 as unknown as { content: [{ type: "text"; text: string }] }).content[0]
    .text;
  const clonedEnv1 = {
    role: "user",
    content: [{ type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawEnv1}` }],
    timestamp: 10,
  };
  const turn2RetryClonedPrior = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [u0, clonedEnv1] as never,
  });
  expect(turn2RetryClonedPrior.messages).toEqual([u0, clonedEnv1, env2]);
  expect(turn2RetryClonedPrior.messages[2]).toBe(env2);

  // If OpenClaw clones/timestamps/merges env2 alongside env1, no duplicate copy is appended.
  const mergedEnv2 = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawEnv1}` },
      { type: "text", text: "Runtime: name=Ani | agent=main" },
    ],
    timestamp: 11,
  };
  const turn2AlreadyMerged = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [u0, env1, mergedEnv2] as never,
  });
  expect(turn2AlreadyMerged.messages).toEqual([u0, env1, mergedEnv2]);
});

it("does not duplicate a memoized contributor envelope after host clone, timestamp prefix, and multi-part merge", async () => {
  const { engine, add, capture } = setup();
  add("hindsight-memory", async () => ({ ephemeralContext: "TURN-MEMO" }));

  capture("r1");
  const u0 = { role: "user", content: "hello", timestamp: 1 } as never;
  const first = await engine.assemble({ ...params, prompt: "ask", messages: [u0] });
  expect(first.messages).toHaveLength(2);
  const env = first.messages[1] as unknown as { content: [{ type: "text"; text: string }] };
  const mergedClone = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${env.content[0].text}` },
      { type: "text", text: "Runtime: name=Ani | agent=main | session=agent:example:main" },
    ],
    timestamp: 2,
  };
  const runtimeCtx = { role: "user", content: "OpenClaw runtime context:", timestamp: 3 };
  const retryInput = [u0, mergedClone, runtimeCtx];
  const retry = await engine.assemble({ ...params, prompt: "ask", messages: retryInput as never });
  expect(retry.messages).toHaveLength(retryInput.length);
  for (let i = 0; i < retryInput.length; i++) {
    expect(retry.messages[i]).toBe(retryInput[i]);
  }
});

it("resets contributor memo baseline when compactionSummary is replaced (1->1)", async () => {
  const { engine, add, capture, hook } = setup();
  add("hindsight-memory", async () => ({ ephemeralContext: "SAME-MEMO" }));

  const summaryA = {
    role: "compactionSummary",
    summary: "Summary A",
    tokensBefore: 5000,
    timestamp: 1,
  };
  const summaryB = {
    role: "compactionSummary",
    summary: "Summary B",
    tokensBefore: 6000,
    timestamp: 2,
  };

  // Turn 1 emits env1 after summaryA.
  capture("r1");
  const t1 = await engine.assemble({ ...params, prompt: "first", messages: [summaryA] as never });
  const env1 = t1.messages[1]!;
  hook("agent_end", { success: true }, { ...identity, runId: "r1" });

  // Turn 2 emits env2 with identical text while env1 sits after summaryA (baseline=1, summary=A).
  capture("r2");
  const t2 = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryA, env1] as never,
  });
  const env2 = t2.messages[2]!;
  const rawEnv2 = (env2 as unknown as { content: [{ type: "text"; text: string }] }).content[0]
    .text;
  const clonedEnv2 = {
    role: "user",
    content: [{ type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawEnv2}` }],
    timestamp: 3,
  };

  // Replacing summaryA with summaryB (1->1) while retaining both env1 and cloned env2 (2 > 1)
  // MUST NOT duplicate.
  const replacedBothRetained = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryB, env1, clonedEnv2] as never,
  });
  expect(replacedBothRetained.messages).toEqual([summaryB, env1, clonedEnv2]);

  // Replacing summaryA with summaryB (1->1) with exact env2 object ref MUST NOT duplicate.
  const replacedExactRef = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryB, env2] as never,
  });
  expect(replacedExactRef.messages).toEqual([summaryB, env2]);

  // Replacing summaryA with summaryB (1->1) while omitting env2 MUST replay env2.
  const replacedOmitted = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryB] as never,
  });
  expect(replacedOmitted.messages).toEqual([summaryB, env2]);
  expect(replacedOmitted.messages[1]).toBe(env2);

  // Replacing summaryA with summaryB (1->1) while the exact prior env1 survives (env2 omitted)
  // MUST still replay env2.
  const replacedSurvivingPrior = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryB, env1] as never,
  });
  expect(replacedSurvivingPrior.messages).toEqual([summaryB, env1, env2]);
  expect(replacedSurvivingPrior.messages[2]).toBe(env2);

  // Replacing summaryA with summaryB (1->1) while structuredClone(env1) survives (env2 omitted)
  // MUST still replay env2 rather than suppressing replay on an unproven text match.
  const clonedPrior = structuredClone(env1);
  const replacedClonedPrior = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryB, clonedPrior] as never,
  });
  expect(replacedClonedPrior.messages).toEqual([summaryB, clonedPrior, env2]);
  expect(replacedClonedPrior.messages[2]).toBe(env2);

  // Same raw summaryA with recall hint toggled on retry (availableTools adds sessions_history)
  // and only a cloned prior env1 must still replay env2 (3 messages, not 2).
  const rawEnv1 = (env1 as unknown as { content: [{ type: "text"; text: string }] }).content[0]
    .text;
  const clonedEnv1 = {
    role: "user",
    content: [{ type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawEnv1}` }],
    timestamp: 4,
  };
  const hintToggledRetry = await engine.assemble({
    ...params,
    prompt: "second",
    messages: [summaryA, clonedEnv1] as never,
    availableTools: new Set(["sessions_history"]),
  });
  expect(hintToggledRetry.messages).toHaveLength(3);
  expect(hintToggledRetry.messages[1]).toBe(clonedEnv1);
  expect(hintToggledRetry.messages[2]).toBe(env2);
});
