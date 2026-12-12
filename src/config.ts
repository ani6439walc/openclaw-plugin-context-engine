import { readFileSync } from "node:fs";
import { buildJsonPluginConfigSchema, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";

const manifest = JSON.parse(
  readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
) as { configSchema: Parameters<typeof buildJsonPluginConfigSchema>[0] };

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

type ConfigHost = Pick<OpenClawPluginApi, "pluginConfig" | "config" | "logger"> & {
  runtime?: {
    config?: {
      current?: () => {
        plugins?: { entries?: Record<string, { config?: unknown }> };
      };
    };
  };
};

/** Dynamically resolve live plugin config with reference caching and graceful degradation. */
export function createConfigReader(api: ConfigHost): () => EngineConfig {
  const unset = Symbol("unset");
  let lastValid = parseConfig({});
  let lastRaw: unknown = unset;
  let lastFailedRaw: unknown = unset;
  const readRaw = (): unknown => {
    const live = (
      api.runtime?.config?.current?.() as
        { plugins?: { entries?: Record<string, { config?: unknown }> } } | undefined
    )?.plugins?.entries?.["context-engine"]?.config;
    if (live !== undefined) return live;
    const hostCfg = (
      api.config as { plugins?: { entries?: Record<string, { config?: unknown }> } } | undefined
    )?.plugins?.entries?.["context-engine"]?.config;
    return hostCfg !== undefined ? hostCfg : api.pluginConfig;
  };
  const read = (): EngineConfig => {
    const raw = readRaw();
    if (raw === lastRaw) return lastValid;
    try {
      const parsed = parseConfig(raw);
      lastRaw = raw;
      lastValid = parsed;
      lastFailedRaw = unset;
      return parsed;
    } catch (error) {
      if (raw !== lastFailedRaw) {
        lastFailedRaw = raw;
        api.logger.warn(
          `context-engine: invalid config ignored, keeping previous valid settings: ${String(error)}`,
        );
      }
      return lastValid;
    }
  };
  read();
  return read;
}
