import { open, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Names and paths only. Env values are parsed far enough to skip quoted
 * multiline secrets, then discarded. Credential paths are stat'd, never opened.
 * Comments inside `.env` files are never copied.
 */
export interface WorkspaceEnvConfig {
  enabled: boolean;
  envFiles: string[];
  credentialPaths: string[];
  /** Optional static labels for discovered names. Never read from `.env` comments. */
  labels?: Record<string, string>;
  /** Extra case-insensitive triggers. Omitted means only the built-in list. */
  triggerKeywords?: string[];
  /** Omitted means every agent. */
  agents?: string[];
}

export interface WorkspaceEnvStat {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  isFile(): boolean;
}

export interface WorkspaceEnvFile {
  stat(): Promise<WorkspaceEnvStat>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export interface WorkspaceEnvIo {
  /** Credential paths only. Env files use `open` so the read is bounded to that handle. */
  stat(filePath: string): Promise<WorkspaceEnvStat>;
  open(filePath: string): Promise<WorkspaceEnvFile>;
}

const defaultIo: WorkspaceEnvIo = {
  stat: (filePath) => stat(filePath),
  async open(filePath) {
    const handle = await open(filePath, "r");
    return {
      stat: () => handle.stat(),
      read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
      close: () => handle.close(),
    };
  },
};

let ioOverride: WorkspaceEnvIo | undefined;

/** Test seam. Production calls leave this unset. */
export function setWorkspaceEnvIoForTests(io: WorkspaceEnvIo | undefined): void {
  ioOverride = io;
}

const NAME_RE = /^[A-Z][A-Z0-9_]+$/;
const EXCLUDED_SESSION_RE = /(?:^|:)(?:pr-review|kata-duty)(?::|$)/i;
const HTTP_AUTH_STATUS_RE =
  /(?:(?:\bhttp(?:\/[0-9.]+)?|\bstatus(?:\s*code)?|\bcode|\berror|\breturned|\bgot|\bresponse)\s*[:=]?\s*(?:401|403)(?![0-9])|(?<![0-9])(?:401\s+unauthorized|403\s+forbidden)(?![A-Za-z0-9_]))/i;
const AUTH_FAILURE_RE =
  /(?<![A-Za-z0-9_])(?:unauthorized|authentication\s+failed|auth\s+failed|login\s+failed|invalid\s+api[\s_-]?key|missing\s+api[\s_-]?key|api[\s_-]?key\s+(?:rejected|invalid|missing|expired|required)|invalid\s+(?:token|credentials?|secret)|missing\s+(?:token|credentials?|secret|env)|expired\s+token|permission\s+denied|access\s+denied|bad\s+credentials|EACCES)(?![A-Za-z0-9_])/i;
const CRED_ENOENT_RE =
  /(?:\bENOENT\b[\s\S]{0,160}(?:\.env(?![A-Za-z0-9_.-])|credential|creds?|token|secret|api[\s_-]?key)|(?:\.env(?![A-Za-z0-9_.-])|credential|creds?|token|secret|api[\s_-]?key)[\s\S]{0,160}\bENOENT\b)/i;
const CJK_AUTH_RE =
  /密碼錯誤|缺少憑證|找不到憑證|憑證錯誤|憑證無效|憑證過期|驗證失敗|認證失敗|授權失敗|權限不足|環境變數在哪|有哪些憑證|憑證路徑/;
const DOTENV_RE = /(?<![A-Za-z0-9_])\.env(?![A-Za-z0-9_.-])/i;
const GENERIC_PARENT_DIRS = new Set([
  "app",
  "cfg",
  "config",
  "configs",
  "cred",
  "creds",
  "credential",
  "credentials",
  "etc",
  "home",
  "key",
  "keys",
  "opt",
  "root",
  "secret",
  "secrets",
  "tmp",
  "token",
  "tokens",
  "usr",
  "var",
]);

const MAX_ENV_FILES = 3;
const MAX_NAMES = 20;
const MAX_CREDS = 8;
export const MAX_LISTED_PATHS = 32;
export const MAX_TRIGGER_KEYWORDS = 32;
export const MAX_LABEL_CHARS = 64;
export const MAX_ENV_FILE_BYTES = 64 * 1024;
export const MAX_ENV_BYTES = MAX_ENV_FILE_BYTES;
export const MAX_CACHE_ENTRIES = 64;
export const MAX_SCAN_CHARS = 4096;
export const WORKSPACE_ENV_HEADER = "[workspace_env] (names/paths only; never print values)";

interface EnvName {
  name: string;
  label?: string;
}

interface CacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  entries: EnvName[];
}

const cache = new Map<string, CacheEntry>();

export function resetWorkspaceEnvCache(): void {
  cache.clear();
}

export function normalizeWorkspaceEnv(config: WorkspaceEnvConfig): WorkspaceEnvConfig {
  const envFiles = [...(config.envFiles ?? [])];
  const credentialPaths = [...(config.credentialPaths ?? [])];
  const triggerKeywords = config.triggerKeywords ? [...config.triggerKeywords] : undefined;
  const labels = { ...(config.labels ?? {}) };
  if (envFiles.length > MAX_LISTED_PATHS || credentialPaths.length > MAX_LISTED_PATHS)
    throw new Error("workspaceEnv allows at most 32 envFiles and 32 credentialPaths");
  if (triggerKeywords && triggerKeywords.length > MAX_TRIGGER_KEYWORDS)
    throw new Error("workspaceEnv allows at most 32 triggerKeywords");
  for (const keyword of triggerKeywords ?? []) {
    if (typeof keyword !== "string" || keyword.length < 1 || keyword.length > MAX_LABEL_CHARS)
      throw new Error("invalid workspaceEnv triggerKeywords");
  }
  for (const [key, value] of Object.entries(labels)) {
    if (
      !NAME_RE.test(key) ||
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > MAX_LABEL_CHARS
    )
      throw new Error("invalid workspaceEnv labels");
  }
  const envNorm = new Set(envFiles.map((file) => path.resolve(file)));
  for (const cred of credentialPaths) {
    if (envNorm.has(path.resolve(cred)))
      throw new Error("workspaceEnv envFiles and credentialPaths must not overlap");
  }
  return {
    enabled: config.enabled,
    envFiles,
    credentialPaths,
    labels,
    ...(triggerKeywords ? { triggerKeywords } : {}),
    ...(config.agents ? { agents: [...config.agents] } : {}),
  };
}

export interface WorkspaceEnvInput {
  config: WorkspaceEnvConfig;
  agentId?: string;
  /** Session key for default exclusions (`*:pr-review:*`, `*:kata-duty:*`). */
  sessionKey?: string;
  /** Current user message. Empty when the host omitted the prompt. */
  prompt: string;
  /** True when assemble() was called without a prompt (same-turn tool loop). */
  promptMissing?: boolean;
  messages: readonly { role?: string; content?: unknown }[];
  signal?: AbortSignal;
  /** Remaining assembly budget. `0` skips the block without I/O. */
  budgetMs?: number;
  io?: WorkspaceEnvIo;
}

export async function prepareWorkspaceEnv(input: WorkspaceEnvInput): Promise<string | undefined> {
  const gate = openBudget(input.signal, input.budgetMs);
  try {
    return await assembleWorkspaceEnv(input, gate.signal);
  } catch {
    return undefined;
  } finally {
    gate.cancel();
  }
}

async function assembleWorkspaceEnv(
  input: WorkspaceEnvInput,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const { config } = input;
  if (!config.enabled || signal?.aborted) return;
  if (input.sessionKey && EXCLUDED_SESSION_RE.test(input.sessionKey)) return;
  if (config.agents && (input.agentId === undefined || !config.agents.includes(input.agentId)))
    return;
  const io = input.io ?? ioOverride ?? defaultIo;
  const parts = currentTurnParts(input.prompt, input.promptMissing === true, input.messages);
  if (parts.length === 0 || parts.every((part) => !part.trim())) return;
  const credSignals = config.credentialPaths.flatMap((filePath) => pathSignals(filePath));
  const keywords = config.triggerKeywords ?? [];
  const staticHit = parts.some(
    (part) => keywordHit(part) || extraHit(part, keywords) || matchesAny(part, credSignals),
  );
  const envFiles = config.envFiles.slice(0, MAX_LISTED_PATHS);
  const files: Array<{ filePath: string; entries: EnvName[] }> = [];
  for (const filePath of envFiles) {
    if (signal?.aborted) return;
    if (!oneLine(filePath)) continue;
    // Cold cache plus no static/credential trigger: do not stat or read `.env`.
    if (!staticHit && !cache.has(filePath)) continue;
    files.push({
      filePath,
      entries: await loadEnvNames(filePath, config.credentialPaths, io, signal, staticHit),
    });
  }
  if (signal?.aborted) return;
  const nameHit =
    !staticHit &&
    parts.some((part) =>
      matchesAny(
        part,
        files.flatMap((file) => file.entries.flatMap((entry) => nameSignals(entry.name))),
      ),
    );
  if (!staticHit && !nameHit) return;
  const creds: string[] = [];
  for (const filePath of config.credentialPaths.slice(0, MAX_LISTED_PATHS)) {
    if (signal?.aborted) return;
    if (!oneLine(filePath)) continue;
    if (await isRegularFile(filePath, io, signal)) creds.push(filePath);
  }
  if (signal?.aborted) return;
  return formatBlock(files, creds, config.labels ?? {});
}

function currentTurnParts(
  prompt: string,
  promptMissing: boolean,
  messages: readonly { role?: string; content?: unknown }[],
): string[] {
  // A non-empty prompt is a new user turn even when it repeats the previous prompt text.
  if (!promptMissing) return prompt ? [boundedText(prompt)] : [];
  if (!inFlightToolLoop(messages)) return [];
  const start = trailingLoopStart(messages);
  const parts: string[] = [];
  let userAt = start - 1;
  while (userAt >= 0 && isContextEnvelope(messages[userAt])) userAt--;
  const user = userAt >= 0 ? messages[userAt] : undefined;
  if (user?.role === "user") parts.push(boundedText(user.content));
  for (let i = start; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role !== "toolResult" && role !== "tool") continue;
    parts.push(boundedText(messages[i]?.content));
  }
  return parts;
}

function inFlightToolLoop(messages: readonly { role?: string; content?: unknown }[]): boolean {
  let sawTool = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    if (role === "tool" || role === "toolResult") {
      sawTool = true;
      continue;
    }
    if (!sawTool) return false;
    if (role === "assistant") return hasToolCall(messages[i]);
    return true;
  }
  return sawTool;
}

function trailingLoopStart(messages: readonly { role?: string; content?: unknown }[]): number {
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    if (
      role === "tool" ||
      role === "toolResult" ||
      (role === "assistant" && hasToolCall(messages[i]))
    ) {
      start = i;
      continue;
    }
    break;
  }
  return start;
}

function hasToolCall(message: { content?: unknown } | undefined): boolean {
  const content = message?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block.type === "toolCall" || block.type === "tool_use" || block.type === "functionCall"),
  );
}

function isContextEnvelope(message: { role?: string; content?: unknown } | undefined): boolean {
  if (message?.role !== "user") return false;
  return boundedText(message.content, 80).includes("<openclaw_turn_context");
}

function keywordHit(text: string): boolean {
  return (
    HTTP_AUTH_STATUS_RE.test(text) ||
    AUTH_FAILURE_RE.test(text) ||
    CRED_ENOENT_RE.test(text) ||
    CJK_AUTH_RE.test(text) ||
    DOTENV_RE.test(text)
  );
}

function extraHit(text: string, keywords: readonly string[]): boolean {
  for (const keyword of keywords) {
    if (/^[A-Za-z0-9_]+$/.test(keyword)) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(keyword)}(?![A-Za-z0-9_])`, "i");
      if (re.test(text)) return true;
    } else if (text.toLowerCase().includes(keyword.toLowerCase())) return true;
  }
  return false;
}

function nameSignals(name: string): string[] {
  return [name];
}

function pathSignals(filePath: string): string[] {
  const base = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath));
  const signals: string[] = [];
  if (base && base !== "." && base !== ".." && base.length >= 2) signals.push(base);
  if (
    parent &&
    parent !== "." &&
    parent !== ".." &&
    parent.length >= 2 &&
    !GENERIC_PARENT_DIRS.has(parent.toLowerCase())
  ) {
    signals.push(parent);
  }
  return signals;
}

function matchesAny(haystack: string, signals: string[]): boolean {
  const unique = [...new Set(signals)].filter((signal) => signal.length > 0);
  for (let i = 0; i < unique.length; i += 40) {
    const body = unique
      .slice(i, i + 40)
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join("|");
    if (!body) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_])(?:${body})(?![A-Za-z0-9_])`, "i");
    if (re.test(haystack)) return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundedText(content: unknown, limit = MAX_SCAN_CHARS): string {
  if (typeof content === "string") return content.slice(0, limit);
  if (!Array.isArray(content)) return "";
  let out = "";
  let left = limit;
  for (const block of content) {
    if (left <= 0) break;
    const piece =
      typeof block === "string"
        ? block
        : block && typeof block === "object" && "text" in block && typeof block.text === "string"
          ? block.text
          : "";
    const take = piece.slice(0, left);
    out += take;
    left -= take.length;
  }
  return out;
}

async function loadEnvNames(
  filePath: string,
  creds: readonly string[],
  io: WorkspaceEnvIo,
  signal: AbortSignal | undefined,
  allowRead: boolean,
): Promise<EnvName[]> {
  let fh: WorkspaceEnvFile | undefined;
  try {
    fh = await raceSignal(signal, io.open(filePath));
    const st = await raceSignal(signal, fh.stat());
    if (!st.isFile()) {
      cache.delete(filePath);
      return [];
    }
    if (await sharesCredentialInode(st, creds, io, signal)) {
      cache.delete(filePath);
      return [];
    }
    const hit = touchCache(filePath);
    if (
      hit &&
      hit.dev === st.dev &&
      hit.ino === st.ino &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size
    )
      return hit.entries;
    // A truncated prefix can split a quoted value and invent a name. Skip the whole file.
    if (!allowRead || st.size > MAX_ENV_FILE_BYTES) {
      cache.delete(filePath);
      return [];
    }
    const buf = Buffer.allocUnsafe(MAX_ENV_FILE_BYTES + 1);
    const { bytesRead } = await raceSignal(signal, fh.read(buf, 0, MAX_ENV_FILE_BYTES + 1, 0));
    if (bytesRead > MAX_ENV_FILE_BYTES) {
      cache.delete(filePath);
      return [];
    }
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const entries = parseEnvNames(text).map((name) => ({ name }));
    rememberCache(filePath, {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      size: st.size,
      entries,
    });
    return entries;
  } catch {
    cache.delete(filePath);
    return [];
  } finally {
    if (fh) {
      // Close can outlive the read. Abort during close must not keep assembly waiting.
      const closing = fh.close().catch(() => {});
      if (!signal) await closing;
      else {
        try {
          await raceSignal(signal, closing);
        } catch {
          /* Abort wins. A rejected close is already swallowed above. */
        }
      }
    }
  }
}

async function sharesCredentialInode(
  st: WorkspaceEnvStat,
  creds: readonly string[],
  io: WorkspaceEnvIo,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!Number.isFinite(st.dev) || !Number.isFinite(st.ino)) return false;
  for (const cred of creds) {
    try {
      const other = await raceSignal(signal, io.stat(cred));
      if (other.dev === st.dev && other.ino === st.ino) return true;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return false;
}

function touchCache(filePath: string): CacheEntry | undefined {
  const hit = cache.get(filePath);
  if (!hit) return;
  cache.delete(filePath);
  cache.set(filePath, hit);
  return hit;
}

function rememberCache(filePath: string, entry: CacheEntry): void {
  cache.delete(filePath);
  cache.set(filePath, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

const ASSIGN_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/**
 * Quote tracking follows every dotenv assignment. Only a top-level name outside
 * an open quote, and only `^[A-Z][A-Z0-9_]+$`, is returned. Values are discarded.
 */
export function parseEnvNames(text: string): string[] {
  const src = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const names: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < src.length) {
    const nl = src.indexOf("\n", i);
    const lineEnd = nl < 0 ? src.length : nl;
    const assigned = assignmentAt(src.slice(i, lineEnd));
    if (!assigned) {
      i = lineEnd + 1;
      continue;
    }
    const closeAt = assigned.quote ? findClose(src, i + assigned.quoteAt, assigned.quote) : -1;
    if (assigned.keep && !seen.has(assigned.name)) {
      seen.add(assigned.name);
      names.push(assigned.name);
    }
    if (closeAt >= 0) {
      const next = src.indexOf("\n", closeAt);
      i = next < 0 ? src.length : next + 1;
    } else i = lineEnd + 1;
  }
  return names;
}

function assignmentAt(
  line: string,
): { name: string; keep: boolean; quote: "'" | '"' | "`" | ""; quoteAt: number } | undefined {
  const start = line.search(/\S/);
  if (start < 0) return;
  let rest = line.slice(start);
  let base = start;
  if (rest.startsWith("#")) return;
  const exported = /^export\s+/.exec(rest);
  if (exported) {
    base += exported[0].length;
    rest = rest.slice(exported[0].length);
  }
  const eq = rest.indexOf("=");
  if (eq <= 0) return;
  const name = rest.slice(0, eq).trim();
  const valid = ASSIGN_KEY.test(name);
  const after = rest.slice(eq + 1);
  const value = after.trimStart();
  const mark = value[0];
  const quote = mark === "'" || mark === '"' || mark === "`" ? mark : "";
  if (!valid && !quote) return;
  return {
    name,
    keep: valid && NAME_RE.test(name),
    quote,
    quoteAt: quote ? base + eq + 1 + (after.length - value.length) : -1,
  };
}

function findClose(src: string, openAt: number, quote: "'" | '"' | "`"): number {
  if (quote === "'" || quote === "`") return src.indexOf(quote, openAt + 1);
  for (let i = openAt + 1; i < src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === '"') return i;
  }
  return -1;
}

async function isRegularFile(
  filePath: string,
  io: WorkspaceEnvIo,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const st = await raceSignal(signal, io.stat(filePath));
    return st.isFile();
  } catch {
    return false;
  }
}

function oneLine(value: string): boolean {
  return value.length > 0 && !/[\r\n]/.test(value);
}

function formatBlock(
  files: Array<{ filePath: string; entries: EnvName[] }>,
  creds: string[],
  labels: Record<string, string>,
): string | undefined {
  const present = files
    .map((file) => ({
      filePath: file.filePath,
      entries: file.entries.map((entry) => {
        const label = staticLabel(labels[entry.name]);
        return label ? { name: entry.name, label } : { name: entry.name };
      }),
    }))
    .filter((file) => file.entries.length > 0);
  const shown = present.slice(0, MAX_ENV_FILES);
  const lines: string[] = [WORKSPACE_ENV_HEADER];
  shown.forEach((file, index) => {
    const names = file.entries.slice(0, MAX_NAMES).map((entry) => {
      return entry.label ? `${entry.name} (${entry.label})` : entry.name;
    });
    const hiddenNames = file.entries.length - names.length;
    let line = `env(${file.filePath}): ${names.join(", ")}`;
    if (hiddenNames > 0) line += `, +${hiddenNames} more`;
    if (index === shown.length - 1 && present.length > shown.length)
      line += ` (+${present.length - shown.length} more files)`;
    lines.push(line);
  });
  if (creds.length > 0) {
    const shownCreds = creds.slice(0, MAX_CREDS);
    const hidden = creds.length - shownCreds.length;
    lines.push(`creds: ${shownCreds.join(", ")}${hidden > 0 ? `, +${hidden} more` : ""}`);
  }
  return lines.length > 1 ? lines.join("\n") : undefined;
}

function staticLabel(value: string | undefined): string | undefined {
  if (!value) return;
  const sanitized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[^\u0020-\u007e]/g, "")
    .replace(/[(),]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL_CHARS)
    .trim();
  if (!sanitized || sanitized.includes("=") || sanitized.includes("://")) return;
  if (/(^|[^A-Za-z0-9])sk-/i.test(sanitized) || /(^|[^A-Za-z0-9])ghp_/i.test(sanitized)) return;
  if (/bearer /i.test(sanitized)) return;
  return sanitized;
}

function openBudget(
  parent: AbortSignal | undefined,
  budgetMs: number | undefined,
): { signal: AbortSignal | undefined; cancel: () => void } {
  if (budgetMs === undefined && !parent) return { signal: undefined, cancel() {} };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (parent?.aborted || (budgetMs !== undefined && budgetMs <= 0)) ctrl.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  const timer =
    budgetMs !== undefined && budgetMs > 0 ? setTimeout(() => ctrl.abort(), budgetMs) : undefined;
  timer?.unref?.();
  return {
    signal: ctrl.signal,
    cancel() {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function raceSignal<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
