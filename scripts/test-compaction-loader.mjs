import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const home = mkdtempSync("/tmp/context-compaction-");
const state = join(home, "state"),
  workspace = join(home, "workspace"),
  installed = join(home, "context-engine"),
  fixture = join(home, "compaction-fixture");
const env = {
  HOME: home,
  OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: join(state, "openclaw.json"),
  OPENCLAW_WORKSPACE_DIR: workspace,
  PATH: process.env.PATH,
  TMPDIR: join(home, "tmp"),
  XDG_CACHE_HOME: join(home, "cache"),
  OPENCLAW_DISABLE_BONJOUR: "1",
  FIXTURE_EVENTS: join(home, "events"),
  FIXTURE_UNAVAILABLE: join(home, "unavailable"),
  NO_COLOR: "1",
};
const cli = join(root, "node_modules/openclaw/openclaw.mjs"),
  key = "agent:main:compaction-fixture";
async function run(...args) {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: home,
    env,
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.doesNotMatch(stderr, /degraded to "legacy"|failed during load|turn advancement failed/i);
  return JSON.parse(stdout);
}
let phase = "",
  step = 0,
  summaryRequestsObserved = 0,
  anchor;
const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requests.push({ phase, messages: body.messages });
  const data =
    step === 0 ? "DROP-ARGS " + "payload ".repeat(1400) : "KEEP-ARGS " + "material ".repeat(700);
  let call;
  if ((phase === "ONE" || phase === "BYTES") && step < 2)
    call = { name: "fixture_bulk", arguments: JSON.stringify({ data }) };
  if (phase === "HISTORY" && step === 0)
    call = {
      name: "sessions_history",
      arguments: JSON.stringify({
        sessionKey: key,
        sessionId: anchor.sessionId,
        messageId: anchor.entryId,
        includeTools: true,
        limit: 1,
      }),
    };
  step++;
  const activePromptText = JSON.stringify(body.messages?.at(-1) ?? "");
  const isCompactionSummaryRequest =
    !call &&
    activePromptText.includes("## Goal") &&
    activePromptText.includes("## Exact identifiers");
  if (isCompactionSummaryRequest) summaryRequestsObserved++;
  const delta = call
    ? {
        role: "assistant",
        tool_calls: [
          { index: 0, id: phase.toLowerCase() + "-call" + step, type: "function", function: call },
        ],
      }
    : {
        role: "assistant",
        content: isCompactionSummaryRequest
          ? [
              "## Goal",
              "Condensed fixture history for the next turn.",
              "## Pending asks",
              "None.",
              "## In progress",
              "None.",
              "## Next",
              "Continue the fixture turn.",
              "## Done",
              "Completed earlier fixture turns.",
              "## Decisions",
              "Use native runtime fallback compaction.",
              "## Constraints",
              "None.",
              "## Exact identifiers",
              "agent:main:compaction-fixture",
              "## Unverified",
              "None.",
            ].join("\n")
          : "ack",
      };
  // Parallel calls share the assistant timestamp, tool name and payload. Their
  // rewritten IDs cannot disambiguate the two canonical argument anchors.
  if (phase === "ONE" && step === 1)
    for (const index of [1, 2])
      delta.tool_calls.push({
        index,
        id: "ambiguous-call-" + index,
        type: "function",
        function: {
          name: "fixture_bulk",
          arguments: JSON.stringify({ data: "AMBIGUOUS-ARGS " + "same ".repeat(200) }),
        },
      });
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "local",
        object: "chat.completion",
        model: "mock",
        choices: [{ index: 0, message: delta, finish_reason: "stop" }],
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [part, finish_reason] of [
    [delta, null],
    [{}, call ? "tool_calls" : "stop"],
  ])
    res.write(
      "data: " +
        JSON.stringify({
          id: "local",
          object: "chat.completion.chunk",
          created: 1,
          model: "mock",
          choices: [{ index: 0, delta: part, finish_reason }],
        }) +
        "\n\n",
    );
  res.end("data: [DONE]\n\n");
});
function rows(file, query, ...args) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(query).all(...args);
  } finally {
    db.close();
  }
}
function transcript(id) {
  return rows(
    join(state, "agents/main/agent/openclaw-agent.sqlite"),
    "SELECT event_json,event_zstd FROM transcript_events WHERE session_id=? ORDER BY seq",
    id,
  ).map((r) => JSON.parse(r.event_json ?? zstdDecompressSync(r.event_zstd).toString()));
}
function states() {
  return rows(
    join(state, "state/openclaw.sqlite"),
    "SELECT value_json FROM plugin_state_entries WHERE plugin_id='context-engine' AND namespace='compaction-state'",
  ).map((r) => JSON.parse(r.value_json));
}
function events() {
  return readFileSync(env.FIXTURE_EVENTS, "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
}
async function turn(name, suffix = "", sessionKey = key) {
  phase = name;
  step = 0;
  await run(
    "agent",
    "--session-key",
    sessionKey,
    "--message",
    "PHASE-" + name + " " + suffix,
    "--json",
  );
  const sent = requests.filter((r) => r.phase === name);
  assert.ok(sent.length, "model received " + name);
  return sent.map((r) => r.messages);
}
let gateway,
  exit,
  log = "";
try {
  for (const dir of [state, workspace, env.TMPDIR, installed, fixture])
    mkdirSync(dir, { mode: 0o700 });
  symlinkSync(join(root, "node_modules"), join(home, "node_modules"), "dir");
  for (const f of ["dist", "package.json", "openclaw.plugin.json"])
    cpSync(join(root, f), join(installed, f), { recursive: true });
  cpSync(join(root, "dist/registry.js"), join(fixture, "registry.js"));
  cpSync(join(root, "scripts/compaction-fixture.mjs"), join(fixture, "index.js"));
  writeFileSync(
    join(fixture, "package.json"),
    JSON.stringify({
      name: "compaction-fixture",
      version: "1.0.0",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  writeFileSync(
    join(fixture, "openclaw.plugin.json"),
    JSON.stringify({
      id: "compaction-fixture",
      contracts: { tools: ["fixture_bulk"], decisionProviders: ["fixture-decision"] },
      decisionModels: [{ provider: "fixture-decision", id: "score", name: "Fixture" }],
      configSchema: { type: "object", properties: {}, additionalProperties: false },
    }),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  env.OPENCLAW_GATEWAY_PORT = String(port);
  const config = {
    gateway: {
      mode: "local",
      port,
      bind: "loopback",
      auth: { mode: "token", token: "isolated-compaction-fixture-token" },
      controlUi: { enabled: false },
    },
    update: { checkOnStart: false },
    cron: { enabled: false },
    browser: { enabled: false },
    discovery: { mdns: { mode: "off" } },
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        model: { primary: "fixture/mock" },
        decisionModel: "fixture-decision/score",
        compaction: { keepRecentTokens: 2000, reserveTokens: 2000 },
      },
    },
    models: {
      providers: {
        fixture: {
          baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
          apiKey: "fixture",
          api: "openai-completions",
          models: [{ id: "mock", name: "Mock", contextWindow: 128000, maxTokens: 2048 }],
        },
      },
    },
    tools: { toolSearch: false, allow: ["fixture_bulk", "sessions_history"] },
    plugins: {
      allow: ["context-engine", "compaction-fixture", "openai"],
      load: { paths: [installed, fixture] },
      slots: { contextEngine: "context-engine" },
      entries: {
        "context-engine": {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: {
            compaction: {
              enabled: true,
              minReclaimedTokens: 500,
              minProtectedMessages: 2,
              maxProtectedShare: 0.1,
              keepRecentTokens: 4000,
            },
          },
        },
        "compaction-fixture": { enabled: true, hooks: { allowConversationAccess: true } },
      },
    },
  };
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  async function startFixtureGateway() {
    gateway = spawn(process.execPath, [cli, "gateway", "run", "--port", String(port)], {
      env,
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    exit = once(gateway, "exit");
    for (const stream of [gateway.stdout, gateway.stderr])
      stream.on("data", (chunk) => {
        log = (log + chunk).slice(-16000);
      });
    let ready = false;
    for (let n = 0; n < 300 && gateway.exitCode === null; n++) {
      try {
        if ((await fetch("http://127.0.0.1:" + port + "/readyz")).ok) {
          ready = true;
          break;
        }
      } catch {}
      await delay(200);
    }
    assert.ok(ready, "isolated gateway readiness: " + log);
  }
  await startFixtureGateway();
  const one = await turn("ONE");
  assert.equal(one.length, 3, "two consecutive tool calls");
  assert.equal(events().filter((e) => e.type === "prepare" && e.turn === "PHASE-ONE").length, 1);
  for (const [i, m] of one.entries()) {
    assert.match(JSON.stringify(m), /Fixture context PHASE-ONE/);
    if (i) assert.deepEqual(m.slice(0, one[i - 1].length), one[i - 1], "mid-turn request prefix");
  }
  await turn("TAIL", "recent ".repeat(2000));
  const sessionEntry = () =>
    JSON.parse(
      rows(
        join(state, "agents/main/agent/openclaw-agent.sqlite"),
        "SELECT entry_json FROM session_nodes WHERE session_key=?",
        key,
      )[0].entry_json,
    );
  const session = sessionEntry();
  assert.ok(session?.sessionId);
  const original = transcript(session.sessionId);
  phase = "COMPACT";
  step = 0;
  const compact = (sessionKey = key) => run("sessions", "compact", sessionKey, "--json");
  const selective = await compact();

  assert.equal(selective.result?.details?.mode, "jev-selective", JSON.stringify(selective));
  const [saved] = states();
  const callId = (marker) =>
    original
      .flatMap((e) => (e.message?.role === "assistant" ? e.message.content : []))
      .find((b) => b.type === "toolCall" && b.arguments?.data?.startsWith(marker))?.id;
  const drop = callId("DROP-"),
    keep = callId("KEEP-");
  assert.ok(drop && keep);
  assert.ok(saved.prunedToolResults[drop] && saved.prunedToolCalls[drop]);
  assert.ok(!saved.prunedToolResults[keep] && !saved.prunedToolCalls[keep]);
  anchor = { sessionId: session.sessionId, entryId: saved.prunedToolResults[drop].entryId };
  const after = transcript(session.sessionId);
  assert.deepEqual(after, original);
  assert.match(JSON.stringify(after.find((e) => e.id === anchor.entryId)), /DROP-RESULT/);
  const updated = sessionEntry();
  assert.ok(updated.compactionCount > (session.compactionCount ?? 0));
  assert.equal(updated.totalTokensFresh, true);
  const [projected] = await turn("NEXT");
  const wire = JSON.stringify(projected);
  assert.match(wire, /KEEP-ARGS/);
  assert.match(wire, /KEEP-RESULT/);
  assert.ok(
    !/DROP-ARGS|DROP-RESULT/.test(wire),
    "rewritten calls and results must both receive anchors",
  );
  const outgoingCalls = projected.flatMap((m) => m.tool_calls ?? []);
  const rewritten = outgoingCalls.find((c) =>
    JSON.parse(c.function.arguments)._compacted?.includes(saved.prunedToolCalls[drop].entryId),
  );
  assert.ok(rewritten && rewritten.id !== drop, "the provider rewrote the low-score canonical ID");
  assert.ok(
    projected.some(
      (m) =>
        m.role === "tool" &&
        m.tool_call_id === rewritten.id &&
        JSON.stringify(m.content).includes(anchor.entryId),
    ),
  );
  const ambiguous = Object.entries(saved.prunedToolCalls).filter(([id]) =>
    id.startsWith("ambiguous-call-"),
  );
  assert.equal(ambiguous.length, 2);
  assert.equal(ambiguous[0][1].replayFingerprint, ambiguous[1][1].replayFingerprint);
  assert.ok(ambiguous[0][1].replayFingerprint);
  const verbatim = outgoingCalls.filter((c) =>
    JSON.parse(c.function.arguments).data?.startsWith("AMBIGUOUS-ARGS"),
  );
  assert.equal(verbatim.length, 2);
  assert.ok(verbatim.every((c) => !saved.prunedToolCalls[c.id]));
  assert.match(wire, /includeTools=true, limit=1/);
  gateway.kill("SIGTERM");
  await exit;
  await startFixtureGateway();
  const [cold] = await turn("COLD");
  const idx = projected.findIndex((m) => JSON.stringify(m).includes("Fixture context PHASE-NEXT"));
  assert.ok(idx > 2);
  for (let i = 0; i < idx; i++)
    assert.ok(
      JSON.stringify(cold[i]) === JSON.stringify(projected[i]),
      "cold process prefix mismatch at message " + i,
    );
  const history = await turn("HISTORY");
  const toolMessage = history.at(-1).findLast((m) => m.role === "tool");
  const output =
    typeof toolMessage?.content === "string"
      ? toolMessage.content
      : toolMessage?.content?.[0]?.text;
  const retrieved = JSON.parse(output);
  assert.equal(retrieved.messages.length, 1);
  const text = retrieved.messages[0].content[0].text;
  const canonicalText = original.find((e) => e.id === anchor.entryId).message.content[0].text;
  assert.ok(canonicalText.length > 4000);
  assert.equal(text, canonicalText.slice(0, 4000) + "\n…(truncated)…");
  writeFileSync(env.FIXTURE_UNAVAILABLE, "1");
  phase = "FALLBACK";
  step = 0;
  const fallback = await compact();
  assert.ok(fallback.compacted, JSON.stringify(fallback));
  assert.equal(
    fallback.result?.details?.mode,
    "jev-deterministic-fallback",
    "expected deterministic degradation when Decision API is unavailable and bulky tool results remain",
  );
  assert.ok(events().some((e) => e.type === "decision" && e.unavailable));
  assert.equal(states().length, 1);
  rmSync(env.FIXTURE_UNAVAILABLE);
  const decisionCount = () => events().filter((e) => e.type === "decision").length;
  const textKey = key + "-text";
  await turn("TEXT", "text only ".repeat(1600), textKey);
  await turn("TEXTTAIL", "recent ".repeat(1600), textKey);
  const beforeText = decisionCount();
  const beforeTextSummaries = summaryRequestsObserved;
  const textFallback = await compact(textKey);
  assert.ok(textFallback.compacted);
  assert.ok(
    summaryRequestsObserved > beforeTextSummaries,
    "expected native checkpoint summary request during text fallback",
  );
  assert.equal(decisionCount(), beforeText);
  const [postFallback] = await turn("POSTFALLBACK", "verify recall hint", textKey);
  const postFallbackWire = JSON.stringify(postFallback);
  assert.match(postFallbackWire, /\[Compacted history:/);
  assert.ok(postFallbackWire.includes(textKey), "recall hint must include current sessionKey");
  assert.match(postFallbackWire, /conversationOnly:true/);
  assert.match(postFallbackWire, /maxChars<=64000/);
  const textSession = JSON.parse(
    rows(
      join(state, "agents/main/agent/openclaw-agent.sqlite"),
      "SELECT entry_json FROM session_nodes WHERE session_key=?",
      textKey,
    )[0].entry_json,
  );
  assert.doesNotMatch(
    JSON.stringify(transcript(textSession.sessionId)),
    /\[Compacted history:/,
    "recall hint must remain ephemeral and never be persisted in the canonical transcript",
  );
  const byteKey = key + "-bytes";
  await turn("BYTES", "", byteKey);
  await turn("BYTESTAIL", "recent ".repeat(2000), byteKey);
  assert.equal((await compact(byteKey)).result?.details?.mode, "jev-selective");
  assert.equal(states().length, 2);
  // Cold-restart control without maxActiveTranscriptBytes: older retained tool output is still sent.
  gateway.kill("SIGTERM");
  await exit;
  await startFixtureGateway();
  const [unbounded] = await turn("UNBOUNDED", "", byteKey);
  const unboundedWire = JSON.stringify(unbounded);
  assert.match(unboundedWire, /KEEP-RESULT/);
  assert.match(unboundedWire, /PHASE-UNBOUNDED/);
  gateway.kill("SIGTERM");
  await exit;
  config.agents.defaults.compaction.maxActiveTranscriptBytes = 1;
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  await startFixtureGateway();
  // Same cold-restart condition with maxActiveTranscriptBytes=1: boundContextEngineAssembly
  // trims older history while preserving the current turn.
  const [bounded] = await turn("BOUNDED", "", byteKey);
  const boundedWire = JSON.stringify(bounded);
  assert.ok(!/KEEP-RESULT/.test(boundedWire), "maxActiveTranscriptBytes must trim older history");
  assert.match(boundedWire, /PHASE-BOUNDED/);
  // First post-cap manual compact degrades deterministically on remaining bulky tool results;
  // a follow-up manual compact falls back to native runtime compaction and clears saved state.
  const byteDegraded = await compact(byteKey);
  assert.equal(byteDegraded.result?.details?.mode, "jev-deterministic-fallback");
  const beforeByteSummaries = summaryRequestsObserved;
  const byteFallback = await compact(byteKey);
  assert.ok(byteFallback.compacted);
  assert.ok(
    summaryRequestsObserved > beforeByteSummaries,
    "expected native checkpoint summary request during post-cap compact",
  );
  assert.equal(states().length, 1);
  console.log(
    JSON.stringify({
      modelCalls: one.length,
      contributorRuns: 1,
      selective: selective.result.details,
      tokensBefore: selective.result.tokensBefore,
      tokensAfter: selective.result.tokensAfter,
      canonicalEntries: original.length,
      prefixBytes: Buffer.byteLength(JSON.stringify(projected.slice(0, idx))),
      ambiguousCallsVerbatim: verbatim.length,
      rewrittenPairProjected: true,
      retrievedMessages: retrieved.messages.length,
      retrievedCanonicalChars: 4000,
      retrievedDisplayChars: text.length,
      compactionCount: updated.compactionCount,
      totalTokensFresh: updated.totalTokensFresh,
      tier2Compacted: fallback.compacted,
      textFallback: textFallback.compacted,
      transcriptBytesFallback: byteFallback.compacted,
    }),
  );
} catch (error) {
  console.error(log.slice(-4500));
  throw error;
} finally {
  if (gateway && gateway.exitCode === null) {
    gateway.kill("SIGTERM");
    await exit;
  }
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
}
