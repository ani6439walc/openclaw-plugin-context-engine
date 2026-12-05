import { expect, it } from "vitest";
import { parseConfig, configSchema } from "./config.js";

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
  expect(parseConfig().disabledContributors).toEqual([]);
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
    expect(parseConfig(input)).toEqual({ ...input, compaction: parseConfig().compaction });
  }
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
