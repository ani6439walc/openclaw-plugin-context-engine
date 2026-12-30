import { readFileSync } from "node:fs";
import { buildJsonPluginConfigSchema, type OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { ModelGuidanceConfig } from "./model-guidance.js";
import type { WorkspaceEnvConfig } from "./workspace-env.js";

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
  modelGuidance: ModelGuidanceConfig;
  workspaceEnv: WorkspaceEnvConfig;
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
  cacheKey: "context-engine:workspace-env-v1",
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
  const workspaceEnv = config.workspaceEnv;
  config.workspaceEnv = {
    enabled: workspaceEnv.enabled,
    envFiles: [...workspaceEnv.envFiles],
    credentialPaths: [...workspaceEnv.credentialPaths],
    includeComments: workspaceEnv.includeComments,
    maxCommentChars: workspaceEnv.maxCommentChars,
    ...(workspaceEnv.agents ? { agents: [...workspaceEnv.agents] } : {}),
  };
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
  const missingEntry = Symbol("missingEntry");
  let lastValid = parseConfig({});
  if (api.pluginConfig !== undefined) {
    try {
      lastValid = parseConfig(api.pluginConfig);
    } catch {
      /* Keep defaults; initial read() logs a single warning if startup config is invalid. */
    }
  }
  let lastRaw: unknown = unset;
  let lastFailedRaw: unknown = unset;
  const warnedBadObjects = new WeakSet<object>();
  let snapshotFailed = false;
  const readRaw = (): { ok: true; value: unknown } | { ok: false; error: unknown } => {
    try {
      const currentFn = api.runtime?.config?.current;
      if (typeof currentFn === "function") {
        const snapshot = currentFn() as
          { plugins?: { entries?: Record<string, { config?: unknown }> } } | undefined;
        if (snapshot && typeof snapshot === "object") {
          // Live snapshot is authoritative: an omitted entry resets to defaults ({}),
          // instead of resurrecting stale startup api.pluginConfig.
          const live = snapshot.plugins?.entries?.["context-engine"]?.config;
          return { ok: true, value: live === undefined ? missingEntry : live };
        }
      }
      return { ok: true, value: api.pluginConfig ?? missingEntry };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const read = (): EngineConfig => {
    const sample = readRaw();
    if (!sample.ok) {
      if (!snapshotFailed) {
        snapshotFailed = true;
        api.logger.warn(
          `context-engine: failed reading live config, keeping previous valid settings: ${String(sample.error)}`,
        );
      }
      return lastValid;
    }
    snapshotFailed = false;
    const raw = sample.value;
    if (raw === lastRaw) return lastValid;
    if (raw !== null && typeof raw === "object" && warnedBadObjects.has(raw)) return lastValid;
    if (raw === lastFailedRaw) return lastValid;
    try {
      const parsed = parseConfig(raw === missingEntry ? {} : raw);
      lastRaw = raw;
      lastValid = parsed;
      lastFailedRaw = unset;
      return parsed;
    } catch (error) {
      lastFailedRaw = raw;
      if (raw !== null && typeof raw === "object") warnedBadObjects.add(raw);
      api.logger.warn(
        `context-engine: invalid config ignored, keeping previous valid settings: ${String(error)}`,
      );
      return lastValid;
    }
  };
  read();
  return read;
}
