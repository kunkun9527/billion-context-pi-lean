# Configuration

[English](./CONFIGURATION.md) | [中文](./CONFIGURATION.zh-CN.md)

**billion-context-pi-lean** works out of the box with no configuration — it reads your model's context window automatically and applies sensible defaults. This document is the complete reference for the optional JSON configuration file (`acp.json`) and the environment variables that let you tune behavior.

Configuration is layered: environment variables take the highest precedence, followed by the project config file, then the global config file, and finally the built-in defaults.

---

## Config file locations

Settings are read from JSON files named `acp.json`. The global file applies to every project; a project file overrides the global one on a **per-field** basis (individual keys you do not set in the project file still fall back to the global value).

| Scope | Path | Applies to |
|-------|------|------------|
| **Global** | `~/.pi/acp.json` | All projects on this machine |
| **Project** | `<project>/.pi/acp.json` | The current project only (overrides global per-field) |

> **Precedence:** Environment variable &gt; Project file &gt; Global file &gt; Built-in default.

On a Pi fork, `.pi` is the fork's own config directory. Until that file exists, the `.pi` path above is still read.

Files are loaded at session start. Missing files, malformed JSON, and unknown keys are silently ignored — the extension never fails to start because of a config issue. Only the documented keys are read; everything else is discarded.

---

## Quick start

Create `~/.pi/acp.json` (or `<project>/.pi/acp.json`) and drop in whichever keys you want to change. Every field below is optional — omit a key to keep its default.

```json
{
  "debug": false,
  "modelContextLimit": 200000,
  "outputHeadroomMaxPct": 0.25,

  "throttleRetry": {
    "enabled": true,
    "maxRetries": 10
  },

  "compress": {
    "maxContextLimit": "75%",
    "emergencyThresholdPercent": "95%",
    "nudgeGrowthTokens": 50000,
    "reasoning": { "drop": true, "threshold": 2048 }
  }
}
```

A minimal config enabling only debug logging:

```json
{
  "debug": true
}
```

### Tune the compression prompts

Three levels, from least to most invasive — stop at the first one that fits:

**1. Pick a prompt pack — one line, no risk gate.** A [prompt pack](#prompt-packs) bundles a complete tuned surface (system-prompt sections, nudge texts, tool descriptions, compression rules):

```json
{ "compress": { "promptPack": "lean" } }
```

Built-ins: `default` (full surface) and `lean` (≈76% smaller — best for small models that copy tool schemas verbatim into their answers). The same key also selects a pack per-provider or per-model through the standard `compress` cascade.

**2. Tune individual items — tri-state, no risk gate.** `promptSections`, `nudgeSections`, and `toolPrompts` override single pieces of the surface: a **string replaces**, `null` **deletes**, omitting a key keeps the default. Inline values win over pack values:

```json
{
  "compress": { "promptPack": "lean" },
  "promptSections": { "whenToCompress": "(your replacement text)" },
  "nudgeSections": { "efficiencyNote": null },
  "toolPrompts": { "compress": { "description": "Compress a range of the conversation into a summary." } }
}
```

Per-key reference: [Prompts Customization](#prompts-customization).

**3. Replace the kernel's compression rules verbatim — risk-gated.** The four `prompts.*` fields are the load-bearing rules that control *how* summaries are written; replacing them can silently degrade summary quality, so they require an explicit acknowledgement. Set only the fields you want to change; the rest inherit the kernel defaults:

```json
{
  "prompts": {
    "compressPhilosophy": "My compression philosophy...",
    "howToCompressRules": "My tier-1 rules...",
    "tier2DistillRules": "My tier-2 distillation rules...",
    "tier3CondenseRules": "My tier-3 condensation rules..."
  },
  "acknowledgePromptsRisk": true
}
```

---

## Parameter Reference

### Status legend

| Status | Meaning |
|--------|---------|
| 🟢 **ACTIVE** | Fully supported, documented, and recommended for use. |

All keys below are currently **ACTIVE**.

### Summary

**Top-level keys**

| Key | Type | Default | Status | Description |
|-----|------|---------|--------|-------------|
| `enabled` | boolean | `true` | 🟢 ACTIVE | Master switch. `false` turns the whole adapter off (no tools, no system prompt, no context transform) — for models too small to handle ACP. Requires a Pi restart. |
| `debug` | boolean | `false` | 🟢 ACTIVE | Enable verbose debug-level events in the log. |
| `modelContextLimit` | number | *(auto)* | 🟢 ACTIVE | Override the context limit (in tokens). |
| `outputHeadroomMaxPct` | number \| string | `0.25` | 🟢 ACTIVE | Cap on the output-headroom reservation, as a fraction of the context window. |
| `protectedTools` | string\[\] | `none` | 🟢 ACTIVE | Tool-name patterns (glob suffix allowed) whose **every** call+result pair is hard-excluded from compression (refs render `BLOCKED`). For low-frequency, high-value tools with independent outputs — see the ⚠ note below. |
| `protectedLatestTools` | string\[\] | `none` | 🟢 ACTIVE | Tool-name patterns (glob suffix allowed) whose **latest** call+result pair is hard-excluded from compression; older pairs remain compressible. For cumulative-snapshot tools. |
| `neverPreserveRecentTools` | string\[\] | kernel built-in (`["decompress", "search_context", "read", "bash"]`, acp-kernel >= 0.0.92) | 🟢 ACTIVE | Tool-name patterns **removed from** the soft-protected recent zone so their results fold immediately. Default keeps `read`/`bash` compressible; remove only `read` (keep `decompress`/`search_context`) to stop the batch-read fold→re-read loop. **Empty array `[]` is valid** (max-protection escape hatch). |
| `preserveRecentMessages` | integer ≥ 0 | `5` | 🟢 ACTIVE | Recent zone size in messages: the last N messages are kept out of compress ranges, and emergency truncation leaves the last N raw messages whole; N > 0 also keeps the latest user message. Also in the `/acp-config` panel (Recent messages). |
| `preserveRecentTokens` | integer ≥ 0 | `5000` | 🟢 ACTIVE | Recent zone size in tokens: compress ranges also skip the newest messages until about this many tokens are covered; `0` turns this rule off. Emergency truncation ignores it. Also in the `/acp-config` panel (Recent tokens). |
| `preserveRecentTools` | string\[\] | unset (no subtraction; requires `acp-kernel` >= 0.0.93) | 🟢 ACTIVE | The **positive counterpart**: tool-name patterns **kept protected** in the recent zone — removed from the effective exclusion list computed by the kernel. The one-entry remedy for the batch-read fold→re-read loop: `["read"]`, no built-in list restating. **Empty array `[]` is invalid** (pure no-op — typo for `neverPreserveRecentTools: []`). |
| `throttleRetry` | boolean \| object | `true` | 🟢 ACTIVE | Auto-retry provider token rate-limit errors with progressive backoff. |
| `repetitionGuard` | boolean \| object | `true` | 🟢 ACTIVE | Break infinite loops of byte-identical tool calls (warn at 3 consecutive, block + abort at 5). |
| `degenerationGuard` | boolean \| object | `true` | 🟢 ACTIVE | Collapse degenerate single-codepoint runs (e.g. 4655×「【」) in assistant text/thinking of the outgoing view and inject a one-shot recovery notice — breaks the abort loop where pi replays degenerated thinking back to the provider on every request. |
| `rules` | boolean | `false` | 🟢 ACTIVE | Register the opt-in `acp_rule` record tool: short, principle-level reminders hard-protected from compression. Off by default. |
| `compressionModelId` | string | _(unset)_ | 🟠 LOCAL FORK | Dedicated summary model. `"session"` = the active model in a separate call that reuses the captured prompt prefix (system prompt + active tools + sent messages); `"provider/id"` or a unique bare id = any model in Pi's live model registry (including extension-registered providers), fed the extracted range transcript. The main model still writes a short fallback summary per range: it guides the summary model, and is folded only when the model cannot be resolved or the host lacks nested completion. A range whose side call fails is not folded (retry later). Needs Pi >= 1.x (`ctx.modelRegistry.complete`). Manage with `/acp compact [session\|provider/id\|reset]` (writes the global `acp.json`; a project `acp.json` value still wins). |

**Provider throttle retry keys**

| Key | Type | Default | Status | Description |
|-----|------|---------|--------|-------------|
| `throttleRetry.enabled` | boolean | `true` | 🟢 ACTIVE | Enable auto-retry of provider token rate-limit errors. |
| `throttleRetry.maxRetries` | number | `10` | 🟢 ACTIVE | Total budget of ACP-driven retries per error episode. |
| `throttleRetry.baseDelayMs` | number | `60000` | 🟢 ACTIVE | Delay before the first paced kick. |
| `throttleRetry.maxDelayMs` | number | `300000` | 🟢 ACTIVE | Cap for paced kick delays. |
| `throttleRetry.backoffMode` | string | `"exponential"` | 🟢 ACTIVE | Delay progression: `"exponential"` (×2 per kick) or `"fixed"`. |

**Repetition guard keys**

| Key | Type | Default | Status | Description |
|-----|------|---------|--------|-------------|
| `repetitionGuard.enabled` | boolean | `true` | 🟢 ACTIVE | Enable the repetition breaker. `false` disables it entirely. |
| `repetitionGuard.warn` | number | `3` | 🟢 ACTIVE | Consecutive byte-identical calls before a strong warning is appended to the tool result. |
| `repetitionGuard.abort` | number | `5` | 🟢 ACTIVE | Consecutive byte-identical calls before the call is blocked (not executed) and the turn is aborted. Must exceed `warn`. |
| `degenerationGuard.enabled` | boolean | `true` | 🟢 ACTIVE | Enable the degenerate-repeat guard. `false` disables it entirely. |
| `degenerationGuard.minRun` | number | `200` | 🟢 ACTIVE | Minimum length of a single-codepoint run before it is treated as degeneration and collapsed. Values below 8 are raised to 8. |

**Compression keys**

| Key | Type | Default | Status | Description |
|-----|------|---------|--------|-------------|
| `compress.maxContextLimit` | number \| string | `"75%"` | 🟢 ACTIVE | Context threshold that triggers forced compression nudges. |
| `compress.emergencyThresholdPercent` | number \| string | `"95%"` | 🟢 ACTIVE | Context threshold that triggers emergency truncation. |
| `compress.nudgeGrowthTokens` | number | `50000` | 🟢 ACTIVE | Token growth step for soft compression nudges. |
| `compress.reasoning` | object | `{ "drop": true, "threshold": 2048 }` | 🟢 ACTIVE | Drop oversized thinking from historical `compress` calls (request-time; persisted history untouched). |
| `compress.stripImages` | boolean | `false` | 🟢 ACTIVE | **Opt-in** wire-level strip of historical image payloads. When `true`, every message older than the most recent `stripImagesKeepRecent` has its image parts dropped from the outbound provider body; image-only messages collapse to a `"[image]"` text placeholder. Supported wire dialects: anthropic-messages, openai-completions, openai-responses (incl. azure/codex variants). |
| `compress.stripImagesKeepRecent` | number | `5` | 🟢 ACTIVE | How many of the most recent messages keep their image payloads when `stripImages` is on. |
| `compress.claudeFoldAnchor` | boolean \| `"tool-output"` | `true` | 🟢 ACTIVE | **On by default, Claude only.** Unless set to `false`, when the live model is a Claude model (id contains `claude`) on a `*responses` API, the last text part before the earliest compressible range gets `cache_control: {type: "ephemeral"}`, so the prefix that survives the next fold stays a prompt-cache hit. A second mark goes before the first compressible message past everything already folded, so an older range left behind (cut at the recent zone, or skipped) no longer caps the cache for folds of newer history; with CLIProxyAPI's system and latest-message marks that is 4 breakpoints, Claude's limit. The first request after a fold keeps both marks where the previous request had them. Tool outputs (`function_call_output`) are skipped, so in agent loops the anchor often lands on an early message the proxy already caches. `"tool-output"` marks the tool output right before the range itself (item-level `cache_control`). It needs CLIProxyAPI >= 8.1.1, which forwards the marker onto the Claude `tool_result`; older versions drop it, and other endpoints may not accept it, so set it only when your endpoint supports it. Ignored for every other model or API. Settable per provider/model like the other `compress` fields; the `/acp-config` panel (Claude fold anchor) sets the global value. |
| `compress.idleCompact` | boolean \| object | _(unset)_ | 🟢 ACTIVE | Idle compact override (`enabled`, `idleMinutes`), mainly per provider/model so each model gets its own minutes or is switched off. Resolved for the model of the last run, field-wise: top-level `idleCompact` → `compress.idleCompact` → provider → model. `true`/`false` set `enabled` only. The `/acp-config` panel's Model idle compact / Model idle minutes write the current model's entry. |

**Prompts keys**

| Key | Type | Default | Status | Description |
|-----|------|---------|--------|-------------|
| `prompts` | object | *(kernel defaults)* | 🟢 ACTIVE | Override acp-kernel's 4 load-bearing compression prompt rules. Each set field replaces the default verbatim. |
| `acknowledgePromptsRisk` | boolean | `false` | 🟢 ACTIVE | Must be `true` for `prompts` overrides to take effect; otherwise overrides are dropped and defaults are used. |
| `promptPack` | string | `default` | 🟢 ACTIVE | Select a named [prompt pack](#prompt-packs) (e.g. the built-in `lean`) — one line instead of a block of inline `promptSections`/`toolPrompts` JSON; applied as the base layer under your inline overrides. |

**Environment variables**

| Variable | Effect |
|----------|--------|
| `ACP_MODEL_CONTEXT_LIMIT` | Override the context limit (takes highest precedence). |
| `ACP_DEBUG` | Set to `1` / `true` to enable debug logging. |
| `ACP_LOG_FILE` | Override the log file path (default `~/.pi/acp.log`). |

> **Only the documented keys are read from `acp.json`.** The three compression thresholds form a three-tier escalation: growth-driven soft nudges → forced nudges at `compress.maxContextLimit` → emergency truncation at `compress.emergencyThresholdPercent`.

---

## General

### `enabled`

- **Type:** `boolean`
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Master switch for the entire adapter. Set to `false` to turn ACP off completely: no `compress`/`decompress`/`search_context`/`acp_status` tools, no ACP system prompt, no context transformation, and no suppression of Pi's built-in auto-compaction — Pi's native context management runs instead. Intended for small local models (e.g. quantized 27B) that cannot reliably drive ACP's compression loop. Checked once at extension load, so it requires restarting Pi after editing `acp.json`. Project-local `acp.json` overrides the global one.

### `debug`

- **Type:** `boolean`
- **Default:** `false`
- **Status:** 🟢 ACTIVE
- **Description:** Enable verbose **debug-level** events in the log file (default `~/.pi/acp.log`). The always-on log (session/turn/compress lifecycle events, all errors and warnings) is written regardless of this setting; `debug` only adds extra diagnostics such as full field dumps and per-turn internals. Also enabled by the environment variable `ACP_DEBUG=1` (or `ACP_DEBUG=true`).

### `modelContextLimit`

- **Type:** `number`
- **Default:** *(auto)* — the model's `contextWindow` read live each turn
- **Status:** 🟢 ACTIVE
- **Description:** Override the context limit, in tokens. By default the limit is read from the active model's `ctx.model.contextWindow` on every turn, so it stays correct when you switch models. Set an explicit value for deterministic test runs or headless/non-interactive sessions where the model metadata may be unavailable. The `ACP_MODEL_CONTEXT_LIMIT` environment variable takes precedence over this value. Note this value is also the **denominator of all percentage compression thresholds** (`maxContextLimit`, `emergencyThresholdPercent`) — lowering it moves every trigger point down proportionally. To keep day-to-day context small without shrinking this denominator, see [Soft target with elastic headroom](#soft-target-with-elastic-headroom).

### `outputHeadroomMaxPct`

- **Type:** `number | string` (ratio or percent string)
- **Default:** `0.25`
- **Status:** 🟢 ACTIVE
- **Description:** Caps the output-headroom reservation as a fraction of the context window: reserved = min(model.maxTokens, pct × window). The reservation keeps the kernel's nudge/truncate bands below (window − reserved) so a long reply cannot push input + output past the window on APIs that count output against the window (all except Anthropic Messages, which enforces its input limit independently and is exempt). Without a cap, models whose registered max output is a large share of the window (e.g. 131072 on a 262144 window) lose most of their input budget — the 75% force-compress band then fires at roughly a third of the full window. The 0.25 default bounds that loss while still guaranteeing any single-turn reply up to 25% of the window fits at the 95% emergency threshold; longer replies overflow once and are recovered by the overflow self-heal on the next turn. Accepts a ratio (`0.25`) or percent string (`"25%"`). Set `0` to disable the reservation entirely; `1` (or greater) restores the legacy full-capability reservation.

### `protectedTools`

- **Type:** `string[]`
- **Default:** `none` (empty)
- **Status:** 🟢 ACTIVE
- **Description:** Tool-name patterns (glob suffix allowed, e.g. `"skill"`, `"read_*"`) whose **every** call+result pair is hard-excluded from compression: matching refs render as `BLOCKED` in every view, in both compression modes and across all wires. Intended for low-frequency, high-value tools whose outputs are **independent content** rather than cumulative snapshots (e.g. Pi `skill` loads, one-shot references). Malformed values (non-array, empty array, non-string or blank entries) are rejected with a loud warning and ignored — they never fail the session.
- **⚠ When to use which knob:** protecting ALL instances of a chatty tool grows context unboundedly — never put high-frequency tools here. Independent-content tools → `protectedTools`; cumulative-snapshot tools (each call supersedes the last) → `protectedLatestTools`; chatty tools → neither (rely on the soft recent-zone instead). Rule of thumb: if you would be annoyed to keep every single output forever, do not protect it fully.

### `protectedLatestTools`

- **Type:** `string[]`
- **Default:** `none` (empty)
- **Status:** 🟢 ACTIVE
- **Description:** Tool-name patterns (glob suffix allowed) whose **latest** call+result pair is hard-excluded from compression (matching refs render as `BLOCKED`); older pairs remain compressible. Intended for cumulative-snapshot tools where each call supersedes the last. Same validation rules as `protectedTools`. See the ⚠ note under `protectedTools` for when to use which knob.

### `neverPreserveRecentTools`

- **Type:** `string[]` (tool-name patterns, glob suffix allowed)
- **Default:** unset → kernel built-in `["decompress", "search_context", "read", "bash"]` (requires `acp-kernel` >= 0.0.92)
- **Status:** 🟢 ACTIVE
- **Description:** Tool-name patterns **excluded from the soft-protected recent zone** (`preserveRecentMessages` window): matching tool results inside the recent window become compressible immediately instead of aging out first. The kernel built-in keeps `read`/`bash` compressible because they are the largest reclaimable mass — but that same default folds freshly-read files right away in batch-read workflows and can descend into the fold→re-read death loop. **Recommended remedy — remove only `read`:**

  ```json
  { "neverPreserveRecentTools": ["decompress", "search_context", "bash"] }
  ```

  Fresh read results then stay in the recent zone and age out by position later (unlike `protectedLatestTools`, which would pin the newest read forever, or `protectedTools`, which would never fold any read). **Keep `decompress`/`search_context` in the list**: re-including them pins just-restored blocks in the recent zone where they become unreclaimable — a different disease. **⚠ Empty array `[]` is VALID** here (unlike the two protection keys): it excludes nothing and gives every tool recent-zone protection — the max-protection escape hatch. An explicit array replaces the default verbatim. Prefer the simpler positive form below unless you need verbatim-replace semantics.

### `preserveRecentTools`

- **Type:** `string[]` (tool-name patterns, glob suffix allowed)
- **Default:** unset → no subtraction (the `neverPreserveRecentTools` ?? kernel built-in list governs verbatim; requires `acp-kernel` >= 0.0.93)
- **Status:** 🟢 ACTIVE
- **Description:** The **positive counterpart** of `neverPreserveRecentTools`: tool-name patterns **removed from the effective recent-zone exclusion list**. Effective exclusion = `(neverPreserveRecentTools ?? built-in) minus preserveRecentTools`, computed in the kernel — so the batch-read fold→re-read remedy is one entry:

  ```json
  { "preserveRecentTools": ["read"] }
  ```

  without restating (or freezing a stale hand-copy of) the built-in list, and it keeps following built-in evolution. Composable with an explicit `neverPreserveRecentTools` (subtraction applies to the explicit list too); glob-suffix patterns subtract matching entries (`"bash*"` removes `bash`). **⚠ Empty array `[]` is INVALID** here — it is a pure no-op, so a bare `[]` is almost certainly a typo for `neverPreserveRecentTools: []` (the max-protection escape hatch); malformed values warn and fall back to the adapter value. The `/acp-config` panel switch Protect recent reads adds or removes only `"read"` here (and, when turned off with an explicit `neverPreserveRecentTools` that lacks `read`, adds `read` there).

---

### `preserveRecentMessages`

- **Type:** non-negative integer
- **Default:** `5`
- **Status:** 🟢 ACTIVE
- **Description:** How many of the newest messages form the recent zone. Messages there stay visible: a compress range that reaches into them is cut back. Emergency truncation separately leaves the last N raw messages whole: it counts every message, including excluded tools, and ignores `preserveRecentTokens`. Each tool call and each tool result counts as one message (an assistant turn with three parallel calls is three); results of tools in the effective `neverPreserveRecentTools` list (built-in: `read`, `bash`, `decompress`, `search_context`) are neither counted nor protected. Above `0` the latest user message is protected too. Protection is the union of this rule, `preserveRecentTokens` and that user message. Global only; the `/acp-config` panel (Recent messages) writes it to the global acp.json. Values that are not non-negative integers warn and are ignored.

### `preserveRecentTokens`

- **Type:** non-negative integer (tokens)
- **Default:** `5000`
- **Status:** 🟢 ACTIVE
- **Description:** Counting back from the newest message, messages are also protected until about this many tokens are covered (the message that crosses the mark is included). Same exclusions as `preserveRecentMessages`. `0` turns this rule off, leaving only `preserveRecentMessages`. Larger values keep more fresh tool output verbatim but leave less for compress to reclaim. Global only; the `/acp-config` panel (Recent tokens) writes it to the global acp.json.

---

## Rules

The `rules` key controls the `acp_rule` record tool — an opt-in way to persist short, principle-level reminders in the session so they survive context compression.

### `rules`

- **Type:** `boolean`
- **Default:** `false`
- **Status:** 🟢 ACTIVE
- **Description:** When `true`, registers the `acp_rule` tool on session start. Call it with a short reminder to record it (echoes `Recorded ruleN: …`); call it with no argument to list all recorded rules. Rules live in the session's ACP state sidecar (persisted across restarts) and are **hard-protected from compression** — their tool call and result stay visible even when everything around them is compressed away. There is no system-prompt involvement: usage guidance lives entirely in the tool description, and nothing is re-injected per turn. Validation errors (empty / over-length / duplicate / limit reached) are returned verbatim to the model. Defaults: up to 50 rules × 300 chars each.

---

## Provider Throttle Retry

The `throttleRetry` key controls auto-retry of **provider-side token rate-limit errors** — e.g. AWS Bedrock's per-minute token-throughput quota, whose standard error text is `"Too many tokens, please wait before trying again."` When the relay streams that error as content with a non-standard `finish_reason`, it surfaces to Pi as `Provider finish_reason: error_finish` and fails the turn immediately: Pi's built-in retry does not recognize the signature, and it must not be treated as context overflow.

How it works:

1. When a turn ends in a recognized throttle error, ACP rewrites the error so Pi's **native retry** re-runs the same turn (no duplicate user message, the error is kept out of the LLM context, native TUI retry indicator). Pi's native budget is small and fast (3 attempts, 2s base).
2. When a run still ends in a throttle error and ACP's budget allows, ACP waits a **progressive delay** (default: 60s, 120s, 240s, … capped at 5 minutes), then sends one auto-marked user message (starts with `[ACP:provider-throttle]`) that resumes the interrupted step.
3. The model is instructed to resume where it left off (system-prompt note). Sending new input during a wait **cancels** the pending retry. When the budget is exhausted, the error is surfaced to you unchanged.

> **Not retried** (deliberately left to Pi's own behavior or to fail-fast): real context-overflow errors (`prompt is too long`, …), quota/billing exhaustion (`quota exceeded`, `billing`, …), and generic 429s.

> **Strict pacing (optional):** By default ACP lets Pi's native fast retries run first and then paces on its own. If you want *only* ACP's paced kicks (e.g. a very tight tokens/minute quota), additionally set Pi's own retry off via `"retry": { "enabled": false }` in `~/.pi/settings.json`.

### `throttleRetry`

- **Type:** `boolean | object`
- **Default:** `true` (object form with all defaults)
- **Status:** 🟢 ACTIVE
- **Description:** Enable/disable auto-retry of provider token rate-limit errors and tune its budget. `throttleRetry: false` disables the feature entirely. Object form (any subset):

```json
{
  "throttleRetry": {
    "enabled": true,
    "maxRetries": 10,
    "baseDelayMs": 60000,
    "maxDelayMs": 300000,
    "backoffMode": "exponential"
  }
}
```

### `throttleRetry.enabled`

- **Type:** `boolean`
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Turn the feature on/off. `false` (or top-level `throttleRetry: false`) restores the original fail-fast behavior.

### `throttleRetry.maxRetries`

- **Type:** `number` (integer ≥ 1)
- **Default:** `10`
- **Status:** 🟢 ACTIVE
- **Description:** Total budget of ACP-driven retries for one error episode (a run ending in the same throttle error, plus the paced kicks it triggers). Any successful non-error response — or a new user message — starts a fresh episode. Exhausted → the error is surfaced to you as-is.

### `throttleRetry.baseDelayMs`

- **Type:** `number` (milliseconds)
- **Default:** `60000`
- **Status:** 🟢 ACTIVE
- **Description:** Delay before the first paced kick — sized for Bedrock's per-minute rolling quota window. `maxDelayMs` is forced to at least this value.

### `throttleRetry.maxDelayMs`

- **Type:** `number` (milliseconds)
- **Default:** `300000`
- **Status:** 🟢 ACTIVE
- **Description:** Cap for paced kick delays in `"exponential"` mode (60s → 120s → 240s → 300s → 300s … with defaults). Ignored in `"fixed"` mode, which always uses `baseDelayMs`.

### `throttleRetry.backoffMode`

- **Type:** string enum `"exponential" | "fixed"`
- **Default:** `"exponential"`
- **Status:** 🟢 ACTIVE
- **Description:** Delay progression between paced kicks: `"exponential"` doubles the delay per kick (capped at `maxDelayMs`); `"fixed"` repeats `baseDelayMs` every kick.

---

## Tool Call Repetition Guard

The `repetitionGuard` key breaks **infinite loops of byte-identical tool calls**. Small greedy-decoding models can get stuck re-emitting the exact same `(tool call → tool result)` pair turn after turn — e.g. calling `acp_status {"scope":"uncompressed","view":"ranges"}` dozens of times with identical arguments while context grows each round. Token-level penalties cannot break this, because it is a *sequence-level* attractor (the repetition crosses turn boundaries), not a within-sequence token repetition.

The guard fingerprints each tool call as `sha1(toolName + canonical-JSON(args))`, where the JSON serialization sorts object keys so that only the *arguments* matter — key order and result content are ignored. It tracks the length of the current run of consecutive identical calls per session:

- At **`warn`** consecutive identical calls, a strong warning is appended to the matching tool result telling the model to stop repeating the call.
- At **`abort`** consecutive identical calls, the call is **blocked** (not executed), the turn is aborted, and a terminal notification is shown.

Any change to the arguments (or a switch to a different tool) resets the counter, as does a real user message (extension-sent messages do not reset it).

### `repetitionGuard`

- **Type:** boolean \| object
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Enable/disable the repetition breaker and tune its thresholds. `repetitionGuard: false` disables it entirely. Object form (any subset):

  ```json
  {
    "repetitionGuard": {
      "enabled": true,
      "warn": 3,
      "abort": 5
    }
  }
  ```

### `repetitionGuard.enabled`

- **Type:** boolean
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Turn the feature on/off. `false` (or top-level `repetitionGuard: false`) disables all repetition detection.

### `repetitionGuard.warn`

- **Type:** number
- **Default:** `3`
- **Status:** 🟢 ACTIVE
- **Description:** Number of consecutive byte-identical calls before a warning is appended to the tool result. Must be at least 1.

### `repetitionGuard.abort`

- **Type:** number
- **Default:** `5`
- **Status:** 🟢 ACTIVE
- **Description:** Number of consecutive byte-identical calls before the call is blocked and the turn is aborted. Must be greater than `warn`; if misconfigured lower, it is clamped up to `warn + 1`.

---

## Degeneration Guard

The `degenerationGuard` key handles **character-level degeneration**: a model occasionally gets stuck repeating one single codepoint — observed in the wild as a thinking block ending in 4655 consecutive 「【」, escalating over turns until the turn aborts and the session dies. Unlike `repetitionGuard` (byte-identical *tool-call* loops), this is a *token-level* attractor inside generated text/thinking itself.

Why the adapter must act: pi **replays prior assistant thinking back to the provider on every subsequent request** (openai-completions sends it as `reasoning_content`, or as plain text when the model requires thinking-as-text), and an aborted turn's partial message persists in the session log. A degenerated tail therefore rides along on every later prompt, where the model sees its own previous output ending in thousands of repeated characters — a continuation bias that re-triggers the same degeneration, aborts the next turn too, and leaves the session with no recovery path.

On every context event the guard scans assistant text/thinking blocks in the outgoing view:

- Runs of one codepoint ≥ **`minRun`** are collapsed into a short marker (`【【【… [4655× identical chars cut — degenerate repeat]`) — up to 3 copies of the character are kept so the context stays legible. The pass is pure, idempotent and fail-safe; persisted history is never modified.
- While the most recent assistant message is degenerated, a one-shot `[ACP recovery notice]` user message is appended telling the model that the repeated segment carries no information and to resume from its last valid step. It is position-based self-limiting: once the model produces a fresh turn the old message is no longer last and the notice disappears — no persistent state, no accumulation.
- A terminal notification echoes the collapse once per session + run signature.

Tool-call arguments are never rewritten (rewriting them would desync the model's view from the call that actually executed). Detection runs on the persisted originals, not the outgoing view: thinking-only aborted turns never reach the outgoing view (empty assistant text would 400 on OpenAI-compatible providers), yet they are still "the previous turn" for the model's continuation, so the notice fires there too.

### `degenerationGuard`

- **Type:** boolean \| object
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Enable/disable the degenerate-repeat guard and tune its threshold. `degenerationGuard: false` disables it entirely. Object form (any subset):

  ```json
  {
    "degenerationGuard": {
      "enabled": true,
      "minRun": 200
    }
  }
  ```

### `degenerationGuard.enabled`

- **Type:** boolean
- **Default:** `true`
- **Status:** 🟢 ACTIVE
- **Description:** Turn the feature on/off. `false` (or top-level `degenerationGuard: false`) disables all degeneration detection and the recovery notice.

### `degenerationGuard.minRun`

- **Type:** number
- **Default:** `200`
- **Status:** 🟢 ACTIVE
- **Description:** Minimum length of a single-codepoint run (counted in codepoints, surrogate-pair safe) before it is treated as degeneration. Legitimate runs in coding sessions (markdown hrules, dotted leaders) stay well below this; observed pre-degeneration drift maxed at ~60 before the catastrophic 4655 run. Values below 8 are raised to 8 (keeps the collapse marker itself re-scan safe); invalid values fall back to 200 with a logged warning.

---

## Compression Tuning

The `compress` sub-object groups the three thresholds that form a **three-tier escalation** for context management. They control *when* the model is nudged to compress and *when* large outputs are forcibly truncated to keep the session alive. Lower thresholds mean the extension compresses earlier and more aggressively.

The flow is:

1. **Growth-driven soft nudges** (0–75%) — governed by `compress.nudgeGrowthTokens`.
2. **Forced nudges** (75–95%) — once usage crosses `compress.maxContextLimit`, nudges fire regardless of the growth gate. These are lossless.
3. **Emergency truncation** (95%+) — once usage crosses `compress.emergencyThresholdPercent`, large tool outputs are truncated to prevent context overflow. This is lossy.

### `compress.maxContextLimit`

- **Type:** `number | string`
- **Default:** `0.75` (or `"75%"`)
- **Status:** 🟢 ACTIVE
- **Description:** The context-usage threshold that triggers **forced compression** nudges. Once usage reaches this level, nudges fire on every turn, bypassing the growth-gate and cadence checks that normally throttle them. Accepts a ratio (`0.75`) or a percent string (`"75%"`). A lower value makes the extension compress earlier and more aggressively. Maps to the kernel setting `nudge.maxContextLimitPct`.

### `compress.emergencyThresholdPercent`

- **Type:** `number | string`
- **Default:** `0.95` (or `"95%"`)
- **Status:** 🟢 ACTIVE
- **Description:** The context-usage threshold that triggers **emergency truncation** of large tool outputs to keep the session alive when context is nearly full. Accepts a ratio (`0.95`) or a percent string (`"95%"`). It should be greater than or equal to `compress.maxContextLimit`; when it is lower, the effective `maxContextLimit` is lowered to this value so the compress nudge never comes after emergency truncation. Maps to the kernel settings `nudge.emergencyThresholdPct` and `truncate.threshold`. The `/acp-config` panel (Emergency threshold) sets it for the current model.

### `compress.nudgeGrowthTokens`

- **Type:** `number`
- **Default:** `50000`
- **Status:** 🟢 ACTIVE
- **Description:** The token-growth threshold that controls the cadence of **soft** compression nudges. A soft nudge fires roughly every time this many tokens of new compressible content accumulate. A lower value means the model is nudged to compress more often; a higher value means less frequent nudges. This only governs *growth-driven* nudges — once usage crosses `compress.maxContextLimit`, forced nudges take over regardless of this setting. Maps to the kernel settings `nudge.growthFloor` and `nudge.growthCap`.
- **Same-turn re-inject:** within one user turn a nudge injects at most once, but once the context has since grown by a full growth floor (mirroring the kernel's anti-thrashing cadence: `max(minGrowthFloor, minGrowthRatio × adaptiveGrowth)` — 22.5K tokens with defaults) a fresh reminder re-injects in the same turn. After a successful compress the growth baseline re-anchors to the new (smaller) scale, so post-compress regrowth into the pressure band is not held against the pre-compress peak.

### `compress.reasoning`

- **Type:** `object` — `{ "drop": boolean, "threshold": number }`
- **Default:** `{ "drop": true, "threshold": 2048 }`
- **Status:** 🟢 ACTIVE
- **Description:** Config for dropping oversized reasoning (thinking) parts from historical `compress` tool calls. `compress` calls are hard-exempt from compression (their tool results anchor the block summaries), so their thinking rides along every request as an unreclaimable context floor. A request-time pass removes `thinking` parts from a message only when **all** gates hold:
  1. **Closed turn** — the message is strictly before the last genuine user message; the active round is never touched (some providers require replaying the active round's thinking).
  2. **Selector** — the message carries a `toolCall` part with name `compress` (only compress; other protected tools would need their own explicit config).
  3. **Size** — the message's total reasoning length (chars, summed across parts of that message, never across messages) **strictly exceeds** `threshold`. `0` drops any non-empty reasoning.

  Persisted history is never modified — the pass only rewrites the outgoing view, rebuilt fresh from the session log on every request. Pure, idempotent, fail-safe (any error leaves messages untouched). Merged field-wise (`drop`, `threshold` separately) across the three levels of `compress.providers`.

  Fields:
  - `drop` (`boolean`, default `true`) — master switch; `false` disables the pass (kill-switch).
  - `threshold` (`number`, chars, default `2048`) — single-thinking size gate.

  Providers whose thinking items are opaque and must round-trip unmodified (e.g. OpenAI encrypted reasoning) can opt out per-provider:
   ```json
   { "compress": { "providers": { "openai": { "reasoning": { "drop": false } } } } }
   ```

   **Strict-echo thinking upstreams (auto-disabled).** A few thinking-mode providers reject a rebuilt request with HTTP 400 (`The \`reasoning_content\` ... must be passed back to the API`) once a closed-round assistant message loses its reasoning. The adapter detects **DeepSeek** statically — the model's `baseUrl` or provider name contains `deepseek` (case-insensitive) — and forces `drop: false` for that model automatically, overriding an explicit `drop: true` for safety. This is cost-free for non-thinking DeepSeek models, which emit no `thinking` parts to drop. Strict-echo providers **not** on a `deepseek` host — GLM-thinking, QwQ, self-hosted DeepSeek mirrors — are deliberately not auto-detected (that would disable the pass for their non-thinking models); use the per-provider override above for those.

### `compress.promptPack`

- **Type:** `string` — pack name (`[A-Za-z0-9][A-Za-z0-9._-]*`, no path separators)
- **Default:** `"default"`
- **Status:** 🟢 ACTIVE
- **Description:** Selects a **prompt pack** — a named bundle of surface overrides (prompt sections, nudge sections, tool prompts, compression rules) applied as the base layer under your inline `acp.json` overrides. Resolved through the same three-level cascade as every other `compress.*` field: `models > providers > global`, per active model, per turn. See [Prompt Packs](#prompt-packs) for the full reference and the built-in `lean` pack.

### Soft target with elastic headroom

Keeping day-to-day context small is a **cost target**, not a window size. A common misconfiguration is setting `modelContextLimit` below the model's native window to express that target — e.g., a 70k limit on a 200k model "to keep things around 40k". Because every percentage threshold is measured against `modelContextLimit`, this anchors *all* triggers to the shrunken value: forced nudges start at 75% of 70k ≈ 52.5k, and lossy emergency truncation fires at ~66.5k — so a legitimate task that genuinely needs 80k of context gets compressed, and eventually truncated, mid-task.

The recipe: keep the denominator at the true window and express the cost target through the existing soft threshold instead.

```jsonc
{
  // "modelContextLimit": 200000,   // optional — omit to follow Pi's live model catalog
  "compress": {
    "maxContextLimit": "35%"        // soft target ≈ 70k on a 200k window (= target ÷ native window)
  }
}
```

How compression actually gets triggered (three layers):

1. **Growth layer** (day-to-day driver) — **absolute tokens, independent of `modelContextLimit` by design**: a soft nudge fires once cumulative growth since the last anchor (session start / last compress / post-shrink reset) passes the cadence floor (`max(20k, 45% × nudgeGrowthTokens)` ≈ 22.5k by default), provided there is enough effective compressible content (~`nudgeGrowthTokens`). Keeping the window large does NOT delay this layer.
2. **Pressure layer** — the only %-anchored part: `usage ≥ maxContextLimit` (default 75%) → forced nudge every turn; ≥ 95% → emergency truncation. Scales with `modelContextLimit`.
3. **Qualification layer** — kernel default 45%, not exposed here; gates only the cold-start ticket (the first nudge of a session, before any growth anchor exists). When `maxContextLimit` is set below it, the extension lowers it to `maxContextLimit`; above that point the pressure layer already decides, so no nudge changes.

Notes:

- Setting `maxContextLimit` below 45% is supported. Before v0.3.1 acp-kernel logged `nudge.minContextLimitPct must not exceed nudge.maxContextLimitPct` for it; that was log noise only, thresholds were unaffected.
- Behavior delta vs the old low-limit config: the forced zone moves from 75%×old-limit up to chosen-%×native-window, and emergency truncation moves from ~95%×old-limit back to the true edge (~95%×native). Between the growth anchors and the forced zone, context may drift below your target — that drift is the price of elasticity. A strict ceiling *and* burst headroom simultaneously needs structure-aware compression, not a smaller denominator.
- All of this resolves through the three-level cascade below (`models > providers > global`), so different targets can coexist across models.

### `compress.providers` — per-provider & per-model overrides

- **Type:** object — a map of provider name → `{ ...<compress fields>, models: { modelId → <compress fields> } }`
- **Default:** *(unset — global `compress.*` applies to all models)*
- **Status:** 🟢 ACTIVE
- **Description:** Narrows the global thresholds for a specific Pi **provider** and/or a specific **model**, resolved live each turn from the active model. The three levels cascade **per-field, deepest-wins**: `model > provider > global`. A field left undefined at a deeper level does **not** clear a shallower value — only a field you actually set overrides. Unknown providers/models fall back to the global thresholds.

The provider key is the **Pi provider name** (e.g. `"anthropic"`, `"openai"`, `"zhipu"`) — the same name used in `models.json` and `pi --provider`. The model key is the **model id** (`ctx.model.id`). The adapter sits at Pi's model layer and never sees the upstream URL, so it matches providers by **name**, not by URL prefix like the billion-context proxy does.

```json
{
  "compress": {
    "maxContextLimit": "75%",
    "emergencyThresholdPercent": "95%",
    "nudgeGrowthTokens": 50000,
    "providers": {
      "anthropic": {
        "maxContextLimit": "80%",
        "models": {
          "claude-sonnet-4-5": { "maxContextLimit": "70%", "nudgeGrowthTokens": 30000 }
        }
      }
    }
  }
}
```

On `anthropic` / `claude-sonnet-4-5` the effective thresholds become `maxContextLimit=70%`, `nudgeGrowthTokens=30000`, and `emergencyThresholdPercent=95%` (inherited from global).

---

## Prompts Customization

The `prompts` object overrides acp-kernel's **load-bearing** compression prompt rules — the verbatim instructions the model receives about *how* to write summaries (keep full file paths, function signatures, decisions and rationale; drop verbose logs, etc.). These four fields are embedded into the system prompt and the compression nudge text:

| Field | What it governs |
|-------|-----------------|
| `compressPhilosophy` | The two failure modes to avoid (over-/under-compression) and the single test for when to compress. |
| `howToCompressRules` | Tier-1 rules: what to KEEP verbatim vs DROP, and the summary priority order. |
| `tier2DistillRules` | Tier-2 distillation rules (decisions/outcomes only). |
| `tier3CondenseRules` | Tier-3 ultra-condensation rules (bare facts). |

> ⚠️ **Quality risk.** These rules are tuned for retrieval quality. Replacing them with looser text can silently degrade summaries — lost paths, signatures, and decisions lead to worse reconstruction later. The `acknowledgePromptsRisk` gate exists to make this an explicit, deliberate choice.

### `prompts`

- **Type:** `object` (partial — omit fields to keep their defaults)
- **Default:** *(kernel defaults)* — the verbatim rules shipped with acp-kernel
- **Status:** 🟢 ACTIVE
- **Description:** Override one or more of the four compression prompt fields. Each field you set replaces the kernel default **verbatim**; fields you omit are inherited unchanged. Non-string values are silently dropped (only deliberate string overrides apply). Requires `acknowledgePromptsRisk: true` — without it, every override is dropped and the defaults are used, with a warning logged. Example:

  ```json
  {
    "prompts": {
      "compressPhilosophy": "Compress aggressively; prefer signal over completeness.",
      "howToCompressRules": "Keep file paths + signatures verbatim. Drop verbose logs.",
      "tier2DistillRules": "Decisions and outcomes only; drop process and paths.",
      "tier3CondenseRules": "One line per block: bare facts only."
    },
    "acknowledgePromptsRisk": true
  }
  ```

### `acknowledgePromptsRisk`

- **Type:** `boolean`
- **Default:** `false`
- **Status:** 🟢 ACTIVE
- **Description:** The safety gate for `prompts` overrides. Set to `true` to acknowledge that replacing the kernel's tuned compression rules may reduce summary quality, and to make your `prompts` overrides take effect. When `false` (or omitted), all `prompts` overrides are ignored and the kernel defaults are used. If `resolvePrompts` rejects your override (for example a malformed value that still passes the type check), the extension falls back to the defaults and logs a `prompts-resolve-failed` warning rather than failing to start.

### `promptSections`

- **Type:** `object` (partial — per-section tri-state)
- **Default:** *(built-in defaults)*
- **Status:** 🟢 ACTIVE
- **Description:** Override sections of the ACP system prompt. Thirteen keys (`acpTags`, `summariesInContext`, `tools`, `whenToCompress`, `whenNotToCompress`, `multiTierIntro`, `decompressPhilosophy`, `contextBreakdown`, `throttleRetry`, `philosophy`, `howToCompress`, `tier2`, `tier3`) with one uniform tri-state contract each (mirroring the kernel's section semantics): a string **replaces** the section, `null` **removes** it entirely, omitting it keeps the default. Not risk-gated — for a risk-gated replacement of rule text, use `prompts`; when both are set, the `promptSections` value wins (applied last). Example:

  ```json
  {
    "promptSections": {
      "acpTags": "(custom explanation of the acp tags)",
      "contextBreakdown": null
    }
  }
  ```

### `nudgeSections`

- **Type:** `object` (partial — per-key tri-state)
- **Default:** *(built-in defaults)*
- **Status:** 🟢 ACTIVE
- **Description:** Override the **guidance-class texts** of compression nudges. Four keys: `efficiencyNote` (gentle nudge preamble), `emergencyHeader` (emergency nudge preamble), `t2Guidance` (tier-2 distillation guidance), `t3Guidance` (tier-3 condensation guidance). Same tri-state semantics as `promptSections`. Not risk-gated. Trigger lines, renderer labels, and tool feedback text are contract-locked and cannot be overridden. Example:

  ```json
  {
    "nudgeSections": {
      "efficiencyNote": "Keep the working set lean — fold consumed output early.",
      "emergencyHeader": null
    }
  }
  ```

### `toolPrompts`

- **Type:** `object` (per-tool partial)
- **Default:** *(built-in defaults)*
- **Status:** 🟢 ACTIVE
- **Description:** Override the LLM-facing text of the four ACP tools. Keys: `compress`, `decompress`, `search_context`, `acp_status`. Each accepts `description` (string), `paramDescriptions` (object mapping parameter names to strings — rewrites the schema field descriptions), `promptSnippet` (string, shown in the "Available tools" system prompt section), and `promptGuidelines` (string or string[] — appended to the system prompt Guidelines section). Read **synchronously at extension load** (tool definitions are frozen at registration), so changes require restarting pi. Example:

  ```json
  {
    "toolPrompts": {
      "compress": {
        "promptSnippet": "compress({ content: [{ startId, endId, summary }] })",
        "paramDescriptions": { "summary": "Short dense summary; paths + decisions verbatim." }
      }
    }
  }
  ```

---

## Prompt Packs

A **prompt pack** is a named JSON file bundling surface overrides — prompt sections, nudge sections, tool prompts, and the four load-bearing compression rules — so you can switch a model's entire ACP surface with one line instead of pasting a block of `promptSections`/`toolPrompts` JSON into `acp.json`:

```json
{ "compress": { "promptPack": "lean" } }
```

Pack selection rides the standard `compress` three-level cascade (`models > providers > global`, deepest-wins per turn), so different models can use different packs with zero extra config plumbing:

```json
{ "compress": { "providers": { "zhipu": { "promptPack": "lean" } } } }
```

### Discovery order

For pack name `N`, the first match wins:

1. `<project>/.pi/acp/packs/N.json` — project-local (checked last, wins — shadows both)
2. `~/.pi/acp/packs/N.json` — user-global
3. Built-in packs: `default`, `lean`

Names must match `[A-Za-z0-9][A-Za-z0-9._-]*` (no `..`, no path separators); invalid names and unreadable/invalid-JSON files fall back to built-ins — the adapter never crashes on a bad pack.

### Pack file schema

```jsonc
{
  "name": "my-pack",              // informational
  "version": "1.0.0",             // informational
  "description": "...",           // informational
  "prompts": {                     // the 4 load-bearing rule strings (RISK-GATED, see below)
    "compressPhilosophy": "...",
    "howToCompressRules": "...",
    "tier2DistillRules": "...",
    "tier3CondenseRules": "..."
  },
  "promptSections": { "acpTags": "...", "tier2": null },   // same schema as acp.json promptSections
  "nudgeSections": { "efficiencyNote": "..." },             // same schema as acp.json nudgeSections
  "toolPrompts": { "compress": { "description": "..." } } // same schema as acp.json toolPrompts
}
```

Every field is optional; each uses the same sanitizer as its `acp.json` counterpart, and every key in each section is tri-state (`string` replaces, `null` deletes, absent keeps the pack/built-in value).

### Merge semantics — pack base, inline wins

The effective surface for a turn = **pack defaults ⊕ inline `acp.json` overrides**, field by field:

- `promptSections` / `nudgeSections`: inline key beats pack key (including `null`).
- `toolPrompts`: per-tool, then per-field (`description`, `promptSnippet`, `promptGuidelines`), then per-param inside `paramDescriptions`.

### Programmatic sources (hosts & future installers)

The discovery chain is itself pluggable. A **pack source** is anything implementing:

```ts
interface PackSource {
  id: string;
  resolve(name: string): Pack | null;  // sanitized surface + provenance tag
  list?(): Pack[];                       // optional, powers pack listings
}
```

Built-in packs, directory packs, and any managed registry all flow through one `createPackResolver([...sources])` — first match wins, so a **prepended source shadows everything**. Hosts embedding the adapter can build their own resolver and pass it to `resolveActivePack`.

### Risk gating

A pack's `prompts` block overrides the compression rule strings, exactly like inline `prompts` — so it is gated by the same [`acknowledgePromptsRisk`](#acknowledgepromptsrisk) switch. Without that flag set in `acp.json`, the pack's `prompts` block is ignored (everything else in the pack still applies); a warning is logged. The flag cannot be shipped inside a pack — it must be an explicit local choice.

### Built-in packs

| Name | Purpose |
|------|---------|
| `default` | No overrides — the full built-in surface. |
| `lean` | Token-lean surface: one compact system-prompt block + one-line tool descriptions, no snippets/guidelines (≈76% smaller surface than `default` — measured 5422→1312 bytes). Compression rules stay kernel defaults, delivered by nudges on demand. |

### `lean` details

The `lean` pack nulls every system-prompt section except a single `acpTags` block of eight one-line rules (refs, what to compress, what to preserve verbatim, recall tools, renumbering recovery, decompress-to-file, throttle resume, summaries-are-history), blanks all four tools' `promptSnippet`/`promptGuidelines`, and replaces their `description`s with one-liners. Everything not overridden — compression philosophy, tier rules, nudge text — remains at built-in defaults. Best for small models that copy tool schemas verbatim into their answers, or when you want maximum coding tokens back. To experiment: `{ "compress": { "promptPack": "lean" } }`.

---

## Environment Variables

Environment variables take precedence over the JSON config files. They are useful for one-off overrides, CI runs, and headless sessions where you want to avoid editing config files.

### `ACP_MODEL_CONTEXT_LIMIT`

- **Type:** integer (tokens)
- **Default:** *(unset — limit follows `modelContextLimit`, then the live model context window)*
- **Status:** 🟢 ACTIVE
- **Description:** Override the context limit, in tokens. **Takes the highest precedence** — overrides the `modelContextLimit` config value. Useful for forcing a specific limit in test harnesses and headless runs where model metadata is unavailable or unreliable.

### `ACP_DEBUG`

- **Type:** string flag
- **Default:** *(unset — debug logging follows the `debug` config)*
- **Status:** 🟢 ACTIVE
- **Description:** Set to `1` or `true` to enable debug-level logging. Equivalent to setting `"debug": true` in the config, but applied without editing a file. The always-on lifecycle/error/warning events are written regardless.

### `ACP_LOG_FILE`

- **Type:** string (file path)
- **Default:** `~/.pi/acp.log`
- **Status:** 🟢 ACTIVE
- **Description:** Override the path to the log file. By default, structured logs are written to `~/.pi/acp.log` (the file rotates to `~/.pi/acp.log.old` at 10 MB). Point this at a different location to keep per-project or per-run logs separate. On a Pi fork, `~/.pi` is the fork's own config directory.
