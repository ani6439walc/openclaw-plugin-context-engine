# Unified Context Engine

An OpenClaw 2026.12.12 context engine for plugins that prepare context for a single user turn. It starts contributors together, then appends their results to the model’s working history in priority order. The canonical user message and its persisted `modelPromptProjection` stay free of the temporary context. By default OpenClaw handles compaction. Selective compaction can be enabled separately.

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
4. The engine appends a single `<openclaw_turn_context version="1">` user message to the returned history. The next turn strips any existing v1 envelope, including a timestamp-prefixed one. Downstream retention and conversation parsers must also recognize the envelope because tool loops and end-of-turn hooks can see it.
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
| `debugPerfTiming`      | `false` | Log per-contributor outcomes and durations. Assemblies with a run ID also emit `plugin:context-engine` timing events.          |

The appended user message can cause OpenClaw’s optional decision-based tool prefilter to retain the full baseline toolset. The automated two-turn check uses a local OpenAI-compatible provider fixture. It does not measure cache performance or exercise Google or Anthropic transport behavior.

## Selective compaction

Set `plugins.entries["context-engine"].config.compaction.enabled` to `true` to let the engine compact tool traffic. If selective compaction was disabled when the plugin registered, enabling it requires a plugin reload to create the store and compactor. If it was enabled at registration, you can disable and re-enable it live using the existing compactor. With a compactor present, `info.ownsCompaction` reads the current flag immediately.

Pair selective compaction with `agents.defaults.contextPruning.hardClear.enabled: false` when using `cache-ttl`, or use pruning mode `off`. Hard clear can overwrite the retrieval hints.

Older bulky tool calls and results are scored together against recent user/assistant text and the session activity summary. Scores below `keepThreshold` (0.50) replace those bodies with compact anchors in the model's assembled history. Protected recent messages and retained tool data stay verbatim. When a provider rewrites a tool-call ID, the engine uses a SHA-256 fingerprint of the original payload and stable message metadata to find its anchor. Ambiguous replay matches keep the original content. The bounded host store holds anchor metadata only, up to 56 KiB per session and 1,024 sessions. The built-in `sessions_history` tool retrieves a canonical message using its ID with `includeTools=true, limit=1`. OpenClaw 2026.12.12 caps retrieved tool-result text at **4,000 characters**. Sessions without that tool receive a short omission marker. The engine reuses the current turn’s exact envelope through tool calls and retries.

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

The loader check creates a private, temporary OpenClaw home, stages the built package, validates the selected slot, and runs two embedded CLI turns against a loopback fixture. It checks the actual model requests and reads the isolated agent SQLite transcript, including persisted prompt projections. It removes the fixture after the check.

## All-or-nothing context

A v1 contributor that needs intact output should return nothing unless the request advertises `supportsAtomicContext`. Return `{ ephemeralContext, atomic: true }` to reserve the entire trimmed block or omit it. Ordinary blocks keep their existing truncation rules and take precedence. Atomic blocks then use the remaining UTF-16 budget in their relative priority order, including separator cost. Skipped items report `skipped` and do not exclude smaller later items.
