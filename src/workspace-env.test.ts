import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import plugin from "./index.js";
import { UnifiedContextEngine } from "./engine.js";
import { TURN_CONTEXT_REGISTRY_SYMBOL, getOrCreateTurnContextRegistry } from "./registry.js";
import {
  parseEnvNames,
  prepareWorkspaceEnv,
  resetWorkspaceEnvCache,
  setWorkspaceEnvIoForTests,
  type WorkspaceEnvConfig,
  type WorkspaceEnvIo,
} from "./workspace-env.js";

const CANARY = "super-secret-401-CANARY-value";
const CRED_CANARY = "credential-file-CANARY-do-not-read";
const COMMENT_CANARY = "COMMENT-CANARY-do-not-copy";
const dirs: string[] = [];

beforeEach(() => {
  resetWorkspaceEnvCache();
  setWorkspaceEnvIoForTests(undefined);
  delete (globalThis as Record<PropertyKey, unknown>)[TURN_CONTEXT_REGISTRY_SYMBOL];
});
afterEach(() => {
  resetWorkspaceEnvCache();
  setWorkspaceEnvIoForTests(undefined);
  delete (globalThis as Record<PropertyKey, unknown>)[TURN_CONTEXT_REGISTRY_SYMBOL];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ws-env-"));
  dirs.push(dir);
  return dir;
}

interface FakeFile {
  text?: string;
  mtimeMs: number;
  size: number;
  file?: boolean;
}

function fakeIo(files: Record<string, FakeFile>) {
  const reads: string[] = [];
  const stats: string[] = [];
  const io: WorkspaceEnvIo = {
    async stat(filePath) {
      stats.push(filePath);
      const file = files[filePath];
      if (!file) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { mtimeMs: file.mtimeMs, size: file.size, isFile: () => file.file !== false };
    },
    async readFile(filePath) {
      reads.push(filePath);
      const file = files[filePath];
      if (!file?.text || filePath.endsWith("ani.token")) throw new Error(`opened ${filePath}`);
      return file.text;
    },
  };
  return { io, reads, stats, files };
}

function cfg(extra: Partial<WorkspaceEnvConfig> = {}): WorkspaceEnvConfig {
  return {
    enabled: true,
    envFiles: [],
    credentialPaths: [],
    labels: {},
    ...extra,
  };
}

async function render(
  prompt: string,
  io: WorkspaceEnvIo,
  extra: Partial<WorkspaceEnvConfig> = {},
  messages: readonly { role?: string; content?: unknown }[] = [],
  agentId = "example",
  promptMissing = false,
): Promise<string | undefined> {
  return prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/app/.env"], ...extra }),
    agentId,
    prompt,
    promptMissing,
    messages,
    io,
  });
}

const ENV = "/app/.env";
const CRED = "/cfg/incident-claims/ani.token";

function sampleFiles(text = `UNIFI_API_KEY=${CANARY}\nGHOST_ADMIN_KEY=${CANARY}\n`): {
  files: Record<string, FakeFile>;
} {
  return {
    files: {
      [ENV]: { text, mtimeMs: 10, size: text.length, file: true },
      [CRED]: { text: CRED_CANARY, mtimeMs: 10, size: 4, file: true },
    },
  };
}

it("parses quote-aware names and never emits a key hidden inside a multiline secret", () => {
  const text = [
    `# ${COMMENT_CANARY}`,
    'REAL_KEY="hello',
    "FAKE_KEY=123",
    `still ${CANARY}"`,
    "OTHER_KEY=ok",
    "export QUOTED='line",
    "INNER_KEY=1",
    "end'",
    'ESCAPED="a \\" FAKE_KEY=9"',
    "NEXT_KEY=1",
    "# FAKE_KEY=123",
    "lower_key=no",
  ].join("\n");
  expect(parseEnvNames(text)).toEqual(["REAL_KEY", "OTHER_KEY", "QUOTED", "ESCAPED", "NEXT_KEY"]);
});

it("stays silent when disabled, for another agent, or on a cold casual chat", async () => {
  const { io, reads, stats } = fakeIo(sampleFiles().files);
  expect(
    await prepareWorkspaceEnv({
      config: cfg({ enabled: false, envFiles: [ENV], credentialPaths: [CRED] }),
      agentId: "example",
      prompt: "401 unauthorized password",
      messages: [],
      io,
    }),
  ).toBeUndefined();
  expect(
    await prepareWorkspaceEnv({
      config: cfg({ envFiles: [ENV], agents: ["main"] }),
      agentId: "example",
      prompt: "401",
      messages: [],
      io,
    }),
  ).toBeUndefined();
  expect(await render("what is the weather tomorrow", io)).toBeUndefined();
  expect(await render("how do I pick a keyboard", io)).toBeUndefined();
  expect(await render("the author of the book", io)).toBeUndefined();
  expect(await render("tokenizer design notes", io)).toBeUndefined();
  expect(await render("unifi is down", io)).toBeUndefined();
  expect(stats).toEqual([]);
  expect(reads).toEqual([]);
});

it("injects discovered names and config labels, never values or comments", async () => {
  const text = [
    `# ${COMMENT_CANARY}`,
    `UNIFI_API_KEY=${CANARY}`,
    `SECRET_TOKEN=${CANARY}`,
    "not_a_name=lower",
    `  export GHOST_ADMIN_KEY = ${CANARY}`,
    `lower_key=${CANARY}`,
  ].join("\n");
  const { io, reads } = fakeIo({
    [ENV]: { text, mtimeMs: 1, size: text.length },
  });
  const block = await render("got HTTP 401", io, {
    labels: {
      UNIFI_API_KEY: "Unifi controller",
      SECRET_TOKEN: "sk-live-abcdefghijklmnopqrstuvwxyz",
      GHOST_ADMIN_KEY: "see https://user:pass@example.com/hook",
    },
  });
  expect(block).toContain("[workspace_env] (names/paths only; never print values)");
  expect(block).toContain("UNIFI_API_KEY (Unifi controller)");
  expect(block).toContain("SECRET_TOKEN");
  expect(block).toContain("GHOST_ADMIN_KEY");
  expect(block).not.toContain("sk-live");
  expect(block).not.toContain("://");
  expect(block).not.toContain(COMMENT_CANARY);
  expect(block).not.toContain("not_a_name");
  expect(block).not.toContain("lower_key");
  expect(block).not.toContain(CANARY);
  expect(block?.match(/UNIFI_API_KEY/g)).toEqual(["UNIFI_API_KEY"]);
  expect(reads).toEqual([ENV]);
  expect(block).not.toMatch(/^[A-Z][A-Z0-9_]+=/m);
});

it("does not treat a value or a quoted inner assignment as a trigger or a name", async () => {
  const text = [
    `PLAIN_FLAG=please-401-unauthorized-${CANARY}`,
    'REAL_KEY="x',
    "FAKE_KEY=123",
    'y"',
  ].join("\n");
  const { io, reads } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  expect(await render("hello weather", io)).toBeUndefined();
  expect(reads).toEqual([]);
  const block = await render("sudo failed", io, { labels: { REAL_KEY: "portal" } });
  expect(block).toContain("PLAIN_FLAG");
  expect(block).toContain("REAL_KEY (portal)");
  expect(block).not.toContain("FAKE_KEY");
  expect(block).not.toContain(CANARY);
  expect(block).not.toContain("401");
});

it("reuses a warm mtime cache and does not reread until a trigger sees a change", async () => {
  const text = `FOO_BAR=${CANARY}\n`;
  const files = { [ENV]: { text, mtimeMs: 5, size: 20 } };
  const { io, reads } = fakeIo(files);
  expect(await render("401", io, { labels: { FOO_BAR: "alpha" } })).toContain("FOO_BAR (alpha)");
  expect(await render("403 forbidden", io, { labels: { FOO_BAR: "alpha" } })).toContain("FOO_BAR");
  expect(reads).toEqual([ENV]);
  files[ENV].size = 21;
  files[ENV].text = `FOO_BAR=${CANARY}\nBAR_NAME=1\n`;
  expect(await render("unifi", io)).toBeUndefined();
  expect(reads).toEqual([ENV]);
  expect(await render(".env", io)).toContain("BAR_NAME");
  expect(reads).toEqual([ENV, ENV]);
});

it("uses a real file mtime cache and does not reread an unchanged env file", async () => {
  const dir = tempDir();
  const filePath = path.join(dir, ".env");
  const body1 = `# ${COMMENT_CANARY}\nFOO_NAME=secret-one\n`;
  const body2 = `# ${COMMENT_CANARY}\nBAR_NAME=secret-two\n`;
  expect(body1.length).toBe(body2.length);
  writeFileSync(filePath, body1);
  const pinned = new Date(1_700_000_000_000);
  utimesSync(filePath, pinned, pinned);
  const base = cfg({ envFiles: [filePath] });
  const first = await prepareWorkspaceEnv({ config: base, prompt: "401", messages: [] });
  expect(first).toContain("FOO_NAME");
  expect(first).not.toContain(COMMENT_CANARY);
  expect(first).not.toContain("secret-one");
  writeFileSync(filePath, body2);
  utimesSync(filePath, pinned, pinned);
  const cached = await prepareWorkspaceEnv({ config: base, prompt: "403", messages: [] });
  expect(cached).toContain("FOO_NAME");
  expect(cached).not.toContain("BAR_NAME");
  const bumped = new Date(pinned.getTime() + 5000);
  utimesSync(filePath, bumped, bumped);
  const fresh = await prepareWorkspaceEnv({
    config: base,
    prompt: "unauthorized",
    messages: [],
  });
  expect(fresh).toContain("BAR_NAME");
  expect(fresh).not.toContain("FOO_NAME");
  expect(fresh).not.toContain("secret-one");
  expect(fresh).not.toContain("secret-two");
  expect(fresh).not.toContain(COMMENT_CANARY);
});

it("matches name prefixes only after a warm cache, and never reads credential files", async () => {
  const text = [
    `UNIFI_API_KEY=${CANARY}`,
    `HOME_ASSISTANT_TOKEN=${CANARY}`,
    `AB_TOKEN=${CANARY}`,
    `HINDSIGHT_API_KEY=${CANARY}`,
  ].join("\n");
  const missing = "/cfg/missing/kata-owner/auth-token";
  const { io, reads } = fakeIo({
    [ENV]: { text, mtimeMs: 1, size: text.length },
    [CRED]: { text: CRED_CANARY, mtimeMs: 1, size: 4 },
    "/cfg/dokploy": { text: CRED_CANARY, mtimeMs: 1, size: 4, file: false },
  });
  const config = cfg({ envFiles: [ENV], credentialPaths: [CRED, missing, "/cfg/dokploy"] });
  expect(
    await prepareWorkspaceEnv({ config, prompt: "unifi is down", messages: [], io }),
  ).toBeUndefined();
  expect(reads).toEqual([]);

  const unifi = await prepareWorkspaceEnv({ config, prompt: "401", messages: [], io });
  expect(unifi).toContain(`env(${ENV}):`);
  expect(unifi).toContain("UNIFI_API_KEY");
  expect(unifi).toContain(`creds: ${CRED}`);
  expect(unifi).not.toContain(missing);
  expect(unifi).not.toContain("dokploy");
  expect(unifi).not.toContain(CANARY);
  expect(unifi).not.toContain(CRED_CANARY);
  expect(reads).toEqual([ENV]);

  expect(
    await prepareWorkspaceEnv({ config, prompt: "unifi is down", messages: [], io }),
  ).toContain("UNIFI_API_KEY");
  expect(
    await prepareWorkspaceEnv({ config, prompt: "home_assistant offline", messages: [], io }),
  ).toContain("HOME_ASSISTANT_TOKEN");
  expect(
    await prepareWorkspaceEnv({ config, prompt: "home directory listing", messages: [], io }),
  ).toContain("HOME_ASSISTANT_TOKEN");
  expect(
    await prepareWorkspaceEnv({ config, prompt: "see AB now", messages: [], io }),
  ).toBeUndefined();
  expect(
    await prepareWorkspaceEnv({ config, prompt: "open incident-claims", messages: [], io }),
  ).toContain(CRED);
  expect(
    await prepareWorkspaceEnv({ config, prompt: "where is ani.token", messages: [], io }),
  ).toContain(CRED);
  expect(
    await prepareWorkspaceEnv({ config, prompt: "hindsight recall", messages: [], io }),
  ).toContain("HINDSIGHT_API_KEY");
  expect(reads).toEqual([ENV]);
});

it("scans only the current turn, each piece cut to 4096 characters", async () => {
  const text = `WORKSPACE_TOKEN=${CANARY}\n`;
  const { io, reads } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  const previous = [
    { role: "user", content: "earlier" },
    { role: "toolResult", content: [{ type: "text", text: `upstream 403 ${CANARY}` }] },
  ];
  expect(await render("what happened", io, {}, previous)).toBeUndefined();
  expect(reads).toEqual([]);
  const sameTurn = await render("", io, {}, previous, "example", true);
  expect(sameTurn).toContain("WORKSPACE_TOKEN");
  expect(sameTurn).not.toContain(CANARY);
  expect(sameTurn).not.toContain("upstream");
  expect(await render("密碼錯誤", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("缺少憑證", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("check the .env file", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("api key rejected", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("custom-hook failed", io, { triggerKeywords: ["custom-hook"] })).toContain(
    "WORKSPACE_TOKEN",
  );

  const hidden = `${"y".repeat(4096)}401`;
  resetWorkspaceEnvCache();
  const quiet = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  expect(
    await prepareWorkspaceEnv({
      config: cfg({ envFiles: [ENV] }),
      prompt: "",
      promptMissing: true,
      messages: [
        { role: "user", content: "hello" },
        { role: "toolResult", content: hidden },
      ],
      io: quiet.io,
    }),
  ).toBeUndefined();
  expect(quiet.reads).toEqual([]);
  const hit = await prepareWorkspaceEnv({
    config: cfg({ envFiles: [ENV] }),
    prompt: "",
    promptMissing: true,
    messages: [
      { role: "user", content: "hello" },
      { role: "toolResult", content: "z".repeat(5000) },
      { role: "toolResult", content: "401" },
    ],
    io: quiet.io,
  });
  expect(hit).toContain("WORKSPACE_TOKEN");
  expect(quiet.reads).toEqual([ENV]);
});

it("fails open when files are missing, unreadable, oversized, or not regular files", async () => {
  const dir = "/tmp/not-a-file";
  const oversized = "x".repeat(70_000);
  const { io, reads } = fakeIo({
    [dir]: { mtimeMs: 1, size: 1, file: false, text: CANARY },
    [ENV]: { text: `FOO_BAR=${CANARY}`, mtimeMs: 1, size: 10 },
    "/huge.env": { text: oversized, mtimeMs: 1, size: 65_537 },
  });
  const opened: string[] = [];
  const inner = io.readFile.bind(io);
  io.readFile = async (filePath) => {
    opened.push(filePath);
    if (filePath === "/huge.env") throw new Error("should not read");
    return inner(filePath, "utf8");
  };
  await expect(
    prepareWorkspaceEnv({
      config: cfg({ envFiles: ["/missing/.env", dir, "/huge.env", ENV], credentialPaths: [dir] }),
      prompt: "401",
      messages: [],
      io,
    }),
  ).resolves.toContain("FOO_BAR");
  expect(opened).toEqual([ENV]);
  expect(reads).not.toContain("/huge.env");
  expect(reads).not.toContain(dir);
});

it("evicts the oldest cache entry past 64 paths", async () => {
  const files: Record<string, FakeFile> = {};
  for (let i = 0; i < 65; i++) {
    const text = `VAR_${i}=x\n`;
    files[`/e/${i}.env`] = { text, mtimeMs: 1, size: text.length };
  }
  const { io, reads } = fakeIo(files);
  for (let i = 0; i < 65; i++) {
    await prepareWorkspaceEnv({
      config: cfg({ envFiles: [`/e/${i}.env`] }),
      prompt: "401",
      messages: [],
      io,
    });
  }
  reads.length = 0;
  await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/e/0.env"] }),
    prompt: "401",
    messages: [],
    io,
  });
  expect(reads).toEqual(["/e/0.env"]);
  reads.length = 0;
  await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/e/64.env"] }),
    prompt: "403",
    messages: [],
    io,
  });
  expect(reads).toEqual([]);
});

it("bounds a long inventory on one block", async () => {
  const names = Array.from({ length: 25 }, (_, i) => `VAR_${String(i).padStart(2, "0")}=${CANARY}`);
  const files: Record<string, FakeFile> = {};
  const envFiles = ["/a.env", "/b.env", "/c.env", "/d.env"];
  for (const filePath of envFiles) {
    const text = names.join("\n");
    files[filePath] = { text, mtimeMs: 1, size: text.length };
  }
  for (let i = 0; i < 9; i++) files[`/cred-${i}`] = { mtimeMs: 1, size: 1, text: CRED_CANARY };
  const { io, reads } = fakeIo(files);
  const block = await prepareWorkspaceEnv({
    config: cfg({
      envFiles,
      credentialPaths: Object.keys(files).filter((filePath) => filePath.startsWith("/cred")),
    }),
    prompt: "401",
    messages: [],
    io,
  });
  expect(block).toContain("VAR_00");
  expect(block).toContain("+5 more");
  expect(block).toContain("(+1 more files)");
  expect(block).not.toContain("env(/d.env)");
  expect(block).toContain(", +1 more");
  expect(block?.split("\n").length).toBeLessThanOrEqual(5);
  expect(block).not.toContain(CANARY);
  expect(reads.every((file) => file.endsWith(".env"))).toBe(true);
});

function boot(config: Record<string, unknown>, current?: () => unknown): UnifiedContextEngine {
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: () => ({
          lookup: async () => undefined,
          registerIfAbsent: async () => true,
        }),
      },
      ...(current ? { config: { current } } : {}),
    },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pluginConfig: config,
    config: {},
    registerContextEngine: (
      _id: string,
      factory: (ctx: { workspaceDir?: string }) => UnifiedContextEngine,
    ) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: () => {},
    lifecycle: { onDispose: () => {} },
    agent: { events: { registerAgentEventSubscription: () => {} } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  return engine;
}

function body(messages: unknown): string {
  return JSON.stringify(messages);
}

it("does not inject by default, strips the envelope next turn, and keeps the history prefix", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  const credDir = path.join(dir, "incident-claims");
  mkdirSync(credDir);
  const credPath = path.join(credDir, "ani.token");
  writeFileSync(
    envPath,
    `# ${COMMENT_CANARY}\nREAL_KEY="hello\nFAKE_KEY=123\nstill ${CANARY}"\nUNIFI_API_KEY=${CANARY}\n`,
  );
  writeFileSync(credPath, CRED_CANARY);
  const quiet = boot({});
  const casual = await quiet.assemble({
    sessionId: "quiet",
    sessionKey: "agent:example:main",
    prompt: "401 unauthorized .env password",
    messages: [],
  });
  expect(body(casual.messages)).not.toContain("[workspace_env]");
  expect(body(casual.messages)).not.toContain(CANARY);

  const engine = boot({
    workspaceEnv: {
      enabled: true,
      envFiles: [envPath],
      credentialPaths: [credPath],
      labels: { UNIFI_API_KEY: "Unifi controller" },
    },
  });
  const user = { role: "user", content: "previous question" };
  const params = {
    sessionId: "s-env",
    sessionKey: "agent:example:main",
    prompt: "got HTTP 401",
    messages: [user] as never[],
  };
  const first = await engine.assemble(params);
  const rendered = body(first.messages);
  expect(first.messages[0]).toBe(user);
  expect(rendered).toContain('openclaw_turn_context version=\\"1\\"');
  expect(rendered).toContain("[workspace_env] (names/paths only; never print values)");
  expect(rendered).toContain("UNIFI_API_KEY (Unifi controller)");
  expect(rendered).toContain("REAL_KEY");
  expect(rendered).not.toContain("FAKE_KEY");
  expect(rendered).not.toContain(COMMENT_CANARY);
  expect(rendered).toContain(credPath);
  expect(rendered).not.toContain(CANARY);
  expect(rendered).not.toContain(CRED_CANARY);

  const assistant = { role: "assistant", content: "done" };
  const second = await engine.assemble({
    ...params,
    prompt: "the weather looks clear today",
    messages: [...first.messages, assistant] as never,
  });
  const later = body(second.messages);
  expect(second.messages[0]).toBe(user);
  expect(second.messages.at(-1)).toBe(assistant);
  expect(later).not.toContain("openclaw_turn_context");
  expect(later).not.toContain("[workspace_env]");
  expect(later).not.toContain(CANARY);
  expect(later).not.toContain("FAKE_KEY");
  expect(later).not.toContain(COMMENT_CANARY);
});

it("keeps the block off for the wrong agent, a disabled engine, and missing files", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, `UNIFI_API_KEY=${CANARY}\n`);
  const other = boot({
    workspaceEnv: { enabled: true, envFiles: [envPath], agents: ["other"] },
  });
  const skipped = await other.assemble({
    sessionId: "agent-filter",
    sessionKey: "agent:example:main",
    prompt: "401",
    messages: [],
  });
  expect(body(skipped.messages)).not.toContain("[workspace_env]");

  const stopped = boot({ enabled: false, workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const off = await stopped.assemble({
    sessionId: "engine-off",
    sessionKey: "agent:example:main",
    prompt: "401",
    messages: [],
  });
  expect(body(off.messages)).not.toContain("[workspace_env]");

  const missing = boot({
    workspaceEnv: {
      enabled: true,
      envFiles: ["/no/such.env"],
      credentialPaths: ["/no/such.token"],
    },
  });
  await expect(
    missing.assemble({
      sessionId: "missing",
      sessionKey: "agent:example:main",
      prompt: "401",
      messages: [],
    }),
  ).resolves.toEqual(expect.objectContaining({ messages: [] }));
});

it("isolates turns, follows a same-turn tool result after a memo hit, and honors disable", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, `# ${COMMENT_CANARY}\nUNIFI_API_KEY=${CANARY}\n`);
  const reads: string[] = [];
  setWorkspaceEnvIoForTests({
    async stat() {
      return { mtimeMs: 1, size: 32, isFile: () => true };
    },
    async readFile(filePath) {
      reads.push(filePath);
      return `# ${COMMENT_CANARY}\nUNIFI_API_KEY=${CANARY}\n`;
    },
  });
  let live: Record<string, unknown> = {
    workspaceEnv: { enabled: true, envFiles: [envPath], labels: { UNIFI_API_KEY: "Unifi" } },
  };
  const engine = boot(live, () => ({
    plugins: { entries: { "context-engine": { config: live } } },
  }));
  const contributor = vi.fn(async () => ({ ephemeralContext: "KEEP-CONTRIBUTOR" }));
  getOrCreateTurnContextRegistry().register({
    id: "skill-harness",
    priority: 20,
    prepareTurnContext: contributor,
  });
  const session = { sessionId: "turns", sessionKey: "agent:example:main" };
  const crossed = await engine.assemble({
    ...session,
    prompt: "what is the weather",
    messages: [
      { role: "user", content: "check the api" },
      {
        role: "toolResult",
        toolCallId: "old",
        content: [{ type: "text", text: `HTTP 401 ${CANARY}` }],
      },
      { role: "assistant", content: "that failed" },
    ] as never,
  });
  expect(body(crossed.messages)).not.toContain("[workspace_env]");
  expect(reads).toEqual([]);
  expect(contributor).toHaveBeenCalledTimes(1);

  const first = await engine.assemble({
    ...session,
    sessionId: "memo",
    prompt: "hello there",
    messages: [],
  });
  expect(body(first.messages)).toContain("KEEP-CONTRIBUTOR");
  expect(body(first.messages)).not.toContain("[workspace_env]");
  expect(contributor).toHaveBeenCalledTimes(2);
  const envelope = first.messages[0];
  const loop = await engine.assemble({
    ...session,
    sessionId: "memo",
    prompt: undefined,
    messages: [
      ...first.messages,
      { role: "assistant", content: [{ type: "toolCall", id: "c" }] },
      { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "HTTP 401" }] },
    ] as never,
  });
  expect(contributor).toHaveBeenCalledTimes(2);
  expect(loop.messages[0]).toBe(envelope);
  const loopBody = body(loop.messages);
  expect(loopBody).toContain("[workspace_env]");
  expect(loopBody).toContain("UNIFI_API_KEY (Unifi)");
  expect(loopBody).toContain("KEEP-CONTRIBUTOR");
  expect(loopBody).not.toContain(CANARY);
  expect(loopBody).not.toContain(COMMENT_CANARY);
  expect(loopBody).not.toContain("FAKE_KEY");

  const positive = await engine.assemble({
    ...session,
    sessionId: "disable",
    prompt: "401",
    messages: [],
  });
  expect(body(positive.messages)).toContain("[workspace_env]");
  live = { workspaceEnv: { enabled: false, envFiles: [envPath] } };
  const disabled = await engine.assemble({
    ...session,
    sessionId: "disable",
    prompt: "401 again",
    messages: positive.messages,
  });
  expect(body(disabled.messages)).not.toContain("[workspace_env]");
  expect(body(disabled.messages)).not.toContain(CANARY);
});

it("skips only workspaceEnv when its budget expires and still returns contributors", async () => {
  setWorkspaceEnvIoForTests({
    stat: () => new Promise(() => {}),
    readFile: async () => {
      throw new Error("read");
    },
  });
  const engine = boot({
    workspaceEnv: { enabled: true, envFiles: ["/app/.env"] },
    totalTimeoutMs: 500,
    contributorTimeoutMs: 500,
  });
  getOrCreateTurnContextRegistry().register({
    id: "keep",
    priority: 10,
    prepareTurnContext: async () => ({ ephemeralContext: "KEEP-CONTRIBUTOR" }),
  });
  const started = Date.now();
  const result = await engine.assemble({
    sessionId: "budget",
    sessionKey: "agent:example:main",
    prompt: "401",
    messages: [],
  });
  expect(Date.now() - started).toBeLessThan(4000);
  const rendered = body(result.messages);
  expect(rendered).toContain("KEEP-CONTRIBUTOR");
  expect(rendered).not.toContain("[workspace_env]");
});

it("puts workspace names in their own envelope beside other contributors", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, `ALPACA_KEY=${CANARY}\n`);
  const engine = boot({ workspaceEnv: { enabled: true, envFiles: [envPath] } });
  getOrCreateTurnContextRegistry().register({
    id: "skill-harness",
    priority: 20,
    prepareTurnContext: async () => ({
      ephemeralContext: "<skill_harness_plugin>route</skill_harness_plugin>",
    }),
  });
  const result = await engine.assemble({
    sessionId: "tools",
    sessionKey: "agent:example:main",
    prompt: "what happened",
    messages: [
      { role: "user", content: "what happened" },
      {
        role: "toolResult",
        toolCallId: "new",
        content: [{ type: "text", text: `alpaca returned 403 ${CANARY}` }],
      },
    ] as never,
  });
  const rendered = body(result.messages);
  expect(rendered).toContain("ALPACA_KEY");
  expect(rendered).toContain("<skill_harness_plugin>route</skill_harness_plugin>");
  const envelope = rendered.slice(rendered.indexOf("[workspace_env]"));
  expect(envelope).not.toContain(CANARY);
  const texts = result.messages.map((message) => body([message]));
  expect(
    texts.some(
      (text) => text.includes("skill_harness_plugin") && !text.includes("[workspace_env]"),
    ),
  ).toBe(true);
  expect(
    texts.some((text) => text.includes("[workspace_env]") && !text.includes("skill_harness")),
  ).toBe(true);
});
