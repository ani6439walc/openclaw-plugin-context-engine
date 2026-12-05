// Copied to an isolated fixture package with an independent copy of registry v1.
import { getOrCreateTurnContextRegistry, hashTurnPrompt } from "./registry.js";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

function record(event) {
  appendFileSync(process.env.FIXTURE_TIMINGS, JSON.stringify(event) + "\n");
}

export default {
  id: "context-fixture",
  name: "Context fixture",
  register(api) {
    const registry = getOrCreateTurnContextRegistry();
    for (const [id, priority] of [
      ["hindsight-memory", 10],
      ["skill-harness", 20],
    ]) {
      registry.register({
        id,
        priority,
        async prepareTurnContext({ prompt }) {
          const turn = prompt.includes("TURN-TWO") ? "TWO" : "ONE";
          const start = performance.now();
          await delay(120);
          record({ turn, id, start, end: performance.now() });
          return { ephemeralContext: id + "-EVIDENCE-" + turn };
        },
      });
    }
    api.on("before_prompt_build", (event, ctx) => {
      const start = performance.now();
      const key = {
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        promptHash: hashTurnPrompt(event.prompt),
      };
      const allAttempted = ["hindsight-memory", "skill-harness"].every((contributorId) =>
        registry.wasAttempted({ ...key, contributorId }),
      );
      record({ id: "promptHook", elapsed: performance.now() - start });
      return {
        prependContext: allAttempted ? "static projection fixture" : "unexpected duplicate hook",
      };
    });
    api.on("after_tool_call", (event) => {
      if (event.toolName === "read")
        appendFileSync(
          process.env.FIXTURE_TOOL_RECEIPT,
          event.error ? String(event.error) : "read\n",
        );
    });
  },
};
