import { appendFileSync, existsSync } from "node:fs";
import { getOrCreateTurnContextRegistry } from "./registry.js";

export default {
  id: "compaction-fixture",
  register(api) {
    getOrCreateTurnContextRegistry().register({
      id: "fixture-context",
      priority: 1,
      async prepareTurnContext({ run, prompt }) {
        appendFileSync(
          process.env.FIXTURE_EVENTS,
          JSON.stringify({
            type: "prepare",

            run: run?.runId,
            turn: prompt.match(/PHASE-\w+/)?.[0],
          }) + "\n",
        );
        return {
          ephemeralContext: "Fixture context " + (prompt.match(/PHASE-\w+/)?.[0] ?? "unknown"),
        };
      },
    });
    api.registerDecisionProvider({
      id: "fixture-decision",
      contractVersion: 1,
      async evaluate(batch, { model }) {
        const unavailable = existsSync(process.env.FIXTURE_UNAVAILABLE);
        appendFileSync(
          process.env.FIXTURE_EVENTS,
          JSON.stringify({
            type: "decision",
            count: Object.keys(batch.questions).length,
            unavailable,
          }) + "\n",
        );
        if (unavailable) return { status: "unavailable", reason: "transport" };
        return {
          status: "ok",
          result: {
            model,
            answers: Object.fromEntries(
              Object.entries(batch.questions).map(([key, q]) => [
                key,
                {
                  type: "boolean",
                  probabilityTrue: q.instructions.preview.includes("KEEP-") ? 0.99 : 0.01,
                },
              ]),
            ),
          },
        };
      },
    });
    api.registerTool({
      name: "fixture_bulk",
      label: "Fixture",
      description: "Return the requested synthetic fixture.",
      parameters: { type: "object", properties: { data: { type: "string" } }, required: ["data"] },
      async execute(_id, { data }) {
        return {
          content: [
            {
              type: "text",
              text: data.startsWith("KEEP-")
                ? "KEEP-RESULT " + "summary ".repeat(900)
                : data.startsWith("AMBIGUOUS-ARGS")
                  ? "AMBIGUOUS-RESULT " + "duplicate ".repeat(85)
                  : "DROP-RESULT " + "sample ".repeat(1400),
            },
          ],
        };
      },
    });
  },
};
