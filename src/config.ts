import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/core";
import manifest from "../openclaw.plugin.json" with { type: "json" };

export interface CompactionConfig {
  enabled: boolean;
  keepRecentTokens: number;
  maxProtectedShare: number;
  minProtectedMessages: number;
  minCandidateChars: number;
  pruneToolCallArgs: boolean;
  keepThreshold: number;
  decisionTimeoutMs: number;
  maxQuestionsPerBatch: number;
  maxBatches: number;
  minReclaimedTokens: number;
  minReclaimedRatio: number;
  targetUtilizationRatio: number;
  previewChars: number;
  recentTurnsContextChars: number;
  activitySummaryMaxChars: number;
  fallbackToRuntime: boolean;
}

export interface EngineConfig {
  compaction: CompactionConfig;
  enabled: boolean;
  contributorTimeoutMs: number;
  totalTimeoutMs: number;
  contributorTimeouts: Record<string, number>;
  maxInjectedChars: number;
  minHeadroomTokens: number;
  ephemeralCacheOptOut: boolean;
  disabledContributors: string[];
  debugPerfTiming: boolean;
}

const schema = buildJsonPluginConfigSchema(manifest.configSchema, {
  cacheKey: "context-engine:compaction-v1",
});

export function parseConfig(input: unknown = {}): EngineConfig {
  const result = schema.safeParse!(input);
  if (!result.success) {
    throw new Error(
      result.error?.issues?.map((issue) => issue.path.join(".") + " " + issue.message).join(", ") ||
        "Invalid context-engine config",
    );
  }
  const config = result.data as EngineConfig;
  if (
    Object.values(config.compaction).some(
      (value) => typeof value === "number" && !Number.isFinite(value),
    )
  )
    throw new Error("Expected finite compaction limits");
  if (config.totalTimeoutMs < config.contributorTimeoutMs) {
    throw new Error("totalTimeoutMs must be at least contributorTimeoutMs");
  }
  return config;
}

export const configSchema: ReturnType<typeof buildJsonPluginConfigSchema> = {
  ...schema,
  safeParse(value: unknown) {
    try {
      return { success: true, data: parseConfig(value) };
    } catch (error) {
      return { success: false, error: { issues: [{ path: [], message: String(error) }] } };
    }
  },
};
