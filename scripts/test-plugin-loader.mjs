import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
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
const cli = join(root, "node_modules/openclaw/openclaw.mjs");
const LOAD_ERROR =
  /context-engine failed during load|degraded to "legacy"|turn advancement failed/i;
async function run(...args) {
  console.log("openclaw", ...args);
  const result = await promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: sandbox,
    env,
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.doesNotMatch(result.stderr, LOAD_ERROR);
  return result.stdout;
}
/** Runs of one Gateway share a plugin instance and its hooks, as they do in production. */
async function startGateway() {
  const { port } = config.gateway;
  const gateway = spawn(process.execPath, [cli, "gateway", "run"], { cwd: sandbox, env });
  let output = "";
  for (const stream of [gateway.stdout, gateway.stderr])
    stream.on("data", (chunk) => (output += chunk));
  const exited = once(gateway, "exit");
  const stop = async () => {
    gateway.kill("SIGTERM");
    if (!(await Promise.race([exited, sleep(15_000)]))) {
      gateway.kill("SIGKILL");
      await exited;
    }
    assert.doesNotMatch(output, LOAD_ERROR);
  };
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(250)) {
    if (gateway.exitCode !== null) break;
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`).catch(() => undefined);
    if (ready?.ok) return stop;
  }
  await stop();
  throw new Error("The Gateway did not start:\n" + output.slice(-2000));
}

let config;
let stopGateway;
const requests = [];
const attempts = [];
let rejectAll = false;
// Replies for the next accepted requests: a tool call, or no content at all. Then "ack".
const replies = ["tool"];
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
  const reply = replies.shift();
  const delta =
    reply === "tool"
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call1",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({
                  path: join(env.OPENCLAW_WORKSPACE_DIR, "fixture.txt"),
                }),
              },
            },
          ],
        }
      : { role: "assistant", content: reply === "empty" ? "" : "ack" };
  for (const [part, finish_reason] of [
    [delta, null],
    [{}, reply === "tool" ? "tool_calls" : "stop"],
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
  config = {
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
  // With this limit, the third user message of a direct chat pushes out the two before it.
  config.channels = { telegram: { enabled: false, dmHistoryLimit: 1 } };
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await promisify(probe.close.bind(probe))();
  const auth = { mode: "token", token: "local-fixture" };
  config.gateway = { mode: "local", bind: "loopback", port, auth };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  stopGateway = await startGateway();
  const { GUIDANCE } = await import(new URL("../dist/model-guidance.js", import.meta.url));
  const failoverKey = "agent:main:telegram:direct:1";
  const failoverTurn = (message) =>
    run("agent", "--session-key", failoverKey, "--message", message, "--json");
  const quoted = (text) => JSON.stringify(text).slice(1, -1);
  const occurrences = (text, part) => text.split(part).length - 1;
  function checkNotes({ model, messages }, input) {
    const sent = JSON.stringify(messages);
    const [own, other] = model === "grok-4.7" ? ["grok", "muse"] : ["muse", "grok"];
    assert.equal(occurrences(sent, "<model_guidance>"), 1, "Each request carries one set of notes");
    assert.equal(occurrences(sent, "<runtime_context>"), 1);
    assert.ok(sent.includes(quoted(GUIDANCE[own])));
    assert.ok(!sent.includes(quoted(GUIDANCE[other])));
    assert.ok(sent.includes(quoted(JSON.stringify({ model }).slice(0, -1))));
    const holder = messages.find((m) => JSON.stringify(m).includes("<model_guidance>"));
    assert.equal(holder.role, "user");
    // The transport can merge adjacent user messages, so compare offsets in the request.
    assert.ok(sent.indexOf("<model_guidance>") < sent.indexOf(input), "Notes precede new input");
    assert.ok(!sent.includes("contextEngineNotes"));
    return sent;
  }
  const by = (model) => attempts.filter((attempt) => attempt.model === model);
  attempts.length = 0;
  replies.push("tool");
  await failoverTurn("TURN-ONE");
  assert.ok(by("grok-4.7").length >= 1, "The primary model must be attempted first");
  assert.equal(by("muse-spark-1.3").length, 2, "The fallback model must run its tool loop");
  for (const attempt of attempts) checkNotes(attempt, "TURN-ONE");

  attempts.length = 0;
  replies.push("tool");
  await failoverTurn("TURN-TWO");
  assert.equal(by("muse-spark-1.3").length, 2, "The fallback model must run its tool loop");
  for (const attempt of attempts) {
    const sent = checkNotes(attempt, "TURN-TWO");
    if (attempt.model === "grok-4.7")
      assert.ok(sent.includes("TURN-ONE"), "The older message must be in the history");
    if (sent.includes("TURN-ONE"))
      assert.ok(sent.lastIndexOf("TURN-ONE") < sent.indexOf("<model_guidance>"));
  }

  // The fallback attempt loses all older input. Its empty answer makes the host retry in the
  // same run with another prompt, and that retry runs a tool loop.
  attempts.length = 0;
  replies.push("empty", "tool");
  await failoverTurn("TURN-THREE");
  assert.equal(by("muse-spark-1.3").length, 3, "The fallback model must retry and use a tool");
  for (const attempt of attempts) {
    const sent = checkNotes(attempt, "TURN-THREE");
    if (attempt.model === "muse-spark-1.3")
      assert.doesNotMatch(sent, /TURN-ONE|TURN-TWO/, "The older input must be gone");
  }

  // A turn that fails on every model leaves an unanswered message without any run ID. The next
  // turn is still known to be new, because the plugin saw that run.
  rejectAll = true;
  await assert.rejects(failoverTurn("LOST-TURN"));
  rejectAll = false;
  attempts.length = 0;
  await failoverTurn("TURN-FOUR");
  assert.equal(by("muse-spark-1.3").length, 1);
  for (const attempt of attempts) {
    const sent = checkNotes(attempt, "TURN-FOUR");
    if (attempt.model === "grok-4.7")
      assert.ok(sent.includes("LOST-TURN"), "The unanswered message must stay in the history");
    if (sent.includes("LOST-TURN"))
      assert.ok(sent.lastIndexOf("LOST-TURN") < sent.indexOf("<model_guidance>"));
  }
  await stopGateway();
  stopGateway = undefined;
  const failoverDb = new DatabaseSync(join(state, "agents/main/agent/openclaw-agent.sqlite"), {
    readOnly: true,
  });
  try {
    const stored = failoverDb
      .prepare("SELECT event_json, event_zstd FROM transcript_events WHERE session_id <> ?")
      .all(sessionId)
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
  console.log(
    "Validated notes in a Gateway through failover, lost history, a retry, tool loops and a failed turn.",
  );
} finally {
  await stopGateway?.().catch(console.error);
  server.closeAllConnections();
  server.close();
  rmSync(sandbox, { recursive: true, force: true });
}
