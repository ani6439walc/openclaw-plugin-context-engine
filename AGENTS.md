# Unified Context Engine - Agent Guide

Human overview, config & LCM rationale: [README](README.md). Keep this file scoped to code invariants & boundaries; !duplicate README prose.

## Modules & invariants

- `src/index.ts`, `src/config.ts`: plugin entry + live config reader. Keep defaults/bounds synced w/ [manifest](openclaw.plugin.json) & README. Config schema excludes `runtimeContext`.
- `src/registry.ts`: `TurnContextRegistryV1` at `globalThis[Symbol.for("openclaw.turnContextContributors.v1")]`. Per-ID stack; dispose removes own entry only & restores next entry if top removed. Attempt ledger lets legacy prompt hooks yield after engine attempt.
- `src/engine.ts`, `src/run-context-capture.ts`, `src/envelope.ts`: concurrent contributor fan-out, run identity, ephemeral `<openclaw_turn_context version="1">` envelope, durable `turn-advancement` receipts (SHA-256 key -> bool). Never persist envelopes to canonical transcript or `modelPromptProjection`.
- `src/model-guidance.ts` + `UnifiedContextEngine.assemble()`:
  - Notes wrap `assembleContributors()`; added as separate user msg only if `reserve()` passes budget. Return before `reserve()` => 0 notes.
  - Detect notes by `contextEngineNotes` field (`isNotesMessage`), !text. Max 1 copy per request.
  - Always call `TurnLifecycle.turn()` even when guidance off (records turn-start keys).
  - `turnStart()` lists proven cases only; unknown => `undefined` (0 notes). Never rely on text, failed match, missing data, or `runtimeContext.currentMessageId`. Only model replies of another run (`provider != "openclaw"`, valid `runId`) mark older history; !notices/toolResults.
  - Derive guidance per call from current model; never memoize w/ contributor output; never move to `systemPromptAddition` (host persists as `openclaw.system-prompt`). Read named fields of `params.runtimeContext` only.
  - Keep `GUIDANCE` wording aligned w/ Ani persona eval baseline. Update README path table on behavior change.
- `src/workspace-env.ts` runs after `assembleRegistered()` (`appendWorkspace()`), including memo hits. It is not part of the contributor memo key or envelope.
  - `workspaceEnv` defaults off (`enabled: false`). No hardcoded host paths. Omitted `agents` matches every agent; a list uses the same agent id as model guidance. `envFiles` and `credentialPaths` are mutually exclusive after `path.resolve` (max 32 each). Optional `labels` (default `{}`, name pattern `^[A-Z][A-Z0-9_]+$`, value 1–64) and `triggerKeywords` (max 32, each 1–64) come from config only.
  - The block is its own `<openclaw_turn_context version="1">` message, marked with non-enumerable `Symbol.for("openclaw.contextEngine.workspaceEnv")` (`markWorkspaceEnv`). `workspaceEnv` runs inside user-turn `assemble()`, and again on a promptless `assemble()` only when the host makes that call during a tool loop. OpenClaw 2026.12.27 default config does not re-invoke `assemble()` mid-tool-loop, so a tool result alone does not refresh the block. On a contributor memo miss, `stripEnvelopes` removes only synthetic envelopes this process marked (`isOwnEnvelope`, `isNotesMessage`, or `isWorkspaceEnvMessage`). It does not remove a normal user or toolResult that quotes the tags. A promptless re-assemble keeps a marked envelope so the refresh can replace it in place. `enabled: false` drops the marked copy. No current-turn trigger, no matching agent, engine or `workspaceEnv` `enabled: false`, a tight headroom, or an empty inventory => no block (0 tokens).
  - A non-empty `prompt` is a new turn: scan only that string, even when it repeats the previous user text (`繼續` / `繼續`). History is scanned only when `prompt` is omitted on a host `assemble()` and the tail is an in-flight tool loop (trailing `tool` / `toolResult`, or an assistant that still has a tool call, with no completed assistant reply after them). Then include the user message that started that loop, skipping turn-context envelopes, plus those trailing tool texts. Slice each text block to the remaining 4096 chars before concatenating. Never join full tool results first. A previous turn's `401` does not fire the next prompt.
  - Static triggers first: case-insensitive `401` `403` `unauthorized` `forbidden` `token` `password` `密碼` `api key` `apikey` `api_key` `key` `secret` `credential` `憑證` `ssh` `sudo` `.env` `oauth` `auth` (ASCII words are whole tokens), plus `triggerKeywords` and credential basename/parent from the configured path. Only then may `.env` be opened. A cold cache with none of those matches does not `stat` or `open` an env file. Name and leading `_` chains (length >= 4) match only after a warm `dev`+`ino`+`mtimeMs`+`size` cache hit.
  - Isolation: quote tracking covers every dotenv assignment (`^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=`, plus a quoted value after `=`), including lowercase, `_`, `.`, and `-` keys, and all three quote styles (`'...'`, `"..."` with `\"` / `\\`, and backticks). An unclosed quote does not swallow later lines. Only a top-level name outside an open quote that matches `^[A-Z][A-Z0-9_]+$` is kept. `#` comments are not names and are never copied. Open each env file with `fs.promises.open(path, "r")`, `fh.stat()` that handle, reject when `(dev, ino)` matches any `credentialPaths` `stat`. If `fh.stat().size > MAX_ENV_FILE_BYTES` (65536), or `fh.read(buf, 0, MAX_ENV_FILE_BYTES + 1, 0)` returns more than 65536 bytes, skip that file entirely (no truncated parse). Otherwise parse the bytes just read. Values are discarded in-process. `credentialPaths` are `stat`'d only, never opened. Cache holds at most 64 path entries (LRU). I/O races the remaining `totalTimeoutMs` and the run/session `AbortSignal` from `TurnLifecycle`. On abort or timeout, including an abort that arrives while `fh.close()` is still pending after a finished `read`, do not await `fh.close()`. Race it against the signal and swallow a rejected close with `fh.close().catch(() => {})`. Missing or unreadable files fail open and never throw out of `assemble()`.
- `src/compaction-engine.ts`, `src/compaction-*.ts`:
  - Host compacts by default. Enabling `compaction.enabled` needs reload only if disabled at registration (creates store/compactor); once created, live toggle works & `info.ownsCompaction` reads live flag.
  - Pipeline: `jev-selective` (Decision API, capped at `min(256, maxBatches*maxQuestionsPerBatch)`; `DECISION_INSTRUCTION` in `src/compaction-decisions.ts` stays BT-L1 Pure-ASCII w/ generic `skills/*/SKILL.md` + `skills/*/references/*` relevance/dedup scoring, !hardcoded persona names, !blind allowlist; matched `read` questions carry root-aware normalized full `path` + `latestForPath`) -> `jev-deterministic-fallback` (on Decision missing/error/timeout/non-convergence: keep conversation text, protected tail & toolCall args verbatim; O(N) oldest-first scan over all strictly-shrinking `toolResult`s outside protected tail within 56 KiB durable limit w/ chunked async yields so host `abortSignal` timers can fire mid-fallback, verified once via `count()`; defers ONLY latest-1 unpruned non-error, non-receipt `read` >= `minCandidateChars` per root-aware full-path key—never slicing at last `skills/`, keeping relative vs absolute keys distinct w/o explicit base dir, rejecting `..` traversal & non-`read` tools, excluding repeat-read receipts in both older & protected scans from superseding earlier full reads—after general/duplicate outputs, compacting deferred tier oldest-first if needed) -> `delegateCompactionToRuntime` w/ `FALLBACK_COMPACTION_INSTRUCTIONS` (unless `fallbackToRuntime:false`; appends to caller `customInstructions`, idempotent). Paired Decision & result-only fallback use separate positive-savings upper bounds; `compact()` reserves `max(raw, augmented)` tokens on native compaction summaries without double-counting. Always rethrow `abortSignal` before degrading/falling back.
  - `appendCompactionSummaryRecallHint()` in `src/compaction-projection.ts` (called in `UnifiedContextEngine.assemble()` after `projectCompactedMessages()` when `config.enabled & !lifecycle.disposed`):
    - Target: `role==="compactionSummary" & typeof summary==="string"` only (!`branchSummary`).
    - Gate: `sessionKey & availableTools?.has("sessions_history")` (fail-closed; no permission => unchanged ref).
    - Idempotent: skip if `summary.includes(COMPACTION_RECALL_HINT_MARKER)`.
    - Ephemeral & zero-transcript-mutation: shallow-copy array/msg only; never mutate inputs or persist to transcript.
    - Cache & guidance boundary: hint is deterministic per `sessionKey` (no timestamps/turn IDs), stays on `compactionSummary.summary` (!`systemPromptAddition`), preserves msg indices & `turnStart()` / `modelGuidance` placement; 0 summaries => unchanged ref.
- LCM boundaries: reuse OpenClaw native SQLite transcript + built-in `sessions_history` + Hindsight/QMD. !2nd SQLite, !recursive DAG summary tree, !extra tool schemas (`lcm_grep`/`lcm_expand`), !core patches.

## Upstream tracking & provenance

Standalone original plugin (!upstream fork). Target: [OpenClaw `2026.12.27`][openclaw-context] (`b93f6a2`; `v2026.12.21`..`v2026.12.27` host `src/context-engine` diff = 1 commit (`5255780a`, small-model history cap fix, no SDK API break)). On upgrades check `ContextEngine` SDK, `delegateCompactionToRuntime`, transcript fencing, atomic turn advancement, `openKeyedStoreV2`.

v1 registry (`f164efc`) shares code w/ Hindsight Memory [contributor integration][hindsight-v1] (`11098ae`); retain Vectorize notice in [LICENSE](LICENSE).

[openclaw-context]: https://github.com/openclaw/openclaw/tree/b93f6a2acf78c6d9ade22814545d6303f463cdae/src/context-engine
[hindsight-v1]: https://github.com/ani6439walc/openclaw-plugin-hindsight-memory/commit/11098ae

## Local verification

```sh
pnpm install --frozen-lockfile
pnpm exec prettier --check .
pnpm run typecheck
pnpm test -- --maxWorkers=1 --no-file-parallelism
pnpm run build
pnpm run test:plugin-loader
pnpm run test:compaction-loader
pnpm pack --dry-run
```
