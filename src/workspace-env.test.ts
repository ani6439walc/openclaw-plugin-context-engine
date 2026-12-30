import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import plugin from "./index.js";
import { UnifiedContextEngine } from "./engine.js";
import { TURN_CONTEXT_REGISTRY_SYMBOL, getOrCreateTurnContextRegistry } from "./registry.js";
import {
  prepareWorkspaceEnv,
  resetWorkspaceEnvCache,
  type WorkspaceEnvConfig,
  type WorkspaceEnvIo,
} from "./workspace-env.js";

const CANARY = "super-secret-401-CANARY-value";
const CRED_CANARY = "credential-file-CANARY-do-not-read";
const dirs: string[] = [];

beforeEach(() => {
  resetWorkspaceEnvCache();
  delete (globalThis as Record<PropertyKey, unknown>)[TURN_CONTEXT_REGISTRY_SYMBOL];
});
afterEach(() => {
  resetWorkspaceEnvCache();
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
    includeComments: true,
    maxCommentChars: 64,
    ...extra,
  };
}

async function render(
  prompt: string,
  io: WorkspaceEnvIo,
  extra: Partial<WorkspaceEnvConfig> = {},
  messages: readonly { role?: string; content?: unknown }[] = [],
  agentId = "example",
): Promise<string | undefined> {
  return prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/app/.env"], ...extra }),
    agentId,
    prompt,
    messages,
    io,
  });
}

const ENV = "/app/.env";
const CRED = "/cfg/incident-claims/ani.token";

function sampleFiles(
  text = `# Unifi controller\nUNIFI_API_KEY=${CANARY}\nGHOST_ADMIN_KEY=${CANARY}\n`,
): {
  files: Record<string, FakeFile>;
} {
  return {
    files: {
      [ENV]: { text, mtimeMs: 10, size: text.length, file: true },
      [CRED]: { text: CRED_CANARY, mtimeMs: 10, size: 4, file: true },
    },
  };
}

it("stays silent when disabled, for another agent, or on casual chat", async () => {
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
  expect(stats).toEqual([]);
  expect(reads).toEqual([]);
  expect(await render("what is the weather tomorrow", io)).toBeUndefined();
  expect(await render("how do I pick a keyboard", io)).toBeUndefined();
  expect(await render("the author of the book", io)).toBeUndefined();
  expect(await render("tokenizer design notes", io)).toBeUndefined();
  expect(reads).toEqual([ENV]);
  expect(stats).toEqual([ENV, ENV, ENV, ENV]);
});

it("injects names and a capped label, never env values or secret-looking comments", async () => {
  const long = "deployment region note that runs past the cap EXTRA_SUFFIX";
  const text = [
    "# Unifi controller",
    `UNIFI_API_KEY=${CANARY}`,
    "# sk-live-abcdefghijklmnopqrstuvwxyz",
    `SECRET_TOKEN=${CANARY}`,
    "# ghp_abcdefghijklmnopqrstuvwxyz",
    `GH_TOKEN=${CANARY}`,
    "# Bearer admin-token",
    `OAUTH_TOKEN=${CANARY}`,
    "# see https://user:pass@example.com/hook",
    `WEBHOOK_URL=${CANARY}`,
    "# token = admin",
    `INLINE_SECRET=${CANARY}`,
    `# ${"abcdef0123456789".repeat(2)}`,
    `HEX_RUN=${CANARY}`,
    "# ask-admin portal",
    `PORTAL_NAME=${CANARY}`,
    `# ${long}`,
    `LONG_LABEL=${CANARY}`,
    "# 控制器 Unifi desk",
    `DESK_NAME=${CANARY}`,
    "# first label",
    "",
    `BLANK_GAP=${CANARY}`,
    "# skipped label",
    "not_a_name=lower",
    `NEXT_NAME=${CANARY}`,
    "# duplicate",
    `UNIFI_API_KEY=${CANARY}-again`,
    `  export GHOST_ADMIN_KEY = ${CANARY}`,
    `lower_key=${CANARY}`,
  ].join("\n");
  const { io, reads } = fakeIo({
    [ENV]: { text, mtimeMs: 1, size: text.length },
  });
  const block = await render("got HTTP 401", io, { maxCommentChars: 16 });
  expect(block).toContain("[workspace_env] (names/paths only; never print values)");
  expect(block).toContain("UNIFI_API_KEY (Unifi controller)");
  expect(block).toContain("PORTAL_NAME (ask-admin portal)");
  expect(block).toContain("LONG_LABEL (deployment regio)");
  expect(block).toContain("DESK_NAME (Unifi desk)");
  expect(block).toContain("BLANK_GAP");
  expect(block).toContain("NEXT_NAME");
  expect(block).toContain("GHOST_ADMIN_KEY");
  expect(block).not.toContain("EXTRA_SUFFIX");
  for (const name of [
    "SECRET_TOKEN",
    "GH_TOKEN",
    "OAUTH_TOKEN",
    "WEBHOOK_URL",
    "INLINE_SECRET",
    "HEX_RUN",
  ])
    expect(block).toContain(name);
  expect(block).not.toContain("sk-live");
  expect(block).not.toContain("ghp_");
  expect(block).not.toContain("Bearer");
  expect(block).not.toContain("://");
  expect(block).not.toContain("abcdef0123456789");
  expect(block).not.toContain("token = admin");
  expect(block).not.toContain("first label");
  expect(block).not.toContain("skipped label");
  expect(block).not.toContain("not_a_name");
  expect(block).not.toContain("lower_key");
  expect(block).not.toContain(CANARY);
  expect(block?.match(/UNIFI_API_KEY/g)).toEqual(["UNIFI_API_KEY"]);
  expect(reads).toEqual([ENV]);
  expect(block).not.toMatch(/^[A-Z][A-Z0-9_]+=/m);
});

it("drops labels when comments are disabled and ignores a value that only looks like a trigger", async () => {
  const text = `# Unifi controller\nPLAIN_FLAG=please-401-unauthorized-${CANARY}\n`;
  const { io } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  expect(await render("hello weather", io)).toBeUndefined();
  const block = await render("sudo failed", io, { includeComments: false });
  expect(block).toContain("PLAIN_FLAG");
  expect(block).not.toContain("Unifi");
  expect(block).not.toContain(CANARY);
  expect(block).not.toContain("401");
});

it("reuses the mtime and size cache until the file changes", async () => {
  const text = `# alpha\nFOO_BAR=${CANARY}\n`;
  const files = { [ENV]: { text, mtimeMs: 5, size: 20 } };
  const { io, reads } = fakeIo(files);
  expect(await render("401", io)).toContain("FOO_BAR (alpha)");
  expect(await render("403 forbidden", io)).toContain("FOO_BAR (alpha)");
  expect(reads).toEqual([ENV]);
  files[ENV].size = 21;
  files[ENV].text = `# beta!\nFOO_BAR=${CANARY}\n`;
  expect(await render(".env", io)).toContain("FOO_BAR (beta!)");
  expect(reads).toEqual([ENV, ENV]);
  files[ENV].mtimeMs = 9;
  files[ENV].text = `# gamma\nFOO_BAR=${CANARY}\n`;
  expect(await render("password", io)).toContain("FOO_BAR (gamma)");
  expect(reads).toHaveLength(3);
  const again = await render("the api key", io, { maxCommentChars: 3 });
  expect(again).toContain("FOO_BAR (gam)");
  expect(again).not.toContain("gamma");
  expect(reads).toHaveLength(4);
});

it("uses a real file mtime cache and does not reread an unchanged env file", async () => {
  const dir = tempDir();
  const filePath = path.join(dir, ".env");
  const body1 = `# alpha-label\nFOO_NAME=secret-one\n`;
  const body2 = `# beta-label!\nFOO_NAME=secret-two\n`;
  expect(body1.length).toBe(body2.length);
  writeFileSync(filePath, body1);
  const pinned = new Date(1_700_000_000_000);
  utimesSync(filePath, pinned, pinned);
  const base = cfg({ envFiles: [filePath] });
  const first = await prepareWorkspaceEnv({
    config: base,
    prompt: "401",
    messages: [],
  });
  expect(first).toContain("FOO_NAME (alpha-label)");
  writeFileSync(filePath, body2);
  utimesSync(filePath, pinned, pinned);
  const cached = await prepareWorkspaceEnv({
    config: base,
    prompt: "403",
    messages: [],
  });
  expect(cached).toContain("alpha-label");
  expect(cached).not.toContain("beta-label");
  const bumped = new Date(pinned.getTime() + 5000);
  utimesSync(filePath, bumped, bumped);
  const fresh = await prepareWorkspaceEnv({
    config: base,
    prompt: "unauthorized",
    messages: [],
  });
  expect(fresh).toContain("beta-label");
  expect(fresh).not.toContain("alpha-label");
  expect(fresh).not.toContain("secret-one");
  expect(fresh).not.toContain("secret-two");
});

it("matches name prefixes and credential path parts without reading credential files", async () => {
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
  const unifi = await prepareWorkspaceEnv({
    config,
    prompt: "unifi is down",
    messages: [],
    io,
  });
  expect(unifi).toContain(`env(${ENV}):`);
  expect(unifi).toContain("UNIFI_API_KEY");
  expect(unifi).toContain(`creds: ${CRED}`);
  expect(unifi).not.toContain(missing);
  expect(unifi).not.toContain("dokploy");
  expect(unifi).not.toContain(CANARY);
  expect(unifi).not.toContain(CRED_CANARY);
  expect(reads).toEqual([ENV]);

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

it("triggers on the prompt or the last two tool results and ignores older ones", async () => {
  const text = `WORKSPACE_TOKEN=${CANARY}\n`;
  const { io } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  const old: { role: string; content: unknown }[] = [
    { role: "toolResult", content: [{ type: "text", text: "HTTP 401 unauthorized" }] },
    { role: "toolResult", content: "ok" },
    { role: "tool", content: [{ type: "text", text: "fine" }] },
  ];
  expect(await render("hello there", io, {}, old)).toBeUndefined();
  const recent = [
    { role: "user", content: "earlier" },
    { role: "toolResult", content: [{ type: "text", text: `upstream 403 ${CANARY}` }] },
  ];
  const block = await render("what happened", io, {}, recent);
  expect(block).toContain("WORKSPACE_TOKEN");
  expect(block).not.toContain(CANARY);
  expect(block).not.toContain("upstream");
  expect(await render("密碼錯誤", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("缺少憑證", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("check the .env file", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("api key rejected", io)).toContain("WORKSPACE_TOKEN");
  expect(await render("workspace folder", io)).toContain("WORKSPACE_TOKEN");
});

it("fails open when files are missing, unreadable, or not regular files", async () => {
  const dir = "/tmp/not-a-file";
  const { io } = fakeIo({
    [dir]: { mtimeMs: 1, size: 1, file: false, text: CANARY },
    [ENV]: { text: `FOO_BAR=${CANARY}`, mtimeMs: 1, size: 10 },
  });
  const opened: string[] = [];
  io.readFile = async (filePath) => {
    opened.push(filePath);
    throw new Error("EACCES");
  };
  const config = cfg({
    envFiles: ["/missing/.env", dir, ENV],
    credentialPaths: ["/missing/token", dir],
  });
  await expect(
    prepareWorkspaceEnv({ config, prompt: "401", messages: [], io }),
  ).resolves.toBeUndefined();
  expect(opened).toEqual([ENV]);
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
      credentialPaths: Object.keys(files).filter((p) => p.startsWith("/cred")),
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

function boot(config: Record<string, unknown>): UnifiedContextEngine {
  let engine!: UnifiedContextEngine;
  const api = {
    runtime: {
      state: {
        openKeyedStoreV2: () => ({
          lookup: async () => undefined,
          registerIfAbsent: async () => true,
        }),
      },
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

it("does not inject by default and strips the envelope on the next turn", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  const credDir = path.join(dir, "incident-claims");
  mkdirSync(credDir);
  const credPath = path.join(credDir, "ani.token");
  writeFileSync(envPath, `# Unifi controller\nUNIFI_API_KEY=${CANARY}\n`);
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
    workspaceEnv: { enabled: true, envFiles: [envPath], credentialPaths: [credPath] },
  });
  const params = {
    sessionId: "s-env",
    sessionKey: "agent:example:main",
    prompt: "got HTTP 401",
    messages: [],
  };
  const first = await engine.assemble(params);
  const rendered = body(first.messages);
  expect(rendered).toContain('openclaw_turn_context version=\\"1\\"');
  expect(rendered).toContain("[workspace_env] (names/paths only; never print values)");
  expect(rendered).toContain("UNIFI_API_KEY (Unifi controller)");
  expect(rendered).toContain(credPath);
  expect(rendered).not.toContain(CANARY);
  expect(rendered).not.toContain(CRED_CANARY);

  const second = await engine.assemble({
    ...params,
    prompt: "the weather looks clear today",
    messages: [...first.messages, { role: "user", content: "got HTTP 401" }] as never,
  });
  const later = body(second.messages);
  expect(later).not.toContain("openclaw_turn_context");
  expect(later).not.toContain("[workspace_env]");
  expect(later).not.toContain(CANARY);
  expect(later).not.toContain(CRED_CANARY);
  expect(later).toContain("got HTTP 401");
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

it("triggers from a recent tool result and still wraps other contributors", async () => {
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
      { role: "toolResult", toolCallId: "old", content: [{ type: "text", text: "fine" }] },
      {
        role: "toolResult",
        toolCallId: "new",
        content: [{ type: "text", text: `alpaca returned 403 ${CANARY}` }],
      },
    ] as never,
  });
  const rendered = body(result.messages);
  const envelope = rendered.slice(rendered.indexOf("[workspace_env]"));
  expect(envelope).toContain("ALPACA_KEY");
  expect(envelope).toContain("<skill_harness_plugin>route</skill_harness_plugin>");
  expect(envelope.indexOf("[workspace_env]")).toBeLessThan(
    envelope.indexOf("skill_harness_plugin"),
  );
  expect(envelope).not.toContain(CANARY);
  expect(rendered.match(/openclaw_turn_context/g)?.length).toBe(2);
});
