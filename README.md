# Unified Context Engine

An OpenClaw 2026.12.18 context engine for plugins that prepare context for a single user turn. It starts contributors together, then appends their results to the model’s working history in priority order. The canonical user message and its persisted `modelPromptProjection` stay free of the temporary context. By default OpenClaw handles compaction. Selective compaction, [per-model guidance and runtime context](#per-model-guidance-and-runtime-context) can be enabled separately.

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

The conversation-access grant enables the passive run capture and successful-attempt cleanup hooks. Each contributor needs a version that implements the v1 registry. Either contributor can be used independently. In `auto` mode their existing prompt hooks can handle turns that the engine did not attempt. An installation with no participating contributors passes history through after stripping old envelopes.

Validate the merged config with `openclaw config validate`. Inspect the selected implementation with `openclaw plugins info context-engine --runtime --json`. To roll back, select the `legacy` slot and restore the contributors’ previous mode (the default is `hook`).

## Turn lifecycle

1. `before_model_resolve` captures available run and session identity. A failed model attempt keeps the capture for failover. Settled runs, ended sessions and plugin disposal release it, with a five-minute expiry backstop.
2. `assemble()` reads the current prompt and prior history. It skips empty or internal prompts and suppresses registered contributors on memory flushes. A locked model can omit the capture. The engine then derives the agent from the session key and uses the factory workspace. Live activity events requiring a run ID are unavailable on those turns.
3. Plugins register with `globalThis[Symbol.for("openclaw.turnContextContributors.v1")]`. With the stack-based registry, the newest active registration for each contributor ID is at the top of its stack. Removing a registration below the top keeps the current contributor active. Only removing the top can restore the next still-registered contributor. A deadline bounds each contribution, including contributors that ignore cancellation. A failed contributor leaves the remaining results usable. The shared attempt ledger allows prompt hooks to yield after a skip, error or timeout.
4. The engine appends a single `<openclaw_turn_context version="1">` user message to the returned history. The next turn strips any existing v1 envelope, including a timestamp-prefixed one. Downstream retention and conversation parsers must also recognize the envelope because tool loops and end-of-turn hooks can see it. Model guidance and runtime context use a second message with the same tag, so parsers must remove every match.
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
| `runtimeContext`       | off     | Host-supplied facts about the current run. See the next section.                                                               |
| `debugPerfTiming`      | `false` | Log per-contributor outcomes and durations. Assemblies with a run ID also emit `plugin:context-engine` timing events.          |

The appended user message can cause OpenClaw’s optional decision-based tool prefilter to retain the full baseline toolset. The automated two-turn check uses a local OpenAI-compatible provider fixture. It does not measure cache performance or exercise Google or Anthropic transport behavior.

## Per-model guidance and runtime context

Both features are off by default and take effect on the next assembly after a config change. With both off, the engine returns the same output as before.

```json
{
  "modelGuidance": {
    "enabled": true,
    "agents": ["main"],
    "profiles": { "grok-4.7": "grok", "muse-spark-1.3": "muse" }
  },
  "runtimeContext": { "enabled": true, "agents": ["main"] }
}
```

`agents` limits a feature to those agent IDs. The engine uses the agent ID from the host's session target, then the run capture or the session key. Leave it out to include every agent. An empty list is invalid, and an unknown agent never matches a list. `profiles` maps a model name to one of the built-in prompts, `grok` or `muse`, in [`src/model-guidance.ts`](src/model-guidance.ts). The example shows the default list. Setting `profiles` replaces it. Other models, including GPT, get no guidance.

### Model names

Write the plain model name as the key, without a provider. The engine removes one provider prefix from the model of the current attempt. The rest must match exactly, including case.

| Model                                              | `grok-4.7` key                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `grok-4.7`, `bifrost/grok-4.7`, `xai/grok-4.7`     | Match                                                                                               |
| `grok-4.6`, `grok-4.7-fast`                        | No match                                                                                            |
| `a/b/grok-4.7`, such as `openrouter/x-ai/grok-4.7` | No match. OpenClaw reads the model as `b/grok-4.7`, because only the first slash ends the provider. |

### Placement

The engine puts both blocks in one ephemeral user message after the contributor envelope and before the user's message. They do not use `systemPromptAddition`. OpenClaw 2026.12.18 stores the complete system prompt, including that addition, in the transcript as `openclaw.system-prompt`. A system prompt that changes with the model or the turn also comes before the conversation history, so providers could no longer reuse the cached history. The cost of this placement is that a user-role message carries less authority than a system prompt. A turn that had no envelope before also gains one, so the provider reads that turn's messages again on the next turn.

The history can already hold the current message, for example after a failover. The engine must then put the notes before it, not at the end. It decides this from data that the host stores with each message, never from the wording of a prompt, which the host can change at any time:

1. **The host names the current message.** Its `idempotencyKey` is `<runId>:user`, or its channel message ID equals `runtimeContext.currentMessageId`. Notes go before it. The first time that the engine sees a turn, the prompt must also contain the text of the message with that channel ID. After a restart, the ID can name the message that the run replies to.
2. **Every stored message is provably older.** This is a new turn, and notes go at the end.
3. **One message appeared after the turn started, and everything before it is provably older.** This is the current message, and notes go before it.
4. **Otherwise it is unclear.** No notes are better than misplaced ones, so there are none.

Runs of a session follow each other, so everything up to the last message of another run is older. Each stored reply carries the ID of its run, and the engine remembers the run that it saw before. After that point, a user message is older only if it was there when the turn started, or if it has another channel message ID. Results and notices that the host adds by itself can appear at any time, also in the middle of a turn, so they prove nothing. Missing data and unknown messages are never evidence of a new turn.

| Surface                                          | New turn                                      | Goes without notes                                                                                   |
| ------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Discord, LINE and other channels                 | Notes, also after a failed or stopped turn    | After a message without a channel ID that no run answered, such as a merged or cron message          |
| Control UI, RPC, `openclaw agent` in the Gateway | Notes, also after a failed or stopped turn    | After a message that no run answered, if it came from another surface or before the plugin loaded    |
| Cron, merged channel messages                    | Notes if a run answered the message before it | After a message that no run answered. Also on a retry after compaction left only a summary before it |
| `openclaw agent --local`, a locked model         | Notes on the first turn of the session only   | On its retries and on later turns, because the engine gets no run ID                                 |

OpenClaw assembles again for each failover attempt and passes that attempt's model. The engine derives both blocks on every call and never caches them with contributor output, so a fallback model cannot receive the previous model's guidance.

| Assembly path                                                         | Guidance   | Runtime context             | Reason                                                                                                                                                                        |
| --------------------------------------------------------------------- | ---------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal turn, no contributors, contributor failure or aborted fan-out  | Yes        | Yes                         | Neither block depends on contributors.                                                                                                                                        |
| Memo hit in a tool loop or retry                                      | Yes        | Yes                         | Derived from the model of this call. The text and timestamp stay identical within a turn.                                                                                     |
| Low headroom                                                          | If it fits | If both fit                 | Contributors get the room that is left after the notes that fit. Runtime context is dropped before guidance. If neither fits, contributors keep the whole budget.             |
| Internal turn                                                         | Yes        | No                          | The reply can still reach a person, but there is no inbound message to describe.                                                                                              |
| Empty prompt, such as an image-only message                           | Yes        | Yes                         | The model still answers the speaker.                                                                                                                                          |
| Failover or retry after the host stored the current message           | Yes        | Yes                         | They go before that message, not at the end. The host's tool loop replays everything from it on, so notes after it would appear twice. This holds if older messages are gone. |
| First sight of a run whose current message is already in the history  | Yes        | Yes                         | They go before that message, which the host names by run ID or channel message ID.                                                                                            |
| A stored message could be the current one, but nothing names it       | No         | No                          | Nothing tells whether the host runs that message again. Notes at the end would then follow the current message.                                                               |
| New turn after a failed or aborted one                                | Yes        | Yes                         | They go at the end. The unanswered message belongs to the earlier turn, which its channel message ID or its run shows.                                                        |
| History that starts with a summary and has no reply of an earlier run | No         | No                          | Compaction may have hidden the current message. Notes return as soon as the host names that message.                                                                          |
| Replay without a prompt                                               | Yes        | As at the start of the turn | Notes stay where they are. An internal turn stays internal. Notes that no longer apply are removed, for example after a config change.                                        |
| Memory flush                                                          | No         | No                          | The model writes files for the host and nobody reads a reply.                                                                                                                 |
| Assembly that fails before the budget check in `reserve()`            | No         | No                          | It is not known whether the notes fit.                                                                                                                                        |
| `enabled: false`, or an engine disposed before or during assembly     | No         | No                          | Notes from an earlier call are removed first. Otherwise the features leave the history as it is.                                                                              |

### Runtime context fields

The block is one line of JSON marked as reference data. Each value must look like an identifier. Anything else is omitted.

| Field        | Source for the current attempt                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`      | `params.model`                                                                                                                                                             |
| `provider`   | `params.runtimeSettings.model.provider`                                                                                                                                    |
| `channel`    | `params.runtimeContext.messageChannel`, or `messageProvider`                                                                                                               |
| `senderId`   | `params.runtimeContext.senderId`, only for numeric IDs such as Discord's and for LINE user IDs. Names, handles, phone numbers with `+` and email addresses are never sent. |
| Reply target | Omitted. The SDK gives a context engine no reply field for the current turn.                                                                                               |

The host already shows the model most of these facts in its own prompt sections, so enable this block only if repeating them next to the message helps.

### Limits

- Generic CLI backends use only `systemPromptAddition` from a context engine and ignore assembled messages. They receive neither block, and no contributor envelope.
- OpenClaw can hide the model identity from a session with `blindPrompt`, but does not tell the context engine. `runtimeContext` would reveal it, so leave the feature off for agents that run blind sessions. The guidance text names no model.
- Notes need the run IDs that OpenClaw stores with replies. If the last reply of a session has none, for example because it was imported, the next turn goes without notes. The turn after it has them again.
- If the plugin is loaded in the middle of a run, that turn has notes only if the host names its message. If a run continues after a restart, it goes without notes when nothing shows that the message it replies to is older.
- A locked model does not trigger `before_model_resolve`, so the engine gets no run ID. See the table of surfaces above.

## Selective compaction

Set `plugins.entries["context-engine"].config.compaction.enabled` to `true` to let the engine compact tool traffic. If selective compaction was disabled when the plugin registered, enabling it requires a plugin reload to create the store and compactor. If it was enabled at registration, you can disable and re-enable it live using the existing compactor. With a compactor present, `info.ownsCompaction` reads the current flag immediately.

Pair selective compaction with `agents.defaults.contextPruning.hardClear.enabled: false` when using `cache-ttl`, or use pruning mode `off`. Hard clear can overwrite the retrieval hints.

Older bulky tool calls and results are scored together against recent user/assistant text and the session activity summary. Scores below `keepThreshold` (0.50) replace those bodies with compact anchors in the model's assembled history. Protected recent messages and retained tool data stay verbatim. When a provider rewrites a tool-call ID, the engine uses a SHA-256 fingerprint of the original payload and stable message metadata to find its anchor. Ambiguous replay matches keep the original content. The bounded host store holds anchor metadata only, up to 56 KiB per session and 1,024 sessions. The built-in `sessions_history` tool retrieves a canonical message using its ID with `includeTools=true, limit=1`. OpenClaw 2026.12.18 caps retrieved tool-result text at **4,000 characters**. Sessions without that tool receive a short omission marker. The engine reuses the current turn’s exact envelope through tool calls and retries.

Defaults protect the most recent 30,000 tokens, subject to a 50% share, a six-message minimum, and intact tool pairs. Candidates start at 600 characters. Up to four 64-question batches use the configured Decision model with an 8-second deadline per batch. Automatic compaction must reclaim 4,000 tokens and 10% of the projected window while fitting 75% of the token budget. If selective compaction cannot converge, OpenClaw handles the request. Set `fallbackToRuntime: false` to return an unsuccessful result instead. The [plugin manifest](openclaw.plugin.json) lists the remaining options, defaults and bounds. Disable `compaction.enabled` to resume normal host compaction.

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

The loader check creates a private, temporary OpenClaw home, stages the built package, validates the selected slot, and runs two embedded CLI turns against a loopback fixture. It checks the actual model requests and reads the isolated agent SQLite transcript, including persisted prompt projections. A second session runs in a temporary Gateway on a free loopback port, enables both features and keeps a short history window. Its first two turns fail over and call a tool. In the third, the fallback attempt loses all older messages, gets an empty answer, retries in the same run and calls a tool. The next turn fails on every model and leaves an unanswered message, and the last turn follows it. The check confirms that each of these requests carries exactly one set of notes, for its own model and before the current message. None of the notes may be stored. It removes the fixture after the check.

## All-or-nothing context

A v1 contributor that needs intact output should return nothing unless the request advertises `supportsAtomicContext`. Return `{ ephemeralContext, atomic: true }` to reserve the entire trimmed block or omit it. Ordinary blocks keep their existing truncation rules and take precedence. Atomic blocks then use the remaining UTF-16 budget in their relative priority order, including separator cost. Skipped items report `skipped` and do not exclude smaller later items.
