# Unified Context Engine

An OpenClaw 2026.12.27 context engine for plugins that prepare context for a single user turn. It starts contributors together, then appends their results to the model’s working history in priority order. The canonical user message and its persisted `modelPromptProjection` stay free of the temporary context. By default OpenClaw handles compaction. Selective compaction and [per-model guidance](#per-model-guidance) can be enabled separately.

The upstream [Context Engine baseline](https://github.com/openclaw/openclaw/tree/b93f6a2acf78c6d9ade22814545d6303f463cdae/src/context-engine) is OpenClaw `v2026.12.27`. Between `v2026.12.21` and `v2026.12.27`, `src/context-engine` had 1 commit (`5255780a`, small-model history cap fix) with no breaking ContextEngine SDK changes.

## Enable the engine

Build the extension with `pnpm install` and `pnpm run build`. Add its directory to your installation’s plugin load paths if needed, allow its ID if your installation uses an allowlist, and select it in your OpenClaw config. Merge these fields into your existing settings.

```json
{
  "plugins": {
    "slots": { "contextEngine": "context-engine" },
    "entries": {
      "context-engine": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {}
      },
      "hindsight-memory": { "config": { "turnContextMode": "auto" } },
      "skill-harness": { "config": { "routing": { "turnContextMode": "auto" } } }
    }
  }
}
```

The conversation-access grant enables the passive run capture and successful-attempt cleanup hooks. Each contributor needs a version that implements the v1 registry. Either contributor can be used independently. In `auto` mode their existing prompt hooks can handle turns that the engine did not attempt. An installation with no participating contributors passes history through while stripping synthetic envelopes only before a `compactionSummary` boundary.

Validate the merged config with `openclaw config validate`. Inspect the selected implementation with `openclaw plugins info context-engine --runtime --json`. To roll back, select the `legacy` slot and restore the contributors’ previous mode (the default is `hook`).

## Turn lifecycle

1. `before_model_resolve` captures available run and session identity. A failed model attempt keeps the capture for failover. Settled runs, ended sessions and plugin disposal release it, with a five-minute expiry backstop.
2. `assemble()` reads the current prompt and prior history. It skips empty or internal prompts and suppresses registered contributors on memory flushes. A locked model can omit the capture. The engine then derives the agent from the session key and uses the factory workspace. Live activity events requiring a run ID are unavailable on those turns.
3. Plugins register with `globalThis[Symbol.for("openclaw.turnContextContributors.v1")]`. With the stack-based registry, the newest active registration for each contributor ID is at the top of its stack. Removing a registration below the top keeps the current contributor active. Only removing the top can restore the next still-registered contributor. A deadline bounds each contribution, including contributors that ignore cancellation. A failed contributor leaves the remaining results usable. The shared attempt ledger allows prompt hooks to yield after a skip, error or timeout.
4. The engine appends a single `<openclaw_turn_context version="1">` user message to the returned history. To keep provider prompt prefix caches intact, normal cross-turn assemblies preserve prior-turn synthetic envelopes append-only instead of rewriting earlier message indices; synthetic envelopes that precede a `compactionSummary` boundary are stripped (`stripEnvelopesBeforeCompaction`). It never removes a normal user or tool result that quotes those tags, including a timestamp-prefixed quote. Downstream retention and conversation parsers must also recognize the envelope because tool loops and end-of-turn hooks can see it. Model guidance uses a second message with the same tag, so parsers must remove every match.
5. OpenClaw requires transcript fencing and atomic turn advancement for durable sessions. The engine reads the host-supplied history prefix and records a SHA-256 digest of each accepted advancement key with a boolean value in the host’s bounded `turn-advancement` namespace (capped at 8,192 entries with `evict-oldest` and an upper-bound 7-day default TTL; entries may be evicted earlier under the 8,192-entry cap). Migrated legacy `@retained.turn-advancement` receipts receive a fresh 7-day TTL from migration time, skip keys already present in the bounded store, drop oldest excess rows beyond available capacity without displacing newer bounded receipts, and delete only snapshotted legacy keys in chunks. On a bounded miss, `commitTurn()` continues to consult `@retained.turn-advancement` so late legacy writers cannot cause duplicate turns to report `committed`. Rolling back to a version that reads only `@retained.turn-advancement` will not see receipts written only to the bounded namespace. Prompt, history and contributor output are never written to that store.

A later-loaded plugin reuses the process's existing compatible v1 registry,
including a single-slot registry initialized by an older plugin. Update Context
Engine, Skill Harness, and Hindsight Memory together. Stack behavior takes effect
when an updated plugin initializes the registry first. If the Gateway already
has a single-slot registry, fully restart the Gateway process after updating all
three plugins so an updated plugin initializes the new registry.
If you cannot confirm which plugin first initialized the global registry in the
current process, fully restart the Gateway after updating all three plugins to
avoid reusing a single-slot registry.

## Engine settings

| Setting                | Default | Behavior                                                                                                                       |
| ---------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`              | `true`  | Set to false to skip contributor envelopes.                                                                                    |
| `contributorTimeoutMs` | `23000` | Default contributor deadline, 500–60000 ms.                                                                                    |
| `totalTimeoutMs`       | `25000` | Assembly deadline, 500–60000 ms and at least the default contributor deadline.                                                 |
| `contributorTimeouts`  | `{}`    | Individual deadlines by contributor ID, 500–60000 ms, capped at the remaining assembly deadline.                               |
| `maxInjectedChars`     | `24000` | Complete envelope length, 1000–120000 UTF-16 code units. Truncation preserves code points and the closing tag.                 |
| `minHeadroomTokens`    | `512`   | Skip preparation below this estimated free history budget, 0–16000 tokens. The text estimate is one token per four characters. |
| `disabledContributors` | `[]`    | Contributor IDs to exclude from ordinary fan-out.                                                                              |
| `ephemeralCacheOptOut` | `false` | Set to true to add `cacheCheckpoint: false`. This can reduce intra-turn cache reuse on direct Anthropic tool loops.            |
| `modelGuidance`        | off     | Short built-in guidance for listed models. See the next section.                                                               |
| `workspaceEnv`         | off     | Names and paths only, on auth-like turns. See [Workspace environment names](#workspace-environment-names).                     |
| `debugPerfTiming`      | `false` | Log per-contributor outcomes and durations. Assemblies with a run ID also emit `plugin:context-engine` timing events.          |

The appended user message can cause OpenClaw’s optional decision-based tool prefilter to retain the full baseline toolset. The automated two-turn check uses a local OpenAI-compatible provider fixture. It does not measure cache performance or exercise Google or Anthropic transport behavior.

## Workspace environment names

`workspaceEnv` is off by default. When it is on, a short names-and-paths block is its own ephemeral `<openclaw_turn_context version="1">` message, marked with `Symbol.for("openclaw.contextEngine.workspaceEnv")` and stamped with the run's stable turn timestamp. It evaluates on a user-turn `assemble()`, and on a promptless `assemble()` during an in-flight tool loop only if this run has not already injected one. Within a run, injection is strictly append-only (at most once per run): the engine never overwrites an existing `workspaceEnv` message in place, never deletes a previously sent copy mid-run, and recognizes host-cloned, timestamp-prefixed, or multi-part merged copies in the same run (as does contributor memo dedup) while preferring replay over suppression whenever a text match cannot be distinguished from an identical prior-turn envelope (including across a replaced compaction summary). Across normal turns, prior synthetic envelopes stay in place so provider prefix caches are not rewritten; turning `workspaceEnv` off prevents new injections without rewriting prior history. Sessions matching `*:pr-review:*` or `*:kata-duty:*` are excluded by default. A turn that does not match a current-turn trigger adds nothing.

```json
{
  "workspaceEnv": {
    "enabled": true,
    "envFiles": ["/path/to/.env"],
    "credentialPaths": ["/path/to/ani.token"],
    "triggerKeywords": ["unifi"],
    "labels": { "UNIFI_API_KEY": "Unifi controller" },
    "agents": ["main"]
  }
}
```

`agents` uses the same agent id as [per-model guidance](#per-model-guidance). Leave it out to include every agent. An empty list is invalid. Paths come only from config. The plugin does not assume a home directory. `envFiles` and `credentialPaths` must not resolve to the same path (`path.resolve`, at most 32 entries each). There is no `includeComments` or `maxCommentChars` setting. `labels` is optional and defaults to `{}`: keys must match `^[A-Z][A-Z0-9_]+$`, and each value is 1–64 characters. `triggerKeywords` is optional (at most 32 strings, each 1–64 characters).

The block is considered only for the `assemble()` call the host actually makes. A non-empty `prompt` is always a new turn: only that string is scanned, even when it is the same text as the previous turn (two turns that both say `繼續` do not reuse a `401` from the first). When the host omits `prompt`, the engine scans history only if the tail is still an in-flight tool loop: trailing `tool` / `toolResult` messages, with no completed assistant reply after them. It then reads the user message that started that loop and those trailing tool texts. OpenClaw 2026.12.27 does not make that promptless call during a tool loop unless something else invokes `assemble()` again. Each text block is cut to the remaining 4096 characters before it is concatenated. A `401` from a previous completed turn does not fire a new casual prompt.

Static checks run before any env file is opened:

- Explicit authentication-failure or missing-environment signals (case-insensitive): HTTP/status `401`/`403` cues (`HTTP 401`, `status: 403`, `401 unauthorized`, `403 forbidden`), auth/permission errors (`unauthorized`, `authentication failed`, `auth failed`, `login failed`, `invalid/missing api key`, `api key rejected/invalid/missing/expired/required`, `invalid/missing token/credential/secret`, `expired token`, `permission denied`, `access denied`, `bad credentials`, `EACCES`), `ENOENT` paired with credential or `.env` cues, exact `.env` (excluding `process.env` and `.env.example`), CJK auth-failure/credential-lookup phrases (`密碼錯誤`, `缺少憑證`, `驗證失敗`, etc.), plus any configured `triggerKeywords`. Broad words like `key`, `token`, `auth`, `secret`, and `password` do not trigger on their own so code diffs and PR reviews do not false-trigger.
- The basename or non-generic parent directory of a configured credential path (`incident-claims`, `ani.token`; generic directory names like `config`, `credentials`, `secrets`, `app` are ignored). This uses the path string only. The file is not opened to decide the trigger.

An exact discovered env name (`UNIFI_API_KEY`, `HOME_ASSISTANT_TOKEN`) matches only after that file is already in the cache (`dev`, `ino`, `mtimeMs`, and `size`). Loose short prefixes like `HOME` do not trigger. A cold cache and a casual prompt do not `stat` or open `.env`.

```text
[workspace_env] (names/paths only; never print values)
env(/path/to/.env): UNIFI_API_KEY (Unifi controller), GHOST_ADMIN_KEY
creds: /path/to/ani.token
```

Secret isolation:

- Parsing is quote-aware and names-only. Every dotenv assignment is tracked first, including lowercase and leading-underscore keys (`^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=`) and a quoted value after any other `=`. Single quotes, double quotes (`\"` and `\\` escapes), and backticks may span lines. Those interior lines are not assignments. If the closing quote is missing, only that line is consumed and later lines are parsed again. After the quote state is resolved, only a top-level name matching `^[A-Z][A-Z0-9_]+$` is kept. The value is discarded in-process and is never stored, logged, or injected. `#` comments are not names and are never copied into the prompt.
- A label is taken only from `labels[NAME]` for a name that was actually discovered. It is reduced to one ASCII line of at most 64 characters and dropped when it contains `=`, `sk-`, `ghp_`, `Bearer `, or `://`.
- An env file is opened only on a static trigger or when a warm cache entry's `dev`, `ino`, `mtimeMs`, and `size` no longer match. The open uses `fs.promises.open(path, "r")`, then `stat` on that handle. If that size is greater than 64 KiB, the file is skipped and no names are taken from it. Otherwise the engine reads 64 KiB + 1 byte. If that read returns more than 64 KiB, the file is skipped the same way, so a quoted value that crosses the cap cannot be cut into a fake name. A file that fits is parsed in full. The cache keeps at most 64 paths and evicts the oldest.
- `credentialPaths` are checked with `stat` only, and only after a trigger has decided to emit a block. The file is never opened. A path that resolves to the same path as an env file is rejected at config validation. A symlink, hard link, or other path that has the same `(dev, ino)` as a credential path is not read and contributes no names.
- Workspace I/O is raced against the remaining `totalTimeoutMs` and the run or session `AbortSignal`. On timeout, abort, or dispose, only this block is skipped. `fh.close()` is raced against that same signal, so an abort during `open`, `stat`, `read`, or a `close` that is still pending after a finished read does not block assembly. A rejected `close` is swallowed. Contributor text already assembled is kept.
- A missing or unreadable file is skipped. `assemble()` still returns the turn.

Shown entries are capped (3 env files, 20 names per file, 8 credential paths) and the extra count is explicit.

## Per-model guidance

Guidance is off by default. A config change takes effect on the next assembly.

```json
{
  "modelGuidance": {
    "enabled": true,
    "agents": ["main"],
    "profiles": { "grok-4.7": "grok", "muse-spark-1.3": "muse" }
  }
}
```

`agents` limits guidance to those agent IDs. The engine uses the agent ID from the host's session target, then the run capture or the session key. Leave it out to include every agent. An empty list is invalid, and an unknown agent never matches a list. `profiles` maps a model name to one of the built-in prompts, `grok` or `muse`, in [`src/model-guidance.ts`](src/model-guidance.ts). The example shows the default list. Setting `profiles` replaces it. Other models, including GPT, get no guidance.

### Model names

Write the plain model name as the key, without a provider. The engine removes one provider prefix from the model of the current attempt. The rest must match exactly, including case.

| Model                                              | `grok-4.7` key                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `grok-4.7`, `bifrost/grok-4.7`, `xai/grok-4.7`     | Match                                                                                               |
| `grok-4.6`, `grok-4.7-fast`                        | No match                                                                                            |
| `a/b/grok-4.7`, such as `openrouter/x-ai/grok-4.7` | No match. OpenClaw reads the model as `b/grok-4.7`, because only the first slash ends the provider. |

### Placement

The engine puts the guidance in an ephemeral user message of its own, called notes below. It goes after the contributor envelope and before the user's message. It does not use `systemPromptAddition`. OpenClaw 2026.12.27 stores the complete system prompt, including that addition, in the transcript as `openclaw.system-prompt`. A system prompt that changes with the model also comes before the conversation history, so providers could no longer reuse the cached history. The cost of this placement is that a user-role message carries less authority than a system prompt. A turn that had no envelope before also gains one, so the provider reads that turn's messages again on the next turn.

The history can already hold the current message, for example after a failover. The engine must then put the notes before it, not at the end. It adds notes only in the cases below. Each one rests on data that the host stored with a message, or on the engine's own record of the turn. Everything else goes without notes, because no notes are better than misplaced ones.

| Case                | Evidence                                                                                                                                     | Notes go                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| The input is named  | A user message has the `idempotencyKey` `<runId>:user` of the current run.                                                                   | Before that message                     |
| New turn            | Every message in the history is provably older. An empty history has none to check.                                                          | At the end                              |
| Later call of a run | The engine recorded the message keys at the first call of the run. One message has a new key, and every message before it is provably older. | Before the first message with a new key |
| Replay              | The messages still hold the engine's notes, which a field on the message marks.                                                              | Where they are                          |

A message is provably older in these cases only:

- It is a model reply that the host stored for another run, or it comes before one. The reply needs a valid, non-empty run ID and a model provider. A stopped reply counts too. This holds because runs of a session follow each other and the host stores an input when its run starts.
- It is the input `<runId>:user` of the run that the engine saw before this one, or it comes before that input.
- Its key was already there at the first call of the run.
- It is the result of a tool call in an older reply. The run ID of the result does not matter, because the host can fill in a missing result later and sign it with the run of that moment.
- It is a notice: a `custom` message, a user message that the host marked `synthetic`, a reply from the provider `openclaw`, or an envelope that this engine built. Notices can appear at any time, so they only do not count against a new turn.

The engine never reads the text of a message or a prompt for this. It also ignores the host's `runtimeContext.currentMessageId`, because that ID can name the message that the current one replies to. This happens after a restart, and on some channels with every reply.

| Surface                                          | New turn                                                                               | Goes without notes                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Discord, LINE and other channels                 | Notes on the first turn and after any stored model reply, also a stopped or failed one | One turn after a message that got no stored reply. A run that continues such a message after a restart |
| Control UI, RPC, `openclaw agent` in the Gateway | The same, and also after a message that got no stored reply                            | One turn after such a message if it came from another surface or before the plugin loaded              |
| Cron, merged channel messages                    | As on channels                                                                         | As on channels                                                                                         |
| `openclaw agent --local`, a locked model         | Notes on the first turn of the session only                                            | Retries and later turns, because the engine gets no run ID                                             |

A failover or retry continues from the record of the first call of its run. If the history was unclear in that call, there is no such record, and a later call needs one of the other cases.

OpenClaw assembles again for each failover attempt and passes that attempt's model. The engine derives the guidance on every call and never caches it with contributor output, so a fallback model cannot receive the previous model's guidance.

| Assembly path                                                        | Guidance    | Reason                                                                                                                                                                        |
| -------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal turn, no contributors, contributor failure or aborted fan-out | Yes         | Guidance does not depend on contributors.                                                                                                                                     |
| Memo hit in a tool loop or retry                                     | Yes         | Derived from the model of this call. The text and timestamp stay identical within a turn.                                                                                     |
| Low headroom                                                         | If it fits  | Contributors get the room that is left after the guidance. If it does not fit, they keep the whole budget.                                                                    |
| Internal turn                                                        | Yes         | The reply can still reach a person.                                                                                                                                           |
| Empty prompt, such as an image-only message                          | Yes         | The model still answers the speaker.                                                                                                                                          |
| Failover or retry after the host stored the current message          | Yes         | They go before that message, not at the end. The host's tool loop replays everything from it on, so notes after it would appear twice. This holds if older messages are gone. |
| First sight of a run whose current message is already in the history | If named    | They go before the message if it has the key of the run. Otherwise nothing tells it from an old message that nobody answered.                                                 |
| An unknown message after the last older reply                        | No          | Examples are a branch or compaction summary, a reply without a valid run ID, and a message that got no reply. Each can be, hide or follow the current message.                |
| New turn after a failed or aborted one                               | If provable | They go at the end if the earlier run left a stored reply, or if its input carries the ID of the run that the engine saw before.                                              |
| Summary without a reply of an earlier run after it                   | No          | Compaction may have hidden the current message. Notes return once the run names its input or a later reply is stored.                                                         |
| Replay without a prompt                                              | Yes         | Notes stay where they are. Notes that no longer apply are removed, for example after a config change.                                                                         |
| Memory flush                                                         | No          | The model writes files for the host and nobody reads a reply.                                                                                                                 |
| Assembly that fails before the budget check in `reserve()`           | No          | It is not known whether the notes fit.                                                                                                                                        |
| `enabled: false`, or an engine disposed before or during assembly    | No          | Notes from an earlier call are removed first. Otherwise the history stays as it is.                                                                                           |

### Limits

- Generic CLI backends use only `systemPromptAddition` from a context engine and ignore assembled messages. They receive no guidance and no contributor envelope.
- Notes need the run IDs that OpenClaw stores. The host normally writes one with each reply that it stores for a run, and failover attempts of the run share it. The ID says which run wrote the message. It does not prove the order of turns for every message: a tool result that the host fills in later can carry the ID of the current run, and notices can carry the ID of any run. If the last reply of a session has no valid ID, for example because it was imported, the next turn goes without notes. The turn after it has them again.
- If the plugin is loaded in the middle of a run, that turn has notes only if the run names its input.
- `before_model_resolve` reports the run ID once per run, and the engine drops it after a successful attempt. If the host then retries without an ID, the engine continues the run that it saw start and has not seen settle.
- A locked model does not trigger `before_model_resolve`, so the engine gets no run ID. See the table of surfaces above.

## Selective compaction (LCM-inspired lossless context management)

Set `plugins.entries["context-engine"].config.compaction.enabled` to `true` to let the engine compact tool traffic. If selective compaction was disabled when the plugin registered, enabling it requires a plugin reload to create the store and compactor. If it was enabled at registration, you can disable and re-enable it live using the existing compactor. With a compactor present, `info.ownsCompaction` reads the current flag immediately.

Pair selective compaction with `agents.defaults.contextPruning.hardClear.enabled: false` when using `cache-ttl`, or use pruning mode `off`. Hard clear can overwrite the retrieval hints.

### Three-stage compaction pipeline

1. **Selective Decision-scored compaction (`jev-selective`)**: Older bulky tool calls and results outside the protected recent window are scored together against recent user/assistant text and the session activity summary. For `read` results loading skill or reference guides (`skills/*/SKILL.md`, `skills/*/references/*`), the Decision rubric scores by ongoing relevance to the current conversation context, tone, and task—retaining only the latest read per canonical path when still applicable, compacting older duplicate reads, and scoring low normally when the topic has switched to an unrelated domain. Scores below `keepThreshold` (0.50) replace those bodies with compact anchors in the model's assembled history while leaving the canonical transcript verbatim. Protected recent messages and retained tool data stay untouched. When a provider rewrites a tool-call ID, the engine uses a SHA-256 fingerprint of the original payload and stable message metadata to find its anchor; ambiguous replay matches stay verbatim. The bounded host store holds anchor metadata only, up to 56 KiB per session and 1,024 sessions. The built-in `sessions_history` tool retrieves a canonical message using its ID with `includeTools=true, limit=1` (OpenClaw 2026.12.27 caps retrieved tool-result text at **4,000 characters**). Sessions without that tool receive a short omission marker. The engine reuses the current turn’s exact envelope through tool calls and retries.
2. **Safe deterministic degradation (`jev-deterministic-fallback`)**: If the Decision API is unavailable, times out, returns invalid scores, or selective scoring cannot converge, the engine degrades deterministically before resorting to lossy summarization. It preserves all user/assistant conversation text, the protected recent window, and tool-call arguments, and projects only the oldest bulky `toolResult` bodies outside the protected window (with the same ephemeral `sessions_history` anchors and zero transcript mutation) until the reclaim and token-budget targets are met. General outputs and older duplicate reads of the same root-aware normalized skill/reference path are compacted first; repeat-read receipts never supersede an earlier full document, and only the latest full read per path is deferred until after general outputs (and still compacted oldest-first if general outputs alone cannot meet the target budget).
3. **Runtime fallback with dynamic recall hint (`delegateCompactionToRuntime`)**: Only if deterministic degradation still cannot converge (for example, text-only history, tight budgets, `transcript_bytes` preflight caps, or durable anchor store limits) does the engine delegate to OpenClaw's native runtime compaction (unless `fallbackToRuntime: false`). When delegating, the engine appends concise fidelity instructions via `customInstructions` so the summarizer keeps exact paths, commands, exit codes, errors, identifiers, decisions, and pending asks. On every subsequent `assemble()`, whenever a native `compactionSummary` message appears in history and the session has `sessions_history` permission, the engine appends a single-line ephemeral, idempotent recall hint directly to that summary message naming the current `sessionKey` and available query options (`conversationOnly: true`, `view: "exec" | "files"`, `cursor: olderCursor`, `maxChars <= 64000`). Sessions without `sessions_history` permission never receive the hint, and the hint is never written to the canonical transcript or system prompt.

Defaults protect the most recent 30,000 tokens, subject to a 50% share, a six-message minimum, and intact tool pairs. Candidates start at 600 characters. Up to four 64-question batches use the configured Decision model with an 8-second deadline per batch. Automatic compaction must reclaim 4,000 tokens and 10% of the projected window while fitting 75% of the token budget. The [plugin manifest](openclaw.plugin.json) lists the remaining options, defaults and bounds. Disable `compaction.enabled` to resume normal host compaction.

### Design comparison: LCM (`arXiv:2605.04050v1`) & `martian-engineering/lossless-claw`

The compaction pipeline draws on core ideas from **LCM: Lossless Context Management** (`arXiv:2605.04050v1`, Voltropy PBC) and **`martian-engineering/lossless-claw`**, adapted to OpenClaw's native architecture:

| Aspect                  | Adopted                                                                                                                                                                  | Deliberately not adopted (and why)                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Canonical storage**   | Verbatim retention of original messages in the local transcript with zero transcript mutation on selective compaction or recall-hint assembly.                           | **Second SQLite database**: OpenClaw already persists the full canonical transcript in its native SQLite store; maintaining a parallel database would duplicate storage, complicate backups, and add sync failure modes.                                             |
| **Recency & structure** | Protected recent "fresh tail" window (`keepRecentTokens`, `maxProtectedShare`, `minProtectedMessages`, intact tool pairs).                                               | **Recursive DAG summary tree**: Adds multi-level summarization latency, model cost, and tree-maintenance complexity when selective tool-payload pruning already removes most context bloat.                                                                          |
| **On-demand recall**    | Compact retrieval anchors on pruned tool payloads plus an ephemeral recall hint on native fallback `compactionSummary` messages pointing to exact drill-down parameters. | **Extra `lcm_grep` / `lcm_expand` tool schemas**: Reusing OpenClaw's built-in `sessions_history` (plus Hindsight/QMD for cross-session memory) avoids extra tool-schema token overhead, avoids single `contextEngine` slot conflicts, and keeps maintenance tax low. |

## Development

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run test:plugin-loader
pnpm run test:compaction-loader
pnpm exec prettier --check .
pnpm pack --dry-run
```

The loader check creates a private, temporary OpenClaw home, stages the built package, validates the selected slot, and runs two embedded CLI turns against a loopback fixture. It checks the actual model requests and reads the isolated agent SQLite transcript, including persisted prompt projections. A second session runs in a temporary Gateway on a free loopback port, enables guidance and keeps a short history window. Its first two turns fail over and call a tool. In the third, the fallback attempt loses all older messages, gets an empty answer, retries in the same run and calls a tool. The next turn fails on every model and leaves an unanswered message, and the last turn follows it. The check confirms that each of these requests carries exactly one set of notes, for its own model and before the current message. None of the notes may be stored. It removes the fixture after the check.

## All-or-nothing context

A v1 contributor that needs intact output should return nothing unless the request advertises `supportsAtomicContext`. Return `{ ephemeralContext, atomic: true }` to reserve the entire trimmed block or omit it. Ordinary blocks keep their existing truncation rules and take precedence. Atomic blocks then use the remaining UTF-16 budget in their relative priority order, including separator cost. Skipped items report `skipped` and do not exclude smaller later items.
