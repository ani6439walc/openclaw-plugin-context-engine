import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  linkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import plugin from "./index.js";
import { UnifiedContextEngine } from "./engine.js";
import { isWorkspaceEnvMessage } from "./envelope.js";
import { TURN_CONTEXT_REGISTRY_SYMBOL, getOrCreateTurnContextRegistry } from "./registry.js";
import {
  MAX_ENV_FILE_BYTES,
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
  dev?: number;
  ino?: number;
}

function fakeIo(files: Record<string, FakeFile>) {
  const reads: string[] = [];
  const stats: string[] = [];
  const readLengths: number[] = [];
  let seq = 1;
  const identity = (file: FakeFile) => {
    if (file.dev === undefined) file.dev = 1;
    if (file.ino === undefined) file.ino = seq++;
    return { dev: file.dev, ino: file.ino };
  };
  const io: WorkspaceEnvIo = {
    async stat(filePath) {
      stats.push(filePath);
      const file = files[filePath];
      if (!file) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return {
        ...identity(file),
        mtimeMs: file.mtimeMs,
        size: file.size,
        isFile: () => file.file !== false,
      };
    },
    async open(filePath) {
      const file = files[filePath];
      if (!file) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (filePath.endsWith("ani.token")) throw new Error(`opened ${filePath}`);
      const id = identity(file);
      return {
        async stat() {
          return {
            ...id,
            mtimeMs: file.mtimeMs,
            size: file.size,
            isFile: () => file.file !== false,
          };
        },
        async read(buffer, offset, length, position = 0) {
          if (file.file === false || file.text === undefined) throw new Error(`read ${filePath}`);
          reads.push(filePath);
          readLengths.push(length);
          const bytes = Buffer.from(file.text);
          const start = position ?? 0;
          const n = Math.max(0, Math.min(length, bytes.length - start));
          bytes.copy(buffer, offset, start, start + n);
          return { bytesRead: n };
        },
        async close() {},
      };
    },
  };
  return { io, reads, stats, readLengths, files };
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

function allowlisted(text: string): string[] {
  return Object.keys(parseEnv(text))
    .filter((key) => /^[A-Z][A-Z0-9_]+$/.test(key))
    .sort();
}

it("tracks every dotenv quote before applying the uppercase allowlist", () => {
  const fixtures = [
    'lower="hello\nINNER_KEY=val\nend"\nREAL_KEY=1\n',
    "tick=`hello\nFAKE_SECRET=1\nend`\nNEXT_KEY=1\n",
    'export plain_key="a\nINNER_KEY=2\nb"\nUPPER_OK=1\n',
    "_hidden=`x\nFAKE_SECRET=1\ny`\nA_B=ok\n",
    'a.b="hello\nINNER_KEY=1\nend"\nOK=1\n',
    "a-b='hello\nINNER_KEY=1\nend'\nOK=1\n",
    '1KEY="hello\nINNER_KEY=1\nend"\nOK=1\n',
    'A B="hello\nINNER=1\nend"\nOK=1\n',
  ];
  for (const fixture of fixtures) {
    expect(parseEnvNames(fixture).sort()).toEqual(allowlisted(fixture));
    expect(parseEnvNames(fixture)).not.toContain("INNER_KEY");
    expect(parseEnvNames(fixture)).not.toContain("FAKE_SECRET");
  }
  const unclosed = 'lower="oops\nINNER_KEY=1\nOK=2\n';
  expect(parseEnvNames(unclosed).sort()).toEqual(allowlisted(unclosed));
  expect(parseEnvNames("tick=`oops\nFAKE_SECRET=1\nOK=2\n").sort()).toEqual(["FAKE_SECRET", "OK"]);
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
      prompt: "HTTP 401",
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
  const block = await render("permission denied", io, { labels: { REAL_KEY: "portal" } });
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
  expect(await render("HTTP 401", io, { labels: { FOO_BAR: "alpha" } })).toContain(
    "FOO_BAR (alpha)",
  );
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
  const first = await prepareWorkspaceEnv({ config: base, prompt: "HTTP 401", messages: [] });
  expect(first).toContain("FOO_NAME");
  expect(first).not.toContain(COMMENT_CANARY);
  expect(first).not.toContain("secret-one");
  writeFileSync(filePath, body2);
  utimesSync(filePath, pinned, pinned);
  const cached = await prepareWorkspaceEnv({ config: base, prompt: "HTTP 403", messages: [] });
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

it("matches exact env names only after a warm cache, ignores loose prefixes, and never reads credential files", async () => {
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
    await prepareWorkspaceEnv({ config, prompt: "UNIFI_API_KEY missing", messages: [], io }),
  ).toBeUndefined();
  expect(reads).toEqual([]);

  const unifi = await prepareWorkspaceEnv({ config, prompt: "HTTP 401", messages: [], io });
  expect(unifi).toContain(`env(${ENV}):`);
  expect(unifi).toContain("UNIFI_API_KEY");
  expect(unifi).toContain(`creds: ${CRED}`);
  expect(unifi).not.toContain(missing);
  expect(unifi).not.toContain("dokploy");
  expect(unifi).not.toContain(CANARY);
  expect(unifi).not.toContain(CRED_CANARY);
  expect(reads).toEqual([ENV]);

  // Exact env var names match on warm cache; loose prefixes like "home" or "unifi" do not.
  expect(
    await prepareWorkspaceEnv({ config, prompt: "check UNIFI_API_KEY", messages: [], io }),
  ).toContain("UNIFI_API_KEY");
  expect(
    await prepareWorkspaceEnv({
      config,
      prompt: "check HOME_ASSISTANT_TOKEN",
      messages: [],
      io,
    }),
  ).toContain("HOME_ASSISTANT_TOKEN");
  expect(
    await prepareWorkspaceEnv({ config, prompt: "home directory listing", messages: [], io }),
  ).toBeUndefined();
  expect(
    await prepareWorkspaceEnv({ config, prompt: "home-infra/kubernetes PR", messages: [], io }),
  ).toBeUndefined();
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
    await prepareWorkspaceEnv({ config, prompt: "check HINDSIGHT_API_KEY", messages: [], io }),
  ).toContain("HINDSIGHT_API_KEY");
  expect(reads).toEqual([ENV]);
});

it("scans only the current turn, each piece cut to 4096 characters", async () => {
  const text = `WORKSPACE_TOKEN=${CANARY}\n`;
  const { io, reads } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  const previous = [
    { role: "user", content: "earlier" },
    { role: "toolResult", content: [{ type: "text", text: `upstream returned 403 ${CANARY}` }] },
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

  const hidden = `${"y".repeat(4096)}HTTP 401`;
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
      { role: "toolResult", content: "HTTP 401" },
    ],
    io: quiet.io,
  });
  expect(hit).toContain("WORKSPACE_TOKEN");
  expect(quiet.reads).toEqual([ENV]);

  resetWorkspaceEnvCache();
  const split = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  expect(
    await prepareWorkspaceEnv({
      config: cfg({ envFiles: [ENV] }),
      prompt: "",
      promptMissing: true,
      messages: [
        { role: "user", content: "hello" },
        {
          role: "toolResult",
          content: [
            { type: "text", text: "y".repeat(4096) },
            { type: "text", text: "HTTP 401" },
          ],
        },
      ],
      io: split.io,
    }),
  ).toBeUndefined();
  expect(split.reads).toEqual([]);
});

it("does not rescan a previous turn when the next prompt repeats its text", async () => {
  const text = `WORKSPACE_TOKEN=${CANARY}\n`;
  const { io, reads } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: text.length } });
  const done = [
    { role: "user", content: "繼續" },
    { role: "assistant", content: [{ type: "toolCall", id: "c" }] },
    { role: "toolResult", content: "HTTP 401" },
    { role: "assistant", content: "done" },
  ];
  expect(await render("繼續", io, {}, done)).toBeUndefined();
  const inflight = done.slice(0, 3);
  expect(await render("繼續", io, {}, inflight)).toBeUndefined();
  expect(reads).toEqual([]);
  const hit = await render("", io, {}, inflight, "example", true);
  expect(hit).toContain("WORKSPACE_TOKEN");
  expect(hit).not.toContain(CANARY);
});

it("drops names that exist only inside a quoted multiline value, including the cache", async () => {
  const text = [
    'lower="hello',
    "INNER_KEY=val",
    'end"',
    "tick=`hello",
    "FAKE_SECRET=1",
    "end`",
    "REAL_KEY=1",
  ].join("\n");
  const { io } = fakeIo({ [ENV]: { text, mtimeMs: 1, size: Buffer.byteLength(text) } });
  const block = await render("HTTP 401", io);
  expect(block).toContain("REAL_KEY");
  expect(block).not.toContain("INNER_KEY");
  expect(block).not.toContain("FAKE_SECRET");
  expect(block).not.toContain("lower");
  expect(await render("INNER_KEY", io)).toBeUndefined();
  expect(await render("FAKE_SECRET", io)).toBeUndefined();
});

it("rejects an env file that shares a credential inode and does not read it", async () => {
  const text = "ONLY_IN_SECRET=1\nOK_NAME=1\n";
  const { io, reads } = fakeIo({
    "/app/.env": { text, mtimeMs: 1, size: text.length, dev: 7, ino: 9 },
    "/secret": { text: "hidden", mtimeMs: 1, size: 4, dev: 7, ino: 9 },
  });
  const block = await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/app/.env"], credentialPaths: ["/secret"] }),
    prompt: "HTTP 401",
    messages: [],
    io,
  });
  expect(reads).toEqual([]);
  expect(block ?? "").not.toContain("ONLY_IN_SECRET");
  expect(block ?? "").not.toContain("OK_NAME");
});

it("fails open on missing or non-files and skips an env file larger than 64 KiB", async () => {
  const dir = "/tmp/not-a-file";
  const head = "HEAD_KEY=1\n";
  const oversized = head + "x".repeat(MAX_ENV_FILE_BYTES) + "\nTAIL_KEY=1\n";
  const { io, reads, readLengths } = fakeIo({
    [dir]: { mtimeMs: 1, size: 1, file: false, text: CANARY },
    [ENV]: { text: `FOO_BAR=${CANARY}`, mtimeMs: 1, size: 10 },
    "/huge.env": { text: oversized, mtimeMs: 1, size: Buffer.byteLength(oversized) },
  });
  const block = await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/missing/.env", dir, "/huge.env", ENV], credentialPaths: [dir] }),
    prompt: "HTTP 401",
    messages: [],
    io,
  });
  expect(block).toContain("FOO_BAR");
  expect(block).not.toContain("HEAD_KEY");
  expect(block).not.toContain("TAIL_KEY");
  expect(reads).toEqual([ENV]);
  expect(readLengths).toEqual([MAX_ENV_FILE_BYTES + 1]);
  expect(reads).not.toContain(dir);
});

it("skips an oversized env file whose quoted value crosses 64 KiB", async () => {
  const text = `OUTER="${"x".repeat(MAX_ENV_FILE_BYTES)}\nFAKE_KEY=1\nend"\nREAL_KEY=1\n`;
  expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_ENV_FILE_BYTES);
  const { io, reads } = fakeIo({
    [ENV]: { text, mtimeMs: 1, size: Buffer.byteLength(text) },
  });
  const block = await render("HTTP 401", io);
  expect(block).toBeUndefined();
  expect(reads).toEqual([]);
  const lying = fakeIo({
    [ENV]: { text, mtimeMs: 2, size: 32 },
  });
  const probed = await render("HTTP 401", lying.io);
  expect(probed ?? "").not.toContain("FAKE_KEY");
  expect(probed ?? "").not.toContain("REAL_KEY");
  expect(probed ?? "").not.toContain("OUTER");
  expect(lying.readLengths).toEqual([MAX_ENV_FILE_BYTES + 1]);
});

it("returns on abort without waiting for a hung read to close", async () => {
  let closeCalled = false;
  const text = "FOO_BAR=1\n";
  const io: WorkspaceEnvIo = {
    async stat() {
      return { dev: 1, ino: 1, mtimeMs: 1, size: text.length, isFile: () => true };
    },
    async open() {
      return {
        async stat() {
          return { dev: 1, ino: 3, mtimeMs: 1, size: text.length, isFile: () => true };
        },
        read: () => new Promise(() => {}),
        close: () => {
          closeCalled = true;
          return new Promise(() => {});
        },
      };
    },
  };
  const started = Date.now();
  const block = await prepareWorkspaceEnv({
    config: cfg({ envFiles: [ENV] }),
    prompt: "HTTP 401",
    messages: [],
    io,
    budgetMs: 40,
  });
  expect(block).toBeUndefined();
  expect(closeCalled).toBe(true);
  expect(Date.now() - started).toBeLessThan(1000);
});

it("returns when abort fires while close is still pending after a finished read", async () => {
  let closeCalled = false;
  const text = "FOO_BAR=1\n";
  const ctrl = new AbortController();
  const io: WorkspaceEnvIo = {
    async stat() {
      return { dev: 1, ino: 1, mtimeMs: 1, size: text.length, isFile: () => true };
    },
    async open() {
      return {
        async stat() {
          return { dev: 1, ino: 5, mtimeMs: 1, size: text.length, isFile: () => true };
        },
        async read(buffer, offset, length) {
          const bytes = Buffer.from(text);
          const n = Math.min(length, bytes.length);
          bytes.copy(buffer, offset, 0, n);
          return { bytesRead: n };
        },
        close: () => {
          closeCalled = true;
          const pending = new Promise<void>((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("close failed")), 5_000);
            timer.unref?.();
          });
          queueMicrotask(() => ctrl.abort());
          return pending;
        },
      };
    },
  };
  const started = Date.now();
  const block = await prepareWorkspaceEnv({
    config: cfg({ envFiles: [ENV] }),
    prompt: "HTTP 401",
    messages: [],
    io,
    signal: ctrl.signal,
  });
  expect(closeCalled).toBe(true);
  expect(block).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1000);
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
      prompt: "HTTP 401",
      messages: [],
      io,
    });
  }
  reads.length = 0;
  await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/e/0.env"] }),
    prompt: "HTTP 401",
    messages: [],
    io,
  });
  expect(reads).toEqual(["/e/0.env"]);
  reads.length = 0;
  await prepareWorkspaceEnv({
    config: cfg({ envFiles: ["/e/64.env"] }),
    prompt: "HTTP 403",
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
    prompt: "HTTP 401",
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

function boot(
  config: Record<string, unknown>,
  current?: () => unknown,
  hooks?: { dispose?: () => void },
): UnifiedContextEngine {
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
    lifecycle: {
      onDispose: (fn: () => void) => {
        if (hooks) hooks.dispose = fn;
      },
    },
    agent: { events: { registerAgentEventSubscription: () => {} } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);
  return engine;
}

function body(messages: unknown): string {
  return JSON.stringify(messages);
}

it("does not inject by default, and preserves prior-turn envelope append-only across turns", async () => {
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
    prompt: "HTTP 401 unauthorized .env",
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

  // Next turn (request=1) keeps all prior message indices and references intact (append-only)
  // so prompt prefix cache is never rewritten, and does not inject a new workspaceEnv block.
  const assistant = { role: "assistant", content: "done" };
  const priorHistory = [...first.messages, assistant];
  const second = await engine.assemble({
    ...params,
    prompt: "the weather looks clear today",
    messages: priorHistory as never,
  });
  expect(second.messages).toHaveLength(priorHistory.length);
  for (let i = 0; i < priorHistory.length; i++) {
    expect(second.messages[i]).toBe(priorHistory[i]);
  }
  const later = body(second.messages);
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
    prompt: "HTTP 401",
    messages: [],
  });
  expect(body(skipped.messages)).not.toContain("[workspace_env]");

  const stopped = boot({ enabled: false, workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const off = await stopped.assemble({
    sessionId: "engine-off",
    sessionKey: "agent:example:main",
    prompt: "HTTP 401",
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
      prompt: "HTTP 401",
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
      return { dev: 1, ino: 1, mtimeMs: 1, size: 32, isFile: () => true };
    },
    async open(filePath) {
      return {
        async stat() {
          return { dev: 1, ino: 2, mtimeMs: 1, size: 32, isFile: () => true };
        },
        async read(buffer, offset, length) {
          reads.push(filePath);
          const text = `# ${COMMENT_CANARY}\nUNIFI_API_KEY=${CANARY}\n`;
          const bytes = Buffer.from(text);
          const n = Math.min(length, bytes.length);
          bytes.copy(buffer, offset, 0, n);
          return { bytesRead: n };
        },
        async close() {},
      };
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
    prompt: "HTTP 401",
    messages: [],
  });
  expect(body(positive.messages)).toContain("[workspace_env]");
  live = { workspaceEnv: { enabled: false, envFiles: [envPath] } };
  // Disabling workspaceEnv prevents new injections without mutating prior history.
  const disabledFresh = await engine.assemble({
    ...session,
    sessionId: "disable-fresh",
    prompt: "HTTP 401 again",
    messages: [],
  });
  expect(body(disabledFresh.messages)).not.toContain("[workspace_env]");
  expect(body(disabledFresh.messages)).not.toContain(CANARY);
  const disabledExisting = await engine.assemble({
    ...session,
    sessionId: "disable",
    prompt: "HTTP 401 again",
    messages: positive.messages,
  });
  expect(disabledExisting.messages).toHaveLength(positive.messages.length + 1);
  expect(disabledExisting.messages[0]).toBe(positive.messages[0]);
  expect(disabledExisting.messages[1]).toBe(positive.messages[1]);
  expect(disabledExisting.messages.filter((m) => isWorkspaceEnvMessage(m))).toHaveLength(1);
});

it("skips only workspaceEnv when its budget expires and still returns contributors", async () => {
  setWorkspaceEnvIoForTests({
    stat: () => new Promise(() => {}),
    open: () => new Promise(() => {}),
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
    prompt: "HTTP 401",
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
    prompt: "HTTP 401",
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

it("keeps a quoted turn-context user message on a contributor memo miss", async () => {
  const quoted = {
    role: "user" as const,
    content:
      'note <openclaw_turn_context version="1">not synthetic</openclaw_turn_context> [workspace_env]',
    timestamp: 1,
  };
  const tool = {
    role: "toolResult" as const,
    toolCallId: "t",
    content: [{ type: "text" as const, text: quoted.content }],
  };
  const engine = boot({});
  const session = { sessionId: "quote-miss", sessionKey: "agent:example:main" };
  const first = await engine.assemble({
    ...session,
    prompt: "hello there",
    messages: [quoted, tool] as never,
  });
  expect(first.messages).toContain(quoted);
  expect(first.messages).toContain(tool);
  const second = await engine.assemble({
    ...session,
    prompt: "a different question entirely",
    messages: [quoted, tool] as never,
  });
  expect(second.messages).toContain(quoted);
  expect(second.messages).toContain(tool);
  expect(body(second.messages)).toContain("not synthetic");
});

it("keeps ordinary messages that mention workspace markers", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const tool = {
    role: "toolResult" as const,
    toolCallId: "t",
    content: [
      {
        type: "text" as const,
        text: 'saw [workspace_env] and <openclaw_turn_context version="1"> in a normal result',
      },
    ],
  };
  const off = boot({});
  const disabled = await off.assemble({
    sessionId: "mention-off",
    sessionKey: "agent:example:main",
    prompt: "hello",
    messages: [tool] as never,
  });
  expect(disabled.messages).toContain(tool);

  const on = boot({ workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const casual = await on.assemble({
    sessionId: "mention-on",
    sessionKey: "agent:example:main",
    prompt: "hello",
    messages: [tool] as never,
  });
  expect(casual.messages).toContain(tool);
  expect(body(casual.messages)).not.toContain("[workspace_env] (names");

  const triggered = await on.assemble({
    sessionId: "mention-hit",
    sessionKey: "agent:example:main",
    prompt: "HTTP 401",
    messages: [tool] as never,
  });
  expect(triggered.messages).toContain(tool);
  expect(triggered.messages.some((message) => isWorkspaceEnvMessage(message))).toBe(true);
});

it("keeps workspaceEnv strictly append-only across same-run tool loops (no overwrite, no delete, max 1 per run) and across turns", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_750_000_000_000);
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const engine = boot({ workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const session = { sessionId: "pos", sessionKey: "agent:example:main" };
  const initialUser = { role: "user", content: "go" };
  const first = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [initialUser] as never,
  });
  const markedAt = first.messages.findIndex((message) => isWorkspaceEnvMessage(message));
  expect(markedAt).toBe(first.messages.length - 1);
  const injectedMsg = first.messages[markedAt];

  // Advance clock across multiple tool-loop turns in the same run.
  vi.advanceTimersByTime(15_000);
  const toolAuth = { role: "toolResult", toolCallId: "c1", content: "HTTP 403 Forbidden" };
  const second = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: [
      ...first.messages,
      { role: "assistant", content: [{ type: "toolCall", id: "c1" }] },
      toolAuth,
    ] as never,
  });
  // Exact same object reference (no overwrite, no new timestamp, no second injection).
  expect(second.messages[markedAt]).toBe(injectedMsg);
  expect(second.messages.filter((m) => isWorkspaceEnvMessage(m))).toHaveLength(1);
  expect(second.messages.indexOf(toolAuth as never)).toBeGreaterThan(markedAt);

  // Subsequent tool result with NO auth error must NOT delete the previously sent workspaceEnv.
  vi.advanceTimersByTime(15_000);
  const toolOk = { role: "toolResult", toolCallId: "c2", content: "ok" };
  const third = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: [
      ...second.messages,
      { role: "assistant", content: [{ type: "toolCall", id: "c2" }] },
      toolOk,
    ] as never,
  });
  expect(third.messages[markedAt]).toBe(injectedMsg);
  expect(third.messages.filter((m) => isWorkspaceEnvMessage(m))).toHaveLength(1);

  // Next user turn (request=1) keeps every prior message at its exact index (append-only).
  const assistantDone = { role: "assistant", content: "resolved" };
  const turn2Input = [...third.messages, assistantDone];
  const turn2 = await engine.assemble({
    ...session,
    prompt: "the weather looks clear",
    messages: turn2Input as never,
  });
  expect(turn2.messages).toHaveLength(turn2Input.length);
  for (let i = 0; i < turn2Input.length; i++) {
    expect(turn2.messages[i]).toBe(turn2Input[i]);
  }
  vi.useRealTimers();
});

it("injects at most once per run when triggered mid-tool-loop and never drops or overwrites later", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_750_000_000_000);
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const engine = boot({ workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const session = { sessionId: "mid-loop", sessionKey: "agent:example:main" };

  // Request 1: casual prompt -> no workspaceEnv.
  const req1 = await engine.assemble({
    ...session,
    prompt: "check service health",
    messages: [],
  });
  expect(req1.messages.some((m) => isWorkspaceEnvMessage(m))).toBe(false);

  // Request 2: toolResult has HTTP 401 -> strictly appended at tail with stable turn timestamp.
  vi.advanceTimersByTime(5_000);
  const req2Input = [
    { role: "user", content: "check service health" },
    { role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
    { role: "toolResult", toolCallId: "t1", content: "HTTP/1.1 401 Unauthorized" },
  ];
  const req2 = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: req2Input as never,
  });
  expect(req2.messages).toHaveLength(req2Input.length + 1);
  const wsMsg = req2.messages.at(-1)!;
  expect(isWorkspaceEnvMessage(wsMsg)).toBe(true);
  expect((wsMsg as { timestamp?: number }).timestamp).toBe(1_750_000_000_000);

  // Request 3: another toolResult with HTTP 403 -> no overwrite, no second injection.
  vi.advanceTimersByTime(5_000);
  const req3Input = [
    ...req2.messages,
    { role: "assistant", content: [{ type: "toolCall", id: "t2" }] },
    { role: "toolResult", toolCallId: "t2", content: "HTTP 403 Forbidden" },
  ];
  const req3 = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: req3Input as never,
  });
  expect(req3.messages).toHaveLength(req3Input.length);
  expect(req3.messages[req2Input.length]).toBe(wsMsg);
  expect(req3.messages.filter((m) => isWorkspaceEnvMessage(m))).toHaveLength(1);
  vi.useRealTimers();
});

it("does not false-trigger on PR review code diffs and excludes pr-review / kata-duty sessions", async () => {
  const text = `UNIFI_API_KEY=${CANARY}\nHOME_ASSISTANT_TOKEN=${CANARY}\n`;
  const { io, reads, stats } = fakeIo({
    [ENV]: { text, mtimeMs: 1, size: text.length },
    [CRED]: { text: CRED_CANARY, mtimeMs: 1, size: 4 },
  });
  const config = cfg({ envFiles: [ENV], credentialPaths: [CRED] });

  // PR diff / code snippets containing broad words like key, token, auth, secret, password, api_key, PR #401.
  const codeDiffs = [
    "diff --git a/src/auth.ts b/src/auth.ts\n+const api_key = process.env.API_KEY;\n+export function verifyToken(token: string, secret: string, password: string) { return key; }",
    "Review PR #401 on home-infra/kubernetes: check Secret manifest, oauth config, ssh key, sudoers, and .env.example on line 403",
    "ENOENT: no such file or directory, open '/tmp/build-output.json'",
  ];
  for (const diff of codeDiffs) {
    expect(
      await prepareWorkspaceEnv({
        config,
        agentId: "main",
        sessionKey: "agent:main:discord:direct:123",
        prompt: diff,
        messages: [],
        io,
      }),
    ).toBeUndefined();
  }
  expect(reads).toEqual([]);
  expect(stats).toEqual([]);

  // Excluded sessions stay silent even on explicit auth failures.
  for (const excludedKey of [
    "agent:main:pr-review:home-infra:kubernetes:pr-529",
    "agent:main:kata-duty:slot-1",
    "agent:main:pr-review",
    "agent:main:kata-duty",
  ]) {
    expect(
      await prepareWorkspaceEnv({
        config,
        agentId: "main",
        sessionKey: excludedKey,
        prompt: "HTTP 401 Unauthorized: invalid api key",
        messages: [],
        io,
      }),
    ).toBeUndefined();
  }
  expect(reads).toEqual([]);

  // Explicit auth failure signals still trigger on normal sessions.
  for (const signalPrompt of [
    "HTTP 401",
    "status: 403",
    "authentication failed",
    "invalid api key",
    "permission denied",
    "ENOENT: no such file or directory, open '/home/user/.env'",
  ]) {
    const block = await prepareWorkspaceEnv({
      config,
      agentId: "main",
      sessionKey: "agent:main:discord:direct:123",
      prompt: signalPrompt,
      messages: [],
      io,
    });
    expect(block, `expected trigger for: ${signalPrompt}`).toContain("UNIFI_API_KEY");
  }
});

it("rejects symlink and hardlink aliases of a credential file", async () => {
  const dir = tempDir();
  const cred = path.join(dir, "ani.token");
  const link = path.join(dir, "link.env");
  const hard = path.join(dir, "hard.env");
  writeFileSync(cred, "ONLY_IN_SECRET=1\n");
  symlinkSync(cred, link);
  linkSync(cred, hard);
  const viaLink = await prepareWorkspaceEnv({
    config: cfg({ envFiles: [link], credentialPaths: [cred] }),
    prompt: "HTTP 401",
    messages: [],
  });
  expect(viaLink ?? "").not.toContain("ONLY_IN_SECRET");
  resetWorkspaceEnvCache();
  const viaHard = await prepareWorkspaceEnv({
    config: cfg({ envFiles: [hard], credentialPaths: [cred] }),
    prompt: "HTTP 401",
    messages: [],
  });
  expect(viaHard ?? "").not.toContain("ONLY_IN_SECRET");
});

it("aborts workspace I/O when the session lifecycle ends and keeps contributors", async () => {
  const hooks: { dispose?: () => void } = {};
  setWorkspaceEnvIoForTests({
    stat: () => new Promise(() => {}),
    open: () =>
      new Promise(() => {
        hooks.dispose?.();
      }),
  });
  const engine = boot(
    {
      workspaceEnv: { enabled: true, envFiles: ["/app/.env"] },
      totalTimeoutMs: 20_000,
      contributorTimeoutMs: 20_000,
    },
    undefined,
    hooks,
  );
  getOrCreateTurnContextRegistry().register({
    id: "keep",
    priority: 10,
    prepareTurnContext: async () => ({ ephemeralContext: "KEEP-CONTRIBUTOR" }),
  });
  const started = Date.now();
  const result = await engine.assemble({
    sessionId: "abort-life",
    sessionKey: "agent:example:main",
    prompt: "HTTP 401",
    messages: [],
  });
  expect(Date.now() - started).toBeLessThan(4000);
  const rendered = body(result.messages);
  expect(rendered).toContain("KEEP-CONTRIBUTOR");
  expect(rendered).not.toContain("[workspace_env]");
});

it("does not let a retained prior-turn workspaceEnv suppress current-turn tool-loop injection or failover replay", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_750_000_000_000);
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const hooks = new Map<string, (...args: any[]) => unknown>();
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
    pluginConfig: { workspaceEnv: { enabled: true, envFiles: [envPath] } },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: (id: string, fn: (...args: any[]) => unknown) => hooks.set(id, fn),
    lifecycle: { onDispose: () => {} },
    agent: { events: { registerAgentEventSubscription: () => {} } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);

  const session = { sessionId: "prior-ws", sessionKey: "agent:example:main" };
  // Turn A injects wsA.
  hooks.get("before_model_resolve")!({}, { ...session, runId: "run-A", trigger: "user" });
  const turnA = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [],
  });
  const wsA = turnA.messages.find((m) => isWorkspaceEnvMessage(m))!;
  expect(wsA).toBeDefined();
  const historyAfterA = [
    ...turnA.messages,
    { role: "user", content: "HTTP 401" },
    { role: "assistant", content: "resolved A" },
  ];

  // Turn B starts with casual prompt (no injection), retaining wsA in history.
  vi.advanceTimersByTime(10_000);
  hooks.get("before_model_resolve")!({}, { ...session, runId: "run-B", trigger: "user" });
  const turnB1 = await engine.assemble({
    ...session,
    prompt: "check service B",
    messages: historyAfterA as never,
  });
  expect(turnB1.messages.filter((m) => isWorkspaceEnvMessage(m))).toEqual([wsA]);

  // Turn B hits HTTP 401 during promptless tool loop: wsA must NOT suppress Turn B injection.
  const turnB2Input = [
    ...historyAfterA,
    { role: "user", content: "check service B" },
    { role: "assistant", content: [{ type: "toolCall", id: "tb1" }] },
    { role: "toolResult", toolCallId: "tb1", content: "HTTP 401 Unauthorized" },
  ];
  const turnB2 = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: turnB2Input as never,
  });
  const wsInB2 = turnB2.messages.filter((m) => isWorkspaceEnvMessage(m));
  expect(wsInB2).toHaveLength(2);
  expect(wsInB2[0]).toBe(wsA);
  const wsB = wsInB2[1]!;
  expect(wsB).not.toBe(wsA);

  // Subsequent tool loop in Turn B keeps wsB in place without duplicating or overwriting.
  const turnB3 = await engine.assemble({
    ...session,
    prompt: undefined,
    messages: [
      ...turnB2.messages,
      { role: "assistant", content: [{ type: "toolCall", id: "tb2" }] },
      { role: "toolResult", toolCallId: "tb2", content: "HTTP 403 Forbidden" },
    ] as never,
  });
  expect(turnB3.messages.filter((m) => isWorkspaceEnvMessage(m))).toEqual([wsA, wsB]);

  // Failover retry of Turn B retains wsA in messages while omitting wsB: must replay exact wsB.
  const turnBRetry = await engine.assemble({
    ...session,
    prompt: "check service B",
    messages: historyAfterA as never,
  });
  expect(turnBRetry.messages.filter((m) => isWorkspaceEnvMessage(m))).toEqual([wsA, wsB]);

  // Same-turn retry where wsB was cloned, timestamp-prefixed, and merged with a Runtime part
  // while wsA stays in history must not append a second wsB copy or rewrite the prior prefix.
  const rawWsB = (wsB as unknown as { content: [{ type: "text"; text: string }] }).content[0].text;
  const mergedWsB = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawWsB}` },
      { type: "text", text: "Runtime: name=Ani | agent=main | session=agent:example:main" },
    ],
    timestamp: 123,
  };
  const mergedInput = [...historyAfterA, mergedWsB];
  const turnBMerged = await engine.assemble({
    ...session,
    prompt: "check service B",
    messages: mergedInput as never,
  });
  expect(turnBMerged.messages).toHaveLength(mergedInput.length);
  for (let i = 0; i < mergedInput.length; i++) {
    expect(turnBMerged.messages[i]).toBe(mergedInput[i]);
  }
  vi.useRealTimers();
});

it("does not duplicate workspaceEnv when OpenClaw clones, timestamps, and merges it into a multi-part user message", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const hooks = new Map<string, (...args: any[]) => unknown>();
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
    pluginConfig: { workspaceEnv: { enabled: true, envFiles: [envPath] } },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: (id: string, fn: (...args: any[]) => unknown) => hooks.set(id, fn),
    lifecycle: { onDispose: () => {} },
    agent: { events: { registerAgentEventSubscription: () => {} } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);

  const session = { sessionId: "dup-clone", sessionKey: "agent:main:cron:test" };
  hooks.get("before_model_resolve")!({}, { ...session, runId: "r-dup", trigger: "user" });
  const u0 = { role: "user", content: "cron preamble", timestamp: 1 } as never;
  const first = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [u0],
  });
  const ws = first.messages.find((m) => isWorkspaceEnvMessage(m)) as unknown as {
    content: [{ type: "text"; text: string }];
  };
  expect(ws).toBeDefined();

  // Simulate OpenClaw cloning ws, prepending a timestamp, and merging a Runtime text part.
  const mergedClone = {
    role: "user",
    content: [
      { type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${ws.content[0].text}` },
      { type: "text", text: "Runtime: name=Ani | agent=main | session=agent:main:cron:test" },
    ],
    timestamp: 2,
  };
  const runtimeCtx = { role: "user", content: "OpenClaw runtime context:", timestamp: 3 };
  const retryInput = [u0, mergedClone, runtimeCtx];
  const retry = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: retryInput as never,
  });
  expect(retry.messages).toHaveLength(retryInput.length);
  for (let i = 0; i < retryInput.length; i++) {
    expect(retry.messages[i]).toBe(retryInput[i]);
  }
  expect(
    retry.messages.filter((m) => JSON.stringify(m).includes("[workspace_env] (names/paths only")),
  ).toHaveLength(1);

  // Without a tracked turn (promptless tool loop after restart), a cloned same-turn copy
  // also suppresses duplication, while a cloned prior-turn copy before a completed assistant
  // reply does not suppress current-turn injection.
  const freshEngine = boot({ workspaceEnv: { enabled: true, envFiles: [envPath] } });
  const sameTurnPromptless = [
    u0,
    mergedClone,
    { role: "assistant", content: [{ type: "toolCall", id: "c1" }] },
    { role: "toolResult", toolCallId: "c1", content: "HTTP 401 Unauthorized" },
  ];
  const noDup = await freshEngine.assemble({
    sessionId: "no-turn-same",
    sessionKey: "agent:example:main",
    prompt: undefined,
    messages: sameTurnPromptless as never,
  });
  expect(noDup.messages).toHaveLength(sameTurnPromptless.length);

  const nextTurnPromptless = [
    u0,
    mergedClone,
    { role: "assistant", content: "done previous turn" },
    { role: "user", content: "new turn" },
    { role: "assistant", content: [{ type: "toolCall", id: "c2" }] },
    { role: "toolResult", toolCallId: "c2", content: "HTTP 401 Unauthorized" },
  ];
  const injected = await freshEngine.assemble({
    sessionId: "no-turn-next",
    sessionKey: "agent:example:main",
    prompt: undefined,
    messages: nextTurnPromptless as never,
  });
  expect(injected.messages).toHaveLength(nextTurnPromptless.length + 1);
  for (let i = 0; i < nextTurnPromptless.length; i++) {
    expect(injected.messages[i]).toBe(nextTurnPromptless[i]);
  }
  expect(isWorkspaceEnvMessage(injected.messages.at(-1)!)).toBe(true);

  // Noncanonical header line (extra text on the same line) must NOT suppress a valid trigger.
  const noncanonicalHeader = {
    role: "user",
    content: [
      {
        type: "text",
        text: ws.content[0].text.replace(
          "[workspace_env] (names/paths only; never print values)",
          "[workspace_env] (names/paths only; never print values) extra-same-line",
        ),
      },
    ],
    timestamp: 4,
  };
  const noncanonicalPromptless = [
    u0,
    noncanonicalHeader,
    { role: "assistant", content: [{ type: "toolCall", id: "c3" }] },
    { role: "toolResult", toolCallId: "c3", content: "HTTP 401 Unauthorized" },
  ];
  const noncanonicalOut = await freshEngine.assemble({
    sessionId: "no-turn-noncanonical",
    sessionKey: "agent:example:main",
    prompt: undefined,
    messages: noncanonicalPromptless as never,
  });
  expect(noncanonicalOut.messages).toHaveLength(noncanonicalPromptless.length + 1);
  expect(isWorkspaceEnvMessage(noncanonicalOut.messages.at(-1)!)).toBe(true);
});

it("resets workspaceEnv baseline when compactionSummary is replaced (1->1)", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  writeFileSync(envPath, "REAL_KEY=1\n");
  const hooks = new Map<string, (...args: any[]) => unknown>();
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
    pluginConfig: { workspaceEnv: { enabled: true, envFiles: [envPath] } },
    config: {},
    registerContextEngine: (_id: string, factory: (ctx: unknown) => UnifiedContextEngine) => {
      engine = factory({ workspaceDir: "/factory" });
    },
    on: (id: string, fn: (...args: any[]) => unknown) => hooks.set(id, fn),
    lifecycle: { onDispose: () => {} },
    agent: { events: { registerAgentEventSubscription: () => {} } },
  };
  plugin.register!(api as unknown as OpenClawPluginApi);

  const summaryA = {
    role: "compactionSummary",
    summary: "Summary A",
    tokensBefore: 5000,
    timestamp: 1,
  };
  const summaryB = {
    role: "compactionSummary",
    summary: "Summary B",
    tokensBefore: 6000,
    timestamp: 2,
  };
  const session = { sessionId: "ws-summary-replace", sessionKey: "agent:example:main" };

  // Turn A emits wsA after summaryA.
  hooks.get("before_model_resolve")!({}, { ...session, runId: "run-A", trigger: "user" });
  const tA = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryA] as never,
  });
  const wsA = tA.messages.find((m) => isWorkspaceEnvMessage(m))!;
  expect(wsA).toBeDefined();

  // Turn B starts with [summaryA, wsA, uA, aA] and injects wsB (baseline=1, summary=A).
  hooks.get("before_model_resolve")!({}, { ...session, runId: "run-B", trigger: "user" });
  const historyB = [
    summaryA,
    wsA,
    { role: "user", content: "HTTP 401", timestamp: 3 },
    { role: "assistant", content: "done A", timestamp: 4 },
  ];
  const tB = await engine.assemble({ ...session, prompt: "HTTP 401", messages: historyB as never });
  const wsB = tB.messages.filter((m) => isWorkspaceEnvMessage(m))[1]!;
  expect(wsB).toBeDefined();
  expect(wsB).not.toBe(wsA);
  const rawWsB = (wsB as unknown as { content: [{ type: "text"; text: string }] }).content[0].text;
  const clonedWsB = {
    role: "user",
    content: [{ type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawWsB}` }],
    timestamp: 5,
  };

  // Replacing summaryA with summaryB (1->1) while retaining both wsA and cloned wsB (2 > 1)
  // MUST NOT duplicate.
  const bothRetained = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryB, wsA, clonedWsB] as never,
  });
  expect(bothRetained.messages).toEqual([summaryB, wsA, clonedWsB]);

  // Replacing summaryA with summaryB (1->1) with exact wsB object ref MUST NOT duplicate.
  const exactRef = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryB, wsB] as never,
  });
  expect(exactRef.messages).toEqual([summaryB, wsB]);

  // Replacing summaryA with summaryB (1->1) while omitting wsB MUST replay exact wsB.
  const omitted = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryB] as never,
  });
  expect(omitted.messages).toEqual([summaryB, wsB]);
  expect(omitted.messages[1]).toBe(wsB);

  // Replacing summaryA with summaryB (1->1) while the exact prior wsA survives (wsB omitted)
  // MUST still replay exact wsB.
  const survivingPrior = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryB, wsA] as never,
  });
  expect(survivingPrior.messages).toEqual([summaryB, wsA, wsB]);
  expect(survivingPrior.messages[2]).toBe(wsB);

  // Replacing summaryA with summaryB (1->1) while structuredClone(wsA) survives (wsB omitted)
  // MUST still replay exact wsB rather than suppressing replay on an unproven text match.
  const clonedPriorWsA = structuredClone(wsA);
  const clonedSurvivingPrior = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryB, clonedPriorWsA] as never,
  });
  expect(clonedSurvivingPrior.messages).toEqual([summaryB, clonedPriorWsA, wsB]);
  expect(clonedSurvivingPrior.messages[2]).toBe(wsB);

  // Same raw summaryA with recall hint toggled on retry (availableTools adds sessions_history)
  // and only a cloned prior wsA must still replay exact wsB.
  const rawWsA = (wsA as unknown as { content: [{ type: "text"; text: string }] }).content[0].text;
  const clonedWsA = {
    role: "user",
    content: [{ type: "text", text: `[Sun 2027-01-03 00:00 GMT+8] ${rawWsA}` }],
    timestamp: 6,
  };
  const hintToggled = await engine.assemble({
    ...session,
    prompt: "HTTP 401",
    messages: [summaryA, clonedWsA] as never,
    availableTools: new Set(["sessions_history"]),
  });
  expect(hintToggled.messages).toHaveLength(3);
  expect(hintToggled.messages[1]).toBe(clonedWsA);
  expect(hintToggled.messages[2]).toBe(wsB);
});
