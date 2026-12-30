import { expect, it, vi } from "vitest";
import { parseConfig, configSchema, createConfigReader } from "./config.js";

it("applies the manifest defaults without sharing mutable values", () => {
  const config = parseConfig();
  expect(config).toEqual({
    compaction: {
      enabled: false,
      keepRecentTokens: 30000,
      maxProtectedShare: 0.5,
      minProtectedMessages: 6,
      minCandidateChars: 600,
      pruneToolCallArgs: true,
      keepThreshold: 0.5,
      decisionTimeoutMs: 8000,
      maxQuestionsPerBatch: 64,
      maxBatches: 4,
      minReclaimedTokens: 4000,
      minReclaimedRatio: 0.1,
      targetUtilizationRatio: 0.75,
      previewChars: 360,
      recentTurnsContextChars: 6000,
      activitySummaryMaxChars: 2000,
      fallbackToRuntime: true,
    },
    modelGuidance: {
      enabled: false,
      profiles: { "grok-4.7": "grok", "muse-spark-1.3": "muse" },
    },
    workspaceEnv: {
      enabled: false,
      envFiles: [],
      credentialPaths: [],
      labels: {},
    },
    enabled: true,
    contributorTimeoutMs: 23000,
    totalTimeoutMs: 25000,
    contributorTimeouts: {},
    maxInjectedChars: 24000,
    minHeadroomTokens: 512,
    ephemeralCacheOptOut: false,
    disabledContributors: [],
    debugPerfTiming: false,
  });
  config.disabledContributors.push("first");
  config.workspaceEnv.envFiles.push("/tmp/a.env");
  config.workspaceEnv.credentialPaths.push("/tmp/cred");
  config.workspaceEnv.labels!.LEAKED_NAME = "nope";
  expect(parseConfig().disabledContributors).toEqual([]);
  expect(parseConfig().workspaceEnv.envFiles).toEqual([]);
  expect(parseConfig().workspaceEnv.credentialPaths).toEqual([]);
  expect(parseConfig().workspaceEnv.labels).toEqual({});
});
it.each([
  { unknown: true },
  null,
  [],
  { enabled: "no" },
  { ephemeralCacheOptOut: 1 },
  { debugPerfTiming: null },
  { contributorTimeoutMs: 499 },
  { totalTimeoutMs: 60001 },
  { contributorTimeoutMs: 60001 },
  { totalTimeoutMs: 499 },
  { contributorTimeoutMs: 500.1 },
  { totalTimeoutMs: 22000 },
  { contributorTimeouts: { x: 499 } },
  { contributorTimeouts: { x: 60001 } },
  { maxInjectedChars: 999 },
  { maxInjectedChars: 120001 },
  { minHeadroomTokens: -1 },
  { minHeadroomTokens: 16001 },
  { disabledContributors: [""] },
  { disabledContributors: [4] },
  { modelGuidance: { enabled: "yes" } },
  { modelGuidance: { agents: [] } },
  { modelGuidance: { agents: ["Main"] } },
  { modelGuidance: { profiles: { "bifrost/grok-4.7": "grok" } } },
  { modelGuidance: { profiles: { "grok 4.7": "grok" } } },
  { modelGuidance: { profiles: { "grok-4.7": "claude" } } },
  { modelGuidance: { prompt: "text" } },
  { workspaceEnv: null },
  { workspaceEnv: { enabled: "yes" } },
  { workspaceEnv: { unknown: true } },
  { workspaceEnv: { envFiles: [1] } },
  { workspaceEnv: { envFiles: [""] } },
  { workspaceEnv: { credentialPaths: "x" } },
  { workspaceEnv: { includeComments: true } },
  { workspaceEnv: { maxCommentChars: 64 } },
  { workspaceEnv: { labels: { "not-a-name": "x" } } },
  { workspaceEnv: { labels: { UNIFI_API_KEY: "" } } },
  { workspaceEnv: { labels: { UNIFI_API_KEY: "x".repeat(65) } } },
  { workspaceEnv: { triggerKeywords: [""] } },
  { workspaceEnv: { triggerKeywords: ["x".repeat(65)] } },
  { workspaceEnv: { envFiles: Array.from({ length: 33 }, (_, i) => `/tmp/e/${i}`) } },
  { workspaceEnv: { credentialPaths: Array.from({ length: 33 }, (_, i) => `/tmp/c/${i}`) } },
  { workspaceEnv: { agents: [] } },
  { workspaceEnv: { agents: ["Main"] } },
])("rejects invalid configuration %j", (input) => {
  expect(() => parseConfig(input)).toThrow();
  expect(configSchema.safeParse!(input).success).toBe(false);
});
it("accepts boundary values and valid individual timeout overrides", () => {
  for (const [contributorTimeoutMs, totalTimeoutMs, maxInjectedChars, minHeadroomTokens] of [
    [500, 500, 1000, 0],
    [60000, 60000, 120000, 16000],
  ]) {
    const input = {
      contributorTimeoutMs,
      totalTimeoutMs,
      maxInjectedChars,
      minHeadroomTokens,
      contributorTimeouts: { a: 60000, b: 500 },
      disabledContributors: ["x"],
      ephemeralCacheOptOut: true,
      enabled: false,
      debugPerfTiming: true,
    };
    expect(parseConfig(input)).toEqual({ ...parseConfig(), ...input });
  }
  expect(
    parseConfig({
      workspaceEnv: {
        enabled: true,
        envFiles: ["/tmp/a.env"],
        credentialPaths: ["/tmp/creds/token"],
        triggerKeywords: ["unifi"],
        labels: { UNIFI_API_KEY: "Unifi controller" },
        agents: ["main"],
      },
    }).workspaceEnv,
  ).toEqual({
    enabled: true,
    envFiles: ["/tmp/a.env"],
    credentialPaths: ["/tmp/creds/token"],
    triggerKeywords: ["unifi"],
    labels: { UNIFI_API_KEY: "Unifi controller" },
    agents: ["main"],
  });
  expect(() =>
    parseConfig({
      workspaceEnv: {
        envFiles: ["/tmp/a/../secret.env"],
        credentialPaths: ["/tmp/secret.env"],
      },
    }),
  ).toThrow(/must not overlap/);
});

it("validates every nested compaction bound, integer field, and boolean", () => {
  const defaults = parseConfig().compaction;
  const bounds: Record<string, [number, number]> = {
    keepRecentTokens: [4000, 120000],
    maxProtectedShare: [0.1, 0.85],
    minProtectedMessages: [2, 50],
    minCandidateChars: [200, 20000],
    keepThreshold: [0.05, 0.95],
    decisionTimeoutMs: [1000, 30000],
    maxQuestionsPerBatch: [8, 128],
    maxBatches: [1, 8],
    minReclaimedTokens: [500, 50000],
    minReclaimedRatio: [0.02, 0.5],
    targetUtilizationRatio: [0.4, 0.9],
    previewChars: [120, 2000],
    recentTurnsContextChars: [500, 24000],
    activitySummaryMaxChars: [200, 8000],
  };
  for (const [key, [min, max]] of Object.entries(bounds)) {
    for (const v of [min, max])
      expect(parseConfig({ compaction: { [key]: v } }).compaction).toEqual({
        ...defaults,
        [key]: v,
      });
    for (const v of [
      NaN,
      Infinity,
      -Infinity,
      min - 1,
      max + 1,
      ...(Number.isInteger(min) ? [min + 0.5] : []),
    ])
      expect(() => parseConfig({ compaction: { [key]: v } })).toThrow();
  }
  for (const compaction of [
    null,
    [],
    false,
    { unknown: true },
    { enabled: "true" },
    { pruneToolCallArgs: 1 },
    { fallbackToRuntime: 0 },
  ])
    expect(() => parseConfig({ compaction })).toThrow();
});

it("reads dynamic config with reference caching and falls back safely on invalid startup or runtime config", () => {
  const warn = vi.fn();
  let live: unknown = { contributorTimeoutMs: 1 }; // invalid at startup
  const reader = createConfigReader({
    pluginConfig: {},
    config: {},
    logger: { warn } as any,
    runtime: {
      config: {
        current: () => ({ plugins: { entries: { "context-engine": { config: live } } } }),
      },
    },
  });
  // Startup invalid config falls back to defaults and warns once.
  expect(reader().contributorTimeoutMs).toBe(23000);
  expect(reader().contributorTimeoutMs).toBe(23000);
  expect(warn).toHaveBeenCalledTimes(1);

  // Valid update takes effect immediately and caches by reference.
  live = { contributorTimeoutMs: 1000, totalTimeoutMs: 2000 };
  const first = reader();
  expect(first.contributorTimeoutMs).toBe(1000);
  expect(reader()).toBe(first);

  // Subsequent invalid update keeps last valid config and warns once for the bad reference.
  live = { totalTimeoutMs: 500, contributorTimeoutMs: 2000 };
  expect(reader()).toBe(first);
  expect(reader()).toBe(first);
  expect(warn).toHaveBeenCalledTimes(2);

  // Removing config from an authoritative live snapshot resets to defaults instead of stale pluginConfig.
  const staleReader = createConfigReader({
    pluginConfig: { contributorTimeoutMs: 1234 },
    config: {},
    logger: { warn } as any,
    runtime: {
      config: {
        current: () => ({ plugins: { entries: {} } }),
      },
    },
  });
  expect(staleReader().contributorTimeoutMs).toBe(23000);

  // Throwing runtime.config.current() degrades gracefully to last valid config and warns once.
  let shouldThrow = false;
  const throwWarn = vi.fn();
  const throwingReader = createConfigReader({
    pluginConfig: {},
    config: {},
    logger: { warn: throwWarn } as any,
    runtime: {
      config: {
        current: () => {
          if (shouldThrow) throw new Error("snapshot unavailable");
          return {
            plugins: { entries: { "context-engine": { config: { contributorTimeoutMs: 1500 } } } },
          };
        },
      },
    },
  });
  expect(throwingReader().contributorTimeoutMs).toBe(1500);
  shouldThrow = true;
  expect(throwingReader().contributorTimeoutMs).toBe(1500);
  expect(throwingReader().contributorTimeoutMs).toBe(1500);
  expect(throwWarn).toHaveBeenCalledTimes(1);

  // First live read throwing preserves valid startup api.pluginConfig instead of defaults.
  const startupThrowWarn = vi.fn();
  const startupFallbackReader = createConfigReader({
    pluginConfig: { contributorTimeoutMs: 1750 },
    config: {},
    logger: { warn: startupThrowWarn } as any,
    runtime: {
      config: {
        current: () => {
          throw new Error("initial snapshot unavailable");
        },
      },
    },
  });
  expect(startupFallbackReader().contributorTimeoutMs).toBe(1750);
  expect(startupThrowWarn).toHaveBeenCalledTimes(1);
});
