import { CompactionStore } from "./compaction-state.js";
import { SelectiveCompactor } from "./compaction-engine.js";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { configSchema, createConfigReader } from "./config.js";
import { getOrCreateTurnContextRegistry } from "./registry.js";
import { TurnLifecycle } from "./run-context-capture.js";
import { UnifiedContextEngine } from "./engine.js";

export default definePluginEntry({
  id: "context-engine",
  name: "Unified Context Engine",
  description: "Prepare concurrent, ephemeral context for the upcoming user turn.",
  kind: "context-engine",
  configSchema,
  register(api) {
    const readConfig = createConfigReader(api);
    const initialConfig = readConfig();
    const lifecycle = new TurnLifecycle(getOrCreateTurnContextRegistry());
    const pruning = api.config?.agents?.defaults?.contextPruning;
    if (
      initialConfig.compaction.enabled &&
      pruning?.mode === "cache-ttl" &&
      pruning.hardClear?.enabled !== false
    )
      api.logger.warn(
        "context-engine: set agents.defaults.contextPruning.hardClear.enabled to false to preserve selective compaction anchors",
      );
    const store = initialConfig.compaction.enabled ? new CompactionStore(api.runtime) : undefined;
    const compactor = store
      ? new SelectiveCompactor(() => readConfig().compaction, api.runtime, store, api.logger)
      : undefined;
    api.registerContextEngine(
      "context-engine",
      (ctx) =>
        new UnifiedContextEngine(readConfig, lifecycle, api, ctx.workspaceDir, store, compactor),
    );
    api.on("before_model_resolve", (_event, ctx) => {
      if (readConfig().enabled && !lifecycle.disposed) lifecycle.capture.capture(ctx);
    });
    api.on("agent_end", (event, ctx) => {
      if (event.success === true) lifecycle.endRun(ctx.runId, ctx.sessionId);
    });
    api.on("session_end", (event) => {
      store?.evict(event.sessionId);
      lifecycle.endSession(event);
    });
    api.agent?.events?.registerAgentEventSubscription?.({
      id: "context-engine:lifecycle",
      streams: ["lifecycle"],
      phases: ["end", "error"],
      handle(event) {
        if (
          event.stream === "lifecycle" &&
          (event.data.phase === "end" || event.data.phase === "error") &&
          event.data.executionSettled === true
        )
          lifecycle.endRun(event.runId, event.sessionId);
      },
    });
    const dispose = () => {
      store?.clear();
      lifecycle.dispose();
    };
    api.on("gateway_stop", dispose);
    api.lifecycle?.onDispose?.(dispose);
  },
});
