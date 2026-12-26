# Unified Context Engine contributor guide

Context Engine assembles temporary context for the current user turn and offers
opt-in selective compaction. The [README](README.md) covers installation,
configuration, and the turn lifecycle.

## Source and runtime boundaries

- `src/index.ts` registers the engine and lifecycle hooks. `src/config.ts`
  reads live settings. Keep its defaults and bounds aligned with the
  [manifest](openclaw.plugin.json) and README.
- `src/registry.ts` implements `TurnContextRegistryV1` at
  `globalThis[Symbol.for("openclaw.turnContextContributors.v1")]`. Keep the
  interface and registration behavior compatible with both contributor plugins.
  Each ID keeps a stack of active registrations. Disposal removes only its
  own registration and restores the previous active contributor if it removed
  the top entry. The attempt ledger lets prompt hooks yield after an engine attempt.
- `src/engine.ts`, `src/run-context-capture.ts`, and `src/envelope.ts` handle
  concurrent contributor dispatch, run identity, the turn-only envelope, and
  durable advancement receipts. Keep envelopes out of the canonical transcript
  and persisted `modelPromptProjection`.
- `src/model-guidance.ts` builds the opt-in guidance.
  `UnifiedContextEngine.assemble()` wraps contributor assembly and adds the guidance
  as notes, a separate message, if it passed the budget check in `reserve()`. In
  `assembleContributors()`, a return before `reserve()` therefore adds no notes,
  and a return after it needs no extra handling. A field on the message marks these
  notes. Do not recognize them by their text, which a contributor can also produce.
  Each model request may carry at most one copy. The host splits off the current
  turn by the `idempotencyKey` of its user message, passes only what precedes it,
  and adds the rest back unseen. Use the same key to place notes, and add none if the
  boundary is unclear. Call `TurnLifecycle.turn()` on every assembly, also with
  guidance off, because it records the keys that were there when the turn started.
  `turnStart()` holds the whole decision and is a list of the cases that are proven.
  Everything else returns `undefined`, and the turn goes without notes. Each case needs
  data that the host stored with a message or this plugin's record of the turn. Do not
  add one that rests on a text, on a failed match or on missing data. A run ID says who
  wrote a message, not when: only model replies of another run mark older history, not
  notices or tool results. Do not use `runtimeContext.currentMessageId`. It can name the
  message that the current one replies to, and nothing passed to the engine tells which.
  Hooks and the engine can belong to different registrations, as in
  `openclaw agent --local`, so the run ID can be missing. Derive the guidance from the
  parameters of the current call and never store it in the contributor memo. Do
  not move it to `systemPromptAddition`: the host saves it in the transcript as
  `openclaw.system-prompt`. `params.runtimeContext` also holds config, owner and
  auth data, so read named fields only. The README lists the decision for each
  assembly path. Update it with the code.
- `src/compaction-engine.ts` coordinates transcript reads, candidate selection,
  Decision scoring, projection, and anchor state in the `src/compaction-*.ts`
  modules. The host handles compaction by default. Enabling
  `compaction.enabled` requires a plugin reload only if it was disabled at
  registration, so the reload can create the store and compactor. If it was
  enabled at registration, disabling and re-enabling it live reuses the
  existing compactor. `info.ownsCompaction` reads the current flag whenever a
  compactor exists. If selective compaction cannot converge, the engine
  delegates to the host unless `fallbackToRuntime` is disabled.

## Upstream tracking & provenance

This is an original standalone plugin with no upstream plugin fork. On OpenClaw
upgrades, check the host's ContextEngine SDK, including
`delegateCompactionToRuntime`, transcript fencing and atomic turn advancement,
and `api.runtime.state.openKeyedStoreV2`. The package compatibility pins and
local verification target [OpenClaw `2026.12.21`][openclaw-context]. From `v2026.12.18` to `v2026.12.21`, the host's
`src/context-engine` diff contains only `registry.logical-turn-resources.test.ts`.
The host runtime implementation is identical across those tags.

Keep the existing `modelGuidance` wording aligned with the Ani persona
evaluation baseline. The plugin config schema excludes `runtimeContext`.

The v1 registry implementation and tests in `f164efc` share code with the
locally developed Hindsight Memory [contributor integration][hindsight-v1]
(`11098ae`). That contributor was added after Hindsight Memory imported the
Vectorize integration. This repository retains the Vectorize notice in
[LICENSE](LICENSE) alongside the shared code.

[openclaw-context]: https://github.com/openclaw/openclaw/tree/65b513ad40242d1357f02104f3d2a30d1681f6d6/src/context-engine
[hindsight-v1]: https://github.com/ani6439walc/openclaw-plugin-hindsight-memory/commit/11098ae

## Local verification

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
pnpm run test:plugin-loader
pnpm run test:compaction-loader
pnpm exec prettier --check .
pnpm pack --dry-run
```
