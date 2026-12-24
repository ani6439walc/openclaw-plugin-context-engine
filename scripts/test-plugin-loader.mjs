import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const sandbox = mkdtempSync(join(root, ".loader-"));
const state = join(sandbox, "state");
const installed = join(sandbox, "context-engine");
const configPath = join(state, "openclaw.json");
const env = {
  PATH: process.env.PATH,
  HOME: sandbox,
  OPENCLAW_HOME: sandbox,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_WORKSPACE_DIR: join(sandbox, "workspace"),
  FIXTURE_TIMINGS: join(sandbox, "timings"),
  FIXTURE_TOOL_RECEIPT: join(sandbox, "tool-events"),
  XDG_CACHE_HOME: join(sandbox, "cache"),
  TMPDIR: join(sandbox, "tmp"),
  NO_COLOR: "1",
};
async function run(...args) {
  console.log("openclaw", ...args);
  const result = await promisify(execFile)(
    process.execPath,
    [join(root, "node_modules/openclaw/openclaw.mjs"), ...args],
    {
      cwd: sandbox,
      env,
      encoding: "utf8",
      timeout: 90_000,
    },
  );
  assert.doesNotMatch(
    result.stderr,
    /context-engine failed during load|degraded to "legacy"|turn advancement failed/i,
  );
  return result.stdout;
}

const requests = [];
const attempts = [];
let rejectAll = false;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(payload.messages);
  attempts.push({ model: payload.model, messages: payload.messages });
  if (rejectAll || payload.model === "grok-4.7") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "model not found", code: "model_not_found" } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  // The first turn and the first failover attempt each make one tool call.
  const first = attempts.filter((attempt) => attempt.model === payload.model).length === 1;
  const delta = first
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call1",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: join(env.OPENCLAW_WORKSPACE_DIR, "fixture.txt") }),
            },
          },
        ],
      }
    : { role: "assistant", content: "ack" };
  for (const [part, finish_reason] of [
    [delta, null],
    [{}, first ? "tool_calls" : "stop"],
  ]) {
    res.write(
      "data: " +
        JSON.stringify({
          id: "chatcmpl-local",
          object: "chat.completion.chunk",
          created: 1,
          model: "mock",
          choices: [{ index: 0, delta: part, finish_reason }],
        }) +
        "\n\n",
    );
  }
  res.end("data: [DONE]\n\n");
});
try {
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(env.TMPDIR, { mode: 0o700 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  mkdirSync(env.OPENCLAW_WORKSPACE_DIR);
  writeFileSync(join(env.OPENCLAW_WORKSPACE_DIR, "fixture.txt"), "fixture tool result");
  mkdirSync(installed);
  for (const file of ["dist", "package.json", "openclaw.plugin.json"])
    cpSync(join(root, file), join(installed, file), { recursive: true });
  const fixture = join(sandbox, "fixture");
  mkdirSync(fixture);
  writeFileSync(
    join(fixture, "package.json"),
    JSON.stringify({
      name: "context-fixture",
      version: "1.0.0",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  writeFileSync(
    join(fixture, "openclaw.plugin.json"),
    JSON.stringify({
      id: "context-fixture",
      configSchema: { type: "object", properties: {}, additionalProperties: false },
    }),
  );
  cpSync(join(root, "scripts/fixture.mjs"), join(fixture, "index.js"));
  cpSync(join(root, "dist/registry.js"), join(fixture, "registry.js"));
  const config = {
    agents: {
      defaults: {
        workspace: env.OPENCLAW_WORKSPACE_DIR,
        model: { primary: "fixture/mock" },
        skipBootstrap: true,
      },
    },
    models: {
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: "local-fixture",
          api: "openai-completions",
          models: ["mock", "grok-4.7", "muse-spark-1.3"].map((id) => ({
            id,
            name: id,
            contextWindow: 128000,
            maxTokens: 256,
          })),
        },
      },
    },
    tools: { allow: ["read"] },
    plugins: {
      allow: ["context-engine", "context-fixture", "openai"],
      load: { paths: [installed, fixture] },
      slots: { contextEngine: "context-engine" },
      entries: {
        "context-engine": { enabled: true, config: {}, hooks: { allowConversationAccess: true } },
        "context-fixture": { enabled: true, hooks: { allowConversationAccess: true } },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  assert.equal(JSON.parse(await run("config", "validate", "--json")).valid, true);
  const { plugin } = JSON.parse(
    await run("plugins", "info", "context-engine", "--json", "--runtime"),
  );
  assert.equal(plugin.status, "loaded");
  assert.ok(plugin.hookCount >= 4, "The conversation-access grant must allow all lifecycle hooks");
  assert.deepEqual(plugin.contextEngineIds, ["context-engine"]);
  assert.equal(plugin.activationReason, "selected context engine slot");
  assert.equal(plugin.source, join(installed, "dist/index.js"));
  assert.equal(JSON.parse(readFileSync(join(root, "openclaw.plugin.json"))).kind, "context-engine");
  const sessionId = "985ba302-131f-4e02-a455-11cadc2d93a3";
  for (const turn of ["ONE", "TWO"]) {
    const before = requests.length;
    await run("agent", "--local", "--session-id", sessionId, "--message", "TURN-" + turn, "--json");
    const sent = requests
      .slice(before)
      .find((messages) => JSON.stringify(messages).includes("EVIDENCE-" + turn));
    assert.ok(sent, "Model must receive ephemeral evidence on turn " + turn);
    assert.match(JSON.stringify(sent), /openclaw_turn_context/);
    for (const id of ["hindsight-memory", "skill-harness"])
      assert.ok(JSON.stringify(sent).includes(id + "-EVIDENCE-" + turn));
    if (turn === "TWO") {
      assert.match(JSON.stringify(sent), /TURN-ONE/);
      assert.doesNotMatch(JSON.stringify(sent), /EVIDENCE-ONE/);
    }
  }

  const timings = readFileSync(env.FIXTURE_TIMINGS, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const yields = timings.filter((t) => t.id === "promptHook");
  assert.equal(yields.length, 2);
  for (const elapsed of yields.map((t) => t.elapsed))
    assert.ok(elapsed < 1, "hook yield took " + elapsed + "ms");
  for (const turn of ["ONE", "TWO"]) {
    const runs = timings.filter((t) => t.turn === turn);
    assert.equal(runs.length, 2);
    assert.ok(
      Math.max(...runs.map((r) => r.start)) < Math.min(...runs.map((r) => r.end)),
      "Contributors must overlap",
    );
    const duration = Math.max(...runs.map((r) => r.end)) - Math.min(...runs.map((r) => r.start));
    assert.ok(duration < 190, "120ms contributors took " + duration + "ms");
    console.log("Turn " + turn + " contributor span " + duration.toFixed(1) + " ms");
  }
  console.log("Dynamic hook yield " + yields.map((t) => t.elapsed.toFixed(3) + " ms").join(", "));
  const shared = new DatabaseSync(join(state, "state/openclaw.sqlite"), { readOnly: true });
  try {
    const receipts = shared
      .prepare(
        "SELECT entry_key, value_json FROM plugin_state_entries WHERE plugin_id = 'context-engine'",
      )
      .all();
    assert.equal(receipts.length, 2);
    for (const receipt of receipts) {
      assert.match(receipt.entry_key, /^[a-f0-9]{64}$/);
      assert.equal(JSON.parse(receipt.value_json), true);
    }
  } finally {
    shared.close();
  }
  assert.equal(readFileSync(env.FIXTURE_TOOL_RECEIPT, "utf8"), "read\n");
  assert.ok(requests.length >= 3, "The provider should see the first tool loop and the next turn");
  assert.match(JSON.stringify(requests[1]), /EVIDENCE-ONE/);
  const db = new DatabaseSync(join(state, "agents/main/agent/openclaw-agent.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(
        "SELECT event_json, event_zstd FROM transcript_events WHERE session_id = ? ORDER BY seq",
      )
      .all(sessionId);
    const transcript = rows.map((row) =>
      JSON.parse(row.event_json ?? zstdDecompressSync(row.event_zstd).toString()),
    );
    const users = transcript.map((event) => event.message).filter((msg) => msg?.role === "user");
    assert.equal(users.length, 2);
    for (const user of users)
      assert.match(
        JSON.stringify(user.__openclaw?.modelPromptProjection ?? ""),
        /static projection fixture/,
      );
    assert.doesNotMatch(JSON.stringify(transcript), /openclaw_turn_context|EVIDENCE-(ONE|TWO)/);
    console.log(
      "Validated selected slot, two turns including a tool call, canonical turns and their persisted projections.",
    );
  } finally {
    db.close();
  }

  // Failover must assemble again for the model that answers, and notes must stay ephemeral.
  config.agents.defaults.model = {
    primary: "fixture/grok-4.7",
    fallbacks: ["fixture/muse-spark-1.3"],
  };
  config.plugins.entries["context-engine"].config = {
    modelGuidance: { enabled: true, agents: ["main"] },
    runtimeContext: { enabled: true, agents: ["main"] },
    compaction: { enabled: true },
  };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const { GUIDANCE } = await import(new URL("../dist/model-guidance.js", import.meta.url));
  attempts.length = 0;
  const failoverId = "2f1d7c52-6d5b-4a55-9b1c-0a2f5c7f9e11";
  const failoverTurn = (message) =>
    run("agent", "--local", "--session-id", failoverId, "--message", message, "--json");
  // A turn that fails on every model leaves an unanswered message at the end of the history.
  rejectAll = true;
  await assert.rejects(failoverTurn("LOST-TURN"));
  rejectAll = false;
  assert.ok(attempts.some((attempt) => attempt.model === "muse-spark-1.3"));
  attempts.length = 0;
  await failoverTurn("TURN-ONE");
  const notesOf = ({ messages }) =>
    messages.map((m) => JSON.stringify(m)).filter((m) => m.includes("<model_guidance>"));
  const quoted = (text) => JSON.stringify(text).slice(1, -1);
  const failed = attempts.filter((attempt) => attempt.model === "grok-4.7");
  const answered = attempts.filter((attempt) => attempt.model === "muse-spark-1.3");
  assert.ok(failed.length >= 1, "The primary model must be attempted first");
  assert.equal(answered.length, 2, "The fallback model must run its tool loop");
  for (const [group, own, other] of [
    [failed, "grok", "muse"],
    [answered, "muse", "grok"],
  ])
    for (const attempt of group) {
      const notes = notesOf(attempt);
      assert.equal(notes.length, 1, "Each request carries one set of notes");
      assert.ok(notes[0].includes(quoted(GUIDANCE[own])));
      assert.ok(!JSON.stringify(attempt.messages).includes(quoted(GUIDANCE[other])));
      assert.ok(notes[0].includes(quoted(JSON.stringify({ model: attempt.model }).slice(0, -1))));
      assert.equal(JSON.parse(notes[0]).role, "user");
      // The transport can merge adjacent user messages, so compare offsets in the request.
      const position = (text) => JSON.stringify(attempt.messages).indexOf(text);
      assert.ok(position("LOST-TURN") >= 0, "The unanswered message must stay in the history");
      assert.ok(position("LOST-TURN") < position("<model_guidance>"), "Notes follow old input");
      assert.ok(position("<model_guidance>") < position("TURN-ONE"), "Notes precede new input");
      assert.ok(!JSON.stringify(attempt.messages).includes("contextEngineNotes"));
    }
  assert.deepEqual(notesOf(answered[1]), notesOf(answered[0]), "Notes must survive a tool loop");
  const failoverDb = new DatabaseSync(join(state, "agents/main/agent/openclaw-agent.sqlite"), {
    readOnly: true,
  });
  try {
    const stored = failoverDb
      .prepare("SELECT event_json, event_zstd FROM transcript_events WHERE session_id = ?")
      .all(failoverId)
      .map((row) => row.event_json ?? zstdDecompressSync(row.event_zstd).toString());
    assert.ok(
      stored.some((event) => event.includes("openclaw.system-prompt")),
      "The host must have stored its system prompt for this check to mean anything",
    );
    for (const event of stored) {
      assert.doesNotMatch(event, /openclaw_turn_context|<model_guidance>|<runtime_context>/);
      for (const text of Object.values(GUIDANCE)) assert.ok(!event.includes(quoted(text)));
    }
  } finally {
    failoverDb.close();
  }
  console.log("Validated per-model guidance through failover, a tool loop and the transcript.");
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(sandbox, { recursive: true, force: true });
}
