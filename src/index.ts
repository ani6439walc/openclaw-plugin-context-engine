import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { configSchema, parseConfig } from "./config.js";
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
    const config = parseConfig(api.pluginConfig);
    const lifecycle = new TurnLifecycle(getOrCreateTurnContextRegistry());
    api.registerContextEngine(
      "context-engine",
      (ctx) => new UnifiedContextEngine(config, lifecycle, api, ctx.workspaceDir),
    );
    api.on("before_model_resolve", (_event, ctx) => {
      if (config.enabled && !lifecycle.disposed) lifecycle.capture.capture(ctx);
    });
    api.on("agent_end", (event, ctx) => {
      if (event.success === true && ctx.runId) lifecycle.endRun(ctx.runId);
    });
    api.on("session_end", (event) => lifecycle.endSession(event));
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
          lifecycle.endRun(event.runId);
      },
    });
    const dispose = () => lifecycle.dispose();
    api.on("gateway_stop", dispose);
    api.lifecycle?.onDispose?.(dispose);
  },
});
