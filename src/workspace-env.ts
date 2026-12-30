import { stat, readFile } from "node:fs/promises";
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
  mtimeMs: number;
  size: number;
  isFile(): boolean;
}

export interface WorkspaceEnvIo {
  stat(filePath: string): Promise<WorkspaceEnvStat>;
  readFile(filePath: string, encoding: "utf8"): Promise<string>;
}

const defaultIo: WorkspaceEnvIo = {
  stat: (filePath) => stat(filePath),
  readFile: (filePath, encoding) => readFile(filePath, encoding),
};

let ioOverride: WorkspaceEnvIo | undefined;

/** Test seam. Production calls leave this unset. */
export function setWorkspaceEnvIoForTests(io: WorkspaceEnvIo | undefined): void {
  ioOverride = io;
}

const NAME_RE = /^[A-Z][A-Z0-9_]+$/;
const WORD_KEYWORDS = [
  "unauthorized",
  "forbidden",
  "password",
  "credential",
  "apikey",
  "api_key",
  "oauth",
  "token",
  "secret",
  "sudo",
  "auth",
  "ssh",
  "key",
];
const WORD_RE = new RegExp(`(?<![A-Za-z0-9_])(?:${WORD_KEYWORDS.join("|")})(?![A-Za-z0-9_])`, "i");
const STATUS_RE = /(?<![0-9])(?:401|403)(?![0-9])/;
const PHRASE_RE = /api key/i;
const CJK_RE = /密碼|憑證/;
const DOTENV_RE = /\.env/i;

const MAX_ENV_FILES = 3;
const MAX_NAMES = 20;
const MAX_CREDS = 8;
const MIN_PREFIX = 4;
export const MAX_LISTED_PATHS = 32;
export const MAX_TRIGGER_KEYWORDS = 32;
export const MAX_LABEL_CHARS = 64;
export const MAX_ENV_BYTES = 64 * 1024;
export const MAX_CACHE_ENTRIES = 64;
export const MAX_SCAN_CHARS = 4096;

interface EnvName {
  name: string;
  label?: string;
}

interface CacheEntry {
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
      entries: await loadEnvNames(filePath, io, signal, staticHit),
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
  const parts: string[] = [];
  if (!promptMissing && prompt) parts.push(prompt.slice(0, MAX_SCAN_CHARS));
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "user") continue;
    // Contributor and workspace envelopes are role "user" but are not the turn's prompt.
    if (contentText(messages[i]?.content).includes("<openclaw_turn_context")) continue;
    lastUser = i;
    break;
  }
  const lastText = lastUser >= 0 ? contentText(messages[lastUser]?.content) : "";
  // A new prompt is its own turn. Tool results count only after that user message,
  // or during a prompt-less tool loop of the current turn.
  const continuation = promptMissing || (lastUser >= 0 && lastText === prompt);
  if (!continuation) return parts;
  if (promptMissing && lastUser >= 0) parts.push(lastText.slice(0, MAX_SCAN_CHARS));
  for (let i = lastUser >= 0 ? lastUser + 1 : 0; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role !== "toolResult" && role !== "tool") continue;
    parts.push(contentText(messages[i]?.content).slice(0, MAX_SCAN_CHARS));
  }
  return parts;
}

function keywordHit(text: string): boolean {
  return (
    PHRASE_RE.test(text) ||
    DOTENV_RE.test(text) ||
    CJK_RE.test(text) ||
    STATUS_RE.test(text) ||
    WORD_RE.test(text)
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
  const signals = [name];
  const parts = name.split("_");
  if (parts.length < 2) return signals;
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}_${parts[i]}` : parts[i]!;
    if (acc.length >= MIN_PREFIX) signals.push(acc);
  }
  return signals;
}

function pathSignals(filePath: string): string[] {
  const base = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath));
  const signals: string[] = [];
  for (const part of [base, parent]) {
    if (!part || part === "." || part === ".." || part.length < 2) continue;
    signals.push(part);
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

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (typeof block === "string") text += block;
    else if (
      block &&
      typeof block === "object" &&
      "text" in block &&
      typeof block.text === "string"
    )
      text += block.text;
    text += "\n";
  }
  return text;
}

async function loadEnvNames(
  filePath: string,
  io: WorkspaceEnvIo,
  signal: AbortSignal | undefined,
  allowRead: boolean,
): Promise<EnvName[]> {
  let st: WorkspaceEnvStat;
  try {
    st = await raceSignal(signal, io.stat(filePath));
  } catch {
    cache.delete(filePath);
    return [];
  }
  if (!st.isFile() || st.size > MAX_ENV_BYTES) {
    cache.delete(filePath);
    return [];
  }
  const hit = touchCache(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;
  if (!allowRead) {
    cache.delete(filePath);
    return [];
  }
  let entries: EnvName[];
  try {
    const text = capUtf8(await raceSignal(signal, io.readFile(filePath, "utf8")), MAX_ENV_BYTES);
    entries = parseEnvNames(text).map((name) => ({ name }));
  } catch {
    return [];
  }
  rememberCache(filePath, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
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

/** Top-level `NAME=` only. Quoted multiline values are skipped, never stored. */
export function parseEnvNames(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\n/);
  const names: string[] = [];
  const seen = new Set<string>();
  let quote: '"' | "'" | null = null;
  for (let line of lines) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (quote) {
      quote = resumeQuote(line, quote);
      continue;
    }
    const assigned = assignment(line);
    if (!assigned || seen.has(assigned.name)) {
      if (assigned) quote = unclosedQuote(assigned.value);
      continue;
    }
    seen.add(assigned.name);
    names.push(assigned.name);
    quote = unclosedQuote(assigned.value);
  }
  return names;
}

function assignment(line: string): { name: string; value: string } | undefined {
  let rest = line.trim();
  if (rest.startsWith("#")) return;
  if (rest.startsWith("export") && /^\s/.test(rest.slice(6))) rest = rest.slice(6).trim();
  const eq = rest.indexOf("=");
  if (eq <= 0) return;
  const name = rest.slice(0, eq).trim();
  if (!NAME_RE.test(name)) return;
  return { name, value: rest.slice(eq + 1).trimStart() };
}

function unclosedQuote(value: string): '"' | "'" | null {
  const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
  if (!quote) return null;
  return closingIndex(value.slice(1), quote) === undefined ? quote : null;
}

function resumeQuote(line: string, quote: '"' | "'"): '"' | "'" | null {
  return closingIndex(line, quote) === undefined ? quote : null;
}

function closingIndex(value: string, quote: '"' | "'"): number | undefined {
  if (quote === "'") {
    const at = value.indexOf("'");
    return at < 0 ? undefined : at;
  }
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === '"') return i;
  }
  return undefined;
}

function capUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  return bytes.subarray(0, maxBytes).toString("utf8");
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
  const lines: string[] = ["[workspace_env] (names/paths only; never print values)"];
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
