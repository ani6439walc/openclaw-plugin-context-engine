import { stat, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Names and paths only. Env values are discarded at `=` and never stored.
 * Credential paths are stat'd, never opened.
 */
export interface WorkspaceEnvConfig {
  enabled: boolean;
  envFiles: string[];
  credentialPaths: string[];
  includeComments: boolean;
  maxCommentChars: number;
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

interface EnvName {
  name: string;
  label?: string;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  includeComments: boolean;
  maxCommentChars: number;
  entries: EnvName[];
}

const cache = new Map<string, CacheEntry>();

export function resetWorkspaceEnvCache(): void {
  cache.clear();
}

export interface WorkspaceEnvInput {
  config: WorkspaceEnvConfig;
  agentId?: string;
  prompt: string;
  messages: readonly { role?: string; content?: unknown }[];
  signal?: AbortSignal;
  io?: WorkspaceEnvIo;
}

export async function prepareWorkspaceEnv(input: WorkspaceEnvInput): Promise<string | undefined> {
  try {
    return await assembleWorkspaceEnv(input);
  } catch {
    return undefined;
  }
}

async function assembleWorkspaceEnv(input: WorkspaceEnvInput): Promise<string | undefined> {
  const { config, signal } = input;
  if (!config.enabled || signal?.aborted) return;
  if (config.agents && (input.agentId === undefined || !config.agents.includes(input.agentId)))
    return;
  const io = input.io ?? defaultIo;
  const files: Array<{ filePath: string; entries: EnvName[] }> = [];
  for (const filePath of config.envFiles) {
    if (signal?.aborted) return;
    if (!oneLine(filePath)) continue;
    files.push({
      filePath,
      entries: await loadEnvNames(filePath, config, io),
    });
  }
  const creds: string[] = [];
  for (const filePath of config.credentialPaths) {
    if (signal?.aborted) return;
    if (!oneLine(filePath)) continue;
    if (await isRegularFile(filePath, io)) creds.push(filePath);
  }
  if (signal?.aborted) return;
  const corpus = [input.prompt, ...recentToolTexts(input.messages)].join("\n");
  if (!triggered(corpus, files, creds)) return;
  return formatBlock(files, creds);
}

function triggered(
  corpus: string,
  files: Array<{ filePath: string; entries: EnvName[] }>,
  creds: string[],
): boolean {
  if (!corpus.trim()) return false;
  if (keywordHit(corpus)) return true;
  const signals: string[] = [];
  for (const file of files) {
    for (const entry of file.entries) signals.push(...nameSignals(entry.name));
  }
  for (const filePath of creds) signals.push(...pathSignals(filePath));
  return matchesAny(corpus, signals);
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

function keywordWindow(text: string): string {
  if (text.length <= 8000) return text;
  return `${text.slice(0, 4000)}\n${text.slice(-4000)}`;
}

function recentToolTexts(messages: readonly { role?: string; content?: unknown }[]): string[] {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < 2; i--) {
    const role = messages[i]?.role;
    if (role !== "toolResult" && role !== "tool") continue;
    texts.push(keywordWindow(contentText(messages[i]?.content)));
  }
  return texts;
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
  config: WorkspaceEnvConfig,
  io: WorkspaceEnvIo,
): Promise<EnvName[]> {
  const { includeComments, maxCommentChars } = config;
  let st: WorkspaceEnvStat;
  try {
    st = await io.stat(filePath);
  } catch {
    cache.delete(filePath);
    return [];
  }
  if (!st.isFile()) return [];
  const hit = cache.get(filePath);
  if (
    hit &&
    hit.mtimeMs === st.mtimeMs &&
    hit.size === st.size &&
    hit.includeComments === includeComments &&
    hit.maxCommentChars === maxCommentChars
  )
    return hit.entries;
  let entries: EnvName[];
  try {
    entries = await readNames(io, filePath, includeComments, maxCommentChars);
  } catch {
    return [];
  }
  cache.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    includeComments,
    maxCommentChars,
    entries,
  });
  return entries;
}

async function readNames(
  io: WorkspaceEnvIo,
  filePath: string,
  includeComments: boolean,
  maxCommentChars: number,
): Promise<EnvName[]> {
  const text = await io.readFile(filePath, "utf8");
  return parseEnvNames(text, includeComments, maxCommentChars);
}

function parseEnvNames(text: string, includeComments: boolean, maxCommentChars: number): EnvName[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const entries: EnvName[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const name = variableName(lines[i] ?? "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const label =
      includeComments && i > 0 ? usageLabel(lines[i - 1] ?? "", maxCommentChars) : undefined;
    entries.push(label ? { name, label } : { name });
  }
  return entries;
}

/** Left of `=` only. The remainder of the line is intentionally ignored. */
function variableName(line: string): string | undefined {
  let rest = line.trim();
  if (rest.startsWith("export") && /^\s/.test(rest.slice(6))) rest = rest.slice(6).trim();
  const eq = rest.indexOf("=");
  if (eq <= 0) return;
  const name = rest.slice(0, eq).trim();
  return NAME_RE.test(name) ? name : undefined;
}

function usageLabel(line: string, maxChars: number): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("#") || maxChars <= 0) return;
  const raw = trimmed.slice(1).trim();
  if (!raw || looksSecret(raw)) return;
  const sanitized = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[^\u0020-\u007e]/g, "")
    .replace(/[(),]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!sanitized || looksSecret(sanitized)) return;
  const capped = sanitized.slice(0, maxChars).trim();
  return capped || undefined;
}

function looksSecret(label: string): boolean {
  if (label.includes("=") || label.includes("://") || /bearer /i.test(label)) return true;
  if (/(^|[^A-Za-z0-9])sk-/i.test(label) || /(^|[^A-Za-z0-9])ghp_/i.test(label)) return true;
  const runs = label.match(/[A-Za-z0-9+/_=.-]{24,}/g);
  if (!runs) return false;
  return runs.some((run) => /\d/.test(run) || /[+/=]/.test(run));
}

async function isRegularFile(filePath: string, io: WorkspaceEnvIo): Promise<boolean> {
  try {
    const st = await io.stat(filePath);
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
): string | undefined {
  const present = files.filter((file) => file.entries.length > 0);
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
