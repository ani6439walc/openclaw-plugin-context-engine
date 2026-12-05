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
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(payload.messages);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const first = requests.length === 1;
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
  cpSync(join(root, "dist/src/registry.js"), join(fixture, "registry.js"));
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
          models: [{ id: "mock", name: "Mock", contextWindow: 128000, maxTokens: 256 }],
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
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(sandbox, { recursive: true, force: true });
}
