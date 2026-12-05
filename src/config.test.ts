import { expect, it } from "vitest";
import { parseConfig, configSchema } from "./config.js";

it("applies the manifest defaults without sharing mutable values", () => {
  const config = parseConfig();
  expect(config).toEqual({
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
    expect(parseConfig(input)).toEqual(input);
  }
});
