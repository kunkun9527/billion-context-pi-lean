import { defaultConfig, type Config, type Prompts } from "acp-kernel";
import type { CompressReasoningConfig } from "./reasoning-drop.js";
import type { DegenerationGuardConfig } from "./degeneration.js";
import type { ThrottleRetryConfig } from "./throttle-retry.js";
import type { IdleCompactConfig } from "./idle-compact.js";
import type { PiPromptSections } from "./system-prompt.js";
import type { NudgeSectionsConfig, ToolPromptsConfig } from "./surface.js";

/** Compression tuning fields, shared by all three levels (global, provider,
 *  model). Percentage fields accept a ratio (0.75) or percent string ("75%").
 *  Resolution is per-field, deepest-wins (model > provider > global); an
 *  undefined field at a deeper level does NOT clear a shallower value. */
export interface CompressSettings {
  /** Context usage percentage that triggers forced compression nudges
   *  (bypasses growth-gate + cadence). Accepts a ratio (0.75) or percent
   *  string ("75%"). Default: 0.75. Maps to kernel nudge.maxContextLimitPct. */
  maxContextLimit?: number | string;
  /** Context usage percentage that triggers emergency truncation of large
   *  tool outputs. Accepts a ratio (0.95) or percent string ("95%").
   *  Default: 0.95. Must be >= maxContextLimit. Maps to kernel
   *  nudge.emergencyThresholdPct + truncate.threshold. */
  emergencyThresholdPercent?: number | string;
  /** Token growth threshold for soft compression nudges. Default: 50000.
   *  Maps to kernel nudge.growthFloor + nudge.growthCap. */
  nudgeGrowthTokens?: number;
  /** Minimum reclaimable tokens for a pressure-band nudge (kernel #198).
   *  Default: max(5000, round(limit×0.01)). Explicit 0 restores the legacy
   *  any-pending behavior — useful for tiny windows (e.g. e2e scenarios with
   *  modelContextLimit 1500) where a fixed 5000-token floor exceeds the whole
   *  window and would suppress every nudge. Maps to kernel
   *  nudge.minPressureBenefitTokens. */
  minPressureBenefitTokens?: number;
  /** [#336] Drop oversized reasoning (thinking) from historical `compress`
   *  tool calls — see CompressReasoningConfig in src/reasoning-drop.ts.
   *  Merged field-wise (drop, threshold) across the three levels. */
  reasoning?: CompressReasoningConfig;
  /** Active prompt pack name (see CONFIGURATION.md “Prompt packs”). Base
   *  level; override per provider/model via `providers`. "default" or unset =
   *  built-in defaults. Resolved per request against the live model, so
   *  switching models mid-session switches the pack. Packs ship text-level
   *  overrides only; a pack's `toolPrompts` follow the base selection (tool
   *  definitions freeze at extension load, before the model is known). */
  promptPack?: string;
  /** Opt-in wire-level strip of historical image payloads (issue #321, kernel
   *  #215). Default: false (images ride along verbatim, current behavior).
   *  When true, every message older than `stripImagesKeepRecent` has its image
   *  parts dropped from the outbound provider body (image-only messages
   *  collapse to a "[image]" text placeholder). Host-side policy only — the
   *  strip primitive lives in acp-kernel's wire layer. */
  stripImages?: boolean;
  /** How many of the MOST RECENT messages keep their image payloads when
   *  `stripImages` is enabled. Default: 5. Ignored when stripImages is off. */
  stripImagesKeepRecent?: number;
  /** Claude prompt-cache anchor (see src/fold-anchor.ts). Unless false, when
   *  the live model is a Claude model on a `*responses` API, the last text part
   *  before the earliest compressible range gets `cache_control`, so the prefix
   *  that survives the next fold stays a cache hit. "tool-output" also marks a
   *  function_call_output item there (needs CLIProxyAPI >= 8.1.1). Default: on
   *  (text parts only). Ignored for every other model or API. */
  claudeFoldAnchor?: boolean | "tool-output";
  /** Idle compact override for this level (see src/idle-compact.ts). Merged
   *  field-wise (enabled, idleMinutes) over the top-level `idleCompact`, so a
   *  model can get its own minutes or be switched off. `true`/`false` set
   *  `enabled` only. */
  idleCompact?: boolean | IdleCompactConfig;
}

/** Per-provider compression overrides. Carries the same tuning fields as the
 *  global level, plus an optional per-model map keyed by model id. */
export interface ProviderCompress extends CompressSettings {
  /** Per-model overrides within this provider, keyed by model id
   *  (e.g. "claude-sonnet-4-5"). */
  models?: Record<string, CompressSettings>;
}

/** Compression tuning. Top-level fields are global defaults; `providers`
 *  optionally narrows them per Pi provider name and per model id. The active
 *  entry is resolved live each turn from the current model
 *  (`ctx.model.provider` / `ctx.model.id`). */
export interface CompressConfig extends CompressSettings {
  /** Per-provider (and per-model) overrides, keyed by Pi provider name
   *  (e.g. "anthropic", "openai", "zhipu") — the same name used in
   *  models.json and `pi --provider`. */
  providers?: Record<string, ProviderCompress>;
}

/** Generic tool-call repetition guard. Detects the same tool being called
 *  repeatedly with byte-identical arguments — a sequence-level attractor that
 *  token-level penalties cannot break (greedy small models loop on e.g.
 *  acp_status or bash polls forever, each round adding protected tokens that
 *  the compression protection band then refuses to reclaim). Consecutive
 *  identical calls accumulate per session: at `warn` a strong warning is
 *  appended to that call's toolResult; at `abort` the call is refused (blocked,
 *  error toolResult) and the turn aborted so the attractor breaks. Any change
 *  to the arguments (or a switch to a different tool) resets the counter.
 *  Accepts a boolean shorthand (`false` disables) or an object. Default:
 *  enabled, warn=3, abort=5. See issue #308. */
export interface RepetitionGuardConfig {
  /** Enable/disable the guard. Default: true. */
  enabled?: boolean;
  /** Consecutive identical calls before a strong warning is appended to the
   *  matching toolResult. Default: 3. */
  warn?: number;
  /** Consecutive identical calls before the call is refused and the turn
   *  aborted. Default: 5. Must be greater than `warn`; clamped up
   *  automatically if not. */
  abort?: number;
}

/**
 * Adapter configuration. Maps onto acp-kernel's `Config` plus Pi-specific knobs
 *  (live model context window, protected tools, state persistence).
 */
export interface AdapterConfig {
  /** Master switch. Default: true. Set `enabled: false` in acp.json (or
   *  programmatically) to turn the whole adapter off — no tools, no system
   *  prompt, no context transform — for models too small to handle ACP, where
   *  Pi's native context management should run instead. Checked at extension
   *  load; requires a Pi restart to take effect. */
  enabled?: boolean;
  /** When omitted, the adapter reads `ctx.model.contextWindow` live each turn.
   *  Set explicitly for tests/headless runs. */
  modelContextLimit?: number;
  /** Tool-name patterns (glob suffix allowed) whose EVERY call+result pair is
   *  hard-excluded from compression — matching refs render as BLOCKED in every
   *  view. Default: none. Intended for low-frequency high-value tools whose
   *  outputs are independent content (e.g. skill loads); do NOT use for chatty
   *  tools — protecting every instance grows context unboundedly (#639
   *  rationale). Settable via acp.json since #499. */
  protectedTools?: string[];
  /** Tool-name patterns (glob suffix allowed) whose LATEST call+result pair is
   *  hard-excluded from compression; older pairs remain compressible. Default:
   *  none. Intended for cumulative-snapshot tools where each call supersedes
   *  the last. Settable via acp.json since #499. */
  protectedLatestTools?: string[];
  /** Tool-name patterns (glob suffix allowed) EXCLUDED from the soft-protected
   *  recent zone: matching tool results inside the recent window fold
   *  immediately instead of aging out first (kernel >= 0.0.92). Default:
   *  unset → kernel built-in ["decompress", "search_context", "read",
   *  "bash"]. The built-in keeps read/bash compressible — the largest
   *  reclaimable mass — but that also folds freshly-read files in batch-read
   *  workflows (#1198-style fold→re-read loop, bili #1277). Recommended
   *  remedy: ["decompress", "search_context", "bash"] (remove only read).
   *  ⚠ Unlike the two protection keys, an EMPTY ARRAY IS VALID — it excludes
   *  nothing and gives every tool recent-zone protection (escape hatch); do
   *  not re-include decompress/search_context or just-restored blocks get
   *  pinned in the recent zone and become unreclaimable. */
  neverPreserveRecentTools?: string[];
  /** The positive counterpart of neverPreserveRecentTools: tool-name
   *  patterns REMOVED from the effective recent-zone exclusion list (kernel
   *  >= 0.0.93) — `(neverPreserveRecentTools ?? built-in) minus
   *  preserveRecentTools`. The one-entry #1198/#1277 batch-read fold→re-read
   *  remedy: ["read"] protects fresh read results without restating (or
   *  freezing a stale copy of) the built-in list. Default: unset → no
   *  subtraction. Unlike neverPreserveRecentTools an EMPTY ARRAY IS
   *  INVALID here (pure no-op — use neverPreserveRecentTools: [] for
   *  protect-everything instead). */
  preserveRecentTools?: string[];
  /** Recent zone, rule 1: the last N visible messages (each tool call and
   *  each tool result is one message; neverPreserveRecentTools results are
   *  skipped) are kept out of compress ranges and emergency truncation.
   *  N > 0 also protects the latest user message. Default 5. acp.json key. */
  preserveRecentMessages?: number;
  /** Recent zone, rule 2: counting back from the newest visible message,
   *  messages are protected until about this many tokens are covered.
   *  0 disables the rule. Default: kernel default (5000). acp.json key;
   *  coreOverrides.preserveRecentTokens still wins for code-level hosts. */
  preserveRecentTokens?: number;
  /** Enable debug-level events in the ACP log file (default ~/.pi/acp.log).
   *  Always-on events (session/turn/compress lifecycle, all errors and
   *  warnings) are written regardless; `debug` only adds verbose diagnostics.
   *  Default: false (or env ACP_DEBUG=1/true). */
  debug?: boolean;
  /** Compression tuning. */
  compress?: CompressConfig;
  /** Provider token-throttle (Bedrock "Too many tokens, please wait before
   *  trying again.") auto-retry. Accepts a boolean shorthand (`false`
   *  disables) or a ThrottleRetryConfig object. Default: enabled, 10 retries,
   *  60s exponential base capped at 300s per kick. */
  throttleRetry?: boolean | ThrottleRetryConfig;
  /** Lean: idle compaction check (src/idle-compact.ts). After `idleMinutes`
   *  (default 29) of idle time, one turn shows the main model the compress
   *  nudge so it can compress while the prefix is still cached.
   *  `true` or `{ enabled: true, idleMinutes: 29 }`. Default: off. */
  idleCompact?: boolean | IdleCompactConfig;
  /** Cap on the output-headroom reservation as a fraction of the context
   *  window: reserved = min(model.maxTokens, pct * window). Accepts a ratio
   *  (0.25) or percent string ("25%"). Default: 0.25. Set 0 to disable the
   *  reservation entirely; >= 1 restores the legacy full-capability
   *  reservation (issue #207). */
  outputHeadroomMaxPct?: number | string;
  /** Generic tool-call repetition guard (see RepetitionGuardConfig). Accepts a
   *  boolean shorthand (`false` disables) or an object. Default: enabled,
   *  warn=3, abort=5. Stops greedy small models looping on byte-identical
   *  tool calls (issue #308). */
  repetitionGuard?: boolean | RepetitionGuardConfig;
  /** Character-level degenerate-repeat guard (see DegenerationGuardConfig).
   *  Collapses long single-codepoint runs (e.g. 4655×「【」) in assistant
   *  text/thinking of the outgoing view and injects a one-shot recovery notice
   *  after a degenerated turn — breaking the abort loop where pi replays the
   *  degenerated thinking back to the provider on every request (issue #351).
   *  Distinct from `repetitionGuard`, which is tool-call level. Accepts a
   *  boolean shorthand (`false` disables) or an object. Default: enabled,
   *  minRun=200. */
  degenerationGuard?: boolean | DegenerationGuardConfig;
  /** Persistent-rules feature gate (#526): opt-in `rules: true` in acp.json.
   *  Gates the human `/acp-rule` command (list + record + remove + clear — kernel
   *  `listRules`/`addRule`/`removeRule`/`clearRules` against the session `.acp.json` sidecar state) and
   *  the model-side `acp_rule` tool (#490). Custom limits via
   *  coreOverrides.rules ({ maxRules?, maxRuleChars? }). */
  rules?: boolean;
  /** Override acp-kernel's load-bearing compression prompt rules (the 4
   *  Prompts fields). Each set field replaces the kernel default verbatim.
   *  Requires acknowledgePromptsRisk: true — without it, overrides are dropped
   *  (defaults used) and a warning is logged. Set via ~/.pi/acp.json. */
  prompts?: Partial<Prompts>;
  /** Must be true for `prompts` overrides to take effect. Acknowledges that
   *  replacing the kernel's tuned compression rules may reduce summary quality
   *  (lost paths/signatures/decisions → worse retrieval). */
  acknowledgePromptsRisk?: boolean;
  /** Override structural sections of the ACP system prompt (ACP TAGS, TOOLS,
   *  WHEN TO COMPRESS, ...). Tri-state per section: string = replace, null =
   *  remove, omitted = default. Not risk-gated — these are documentation
   *  sections, not compression rules. Set via acp.json. */
  promptSections?: Partial<PiPromptSections>;
  /** Override guidance-class nudge texts (efficiencyNote, emergencyHeader,
   *  t2Guidance, t3Guidance). Same tri-state semantics. Not risk-gated. */
  nudgeSections?: NudgeSectionsConfig;
  /** Override the four ACP tool definitions' LLM-facing text (description,
   *  paramDescriptions, promptSnippet, promptGuidelines). Read synchronously
   *  at extension load — tool defs are frozen at registration time. */
  toolPrompts?: ToolPromptsConfig;
  /** Dedicated summary model (#241 port). `session` reuses the active model
   *  and the captured prompt prefix; `provider/id` or a bare id resolves via
   *  Pi's model registry. Omitted = the main model writes summaries. Managed
   *  by `/acp compact`. */
  compressionModelId?: string;
  coreOverrides?: Partial<Config>;
  /** Host-only (never read from acp.json): the embedding extension replaces
   *  the ACP system prompt with its own text. The before_agent_start handler
   *  still runs its side effects (pack stamp, summary rules), and config keys
   *  that only shape the replaced prompt (promptSections) are
   *  reported once as ignored instead of silently dropped. */
  externalSystemPrompt?: boolean;
}

/** Defaults for the generic tool-call repetition guard (issue #308). */
export const REPETITION_GUARD_DEFAULTS = { warn: 3, abort: 5 } as const;

function positiveInt(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;
}

/** Resolve the repetition-guard configuration from the adapter, handling the
 *  boolean shorthand (`false` disables) and clamping `abort` to stay strictly
 *  above `warn` (a guard that aborts at or before its warn threshold would be
 *  meaningless). Non-numeric / out-of-range values fall back to defaults. */
export function resolveRepetitionGuard(adapter: AdapterConfig): { enabled: boolean; warn: number; abort: number } {
  const g = adapter.repetitionGuard;
  if (g === false) return { enabled: false, warn: REPETITION_GUARD_DEFAULTS.warn, abort: REPETITION_GUARD_DEFAULTS.abort };
  if (typeof g === "object" && g !== null) {
    const warn = positiveInt(g.warn, REPETITION_GUARD_DEFAULTS.warn);
    const abort = Math.max(positiveInt(g.abort, REPETITION_GUARD_DEFAULTS.abort), warn + 1);
    return { enabled: g.enabled !== false, warn, abort };
  }
  return { enabled: true, warn: REPETITION_GUARD_DEFAULTS.warn, abort: REPETITION_GUARD_DEFAULTS.abort };
}

/** Per-field deepest-wins merge of the three compression levels (global →
 *  provider → model). An undefined field at a deeper level does NOT clear a
 *  value set at a shallower level — only a defined value overrides. */
export function mergeCompress(
  global?: CompressSettings,
  provider?: CompressSettings,
  model?: CompressSettings,
): CompressSettings {
  return {
    maxContextLimit: model?.maxContextLimit ?? provider?.maxContextLimit ?? global?.maxContextLimit,
    emergencyThresholdPercent: model?.emergencyThresholdPercent ?? provider?.emergencyThresholdPercent ?? global?.emergencyThresholdPercent,
    nudgeGrowthTokens: model?.nudgeGrowthTokens ?? provider?.nudgeGrowthTokens ?? global?.nudgeGrowthTokens,
    minPressureBenefitTokens: model?.minPressureBenefitTokens ?? provider?.minPressureBenefitTokens ?? global?.minPressureBenefitTokens,
    reasoning: {
      drop: model?.reasoning?.drop ?? provider?.reasoning?.drop ?? global?.reasoning?.drop,
      threshold: model?.reasoning?.threshold ?? provider?.reasoning?.threshold ?? global?.reasoning?.threshold,
    },
    promptPack: model?.promptPack ?? provider?.promptPack ?? global?.promptPack,
    stripImages: model?.stripImages ?? provider?.stripImages ?? global?.stripImages,
    stripImagesKeepRecent: model?.stripImagesKeepRecent ?? provider?.stripImagesKeepRecent ?? global?.stripImagesKeepRecent,
    claudeFoldAnchor: model?.claudeFoldAnchor ?? provider?.claudeFoldAnchor ?? global?.claudeFoldAnchor,
    idleCompact: mergeIdleCompact(global?.idleCompact, provider?.idleCompact, model?.idleCompact),
  };
}

function idleLayer(v: boolean | IdleCompactConfig | undefined): IdleCompactConfig | undefined {
  if (typeof v === "boolean") return { enabled: v };
  return v && typeof v === "object" ? v : undefined;
}

/** Field-wise deepest-wins merge of `idleCompact` layers, shallowest first. */
export function mergeIdleCompact(...layers: (boolean | IdleCompactConfig | undefined)[]): IdleCompactConfig {
  const out: IdleCompactConfig = {};
  for (const layer of layers.map(idleLayer)) {
    if (layer?.enabled !== undefined) out.enabled = layer.enabled;
    if (layer?.idleMinutes !== undefined) out.idleMinutes = layer.idleMinutes;
  }
  return out;
}

/** Resolve the effective compression settings for the active model: global →
 *  provider (matched by Pi provider name) → model (matched by model id).
 *  Returns a CompressSettings whose fields are undefined when nothing is set
 *  at any level. The Pi adapter keys providers by name (ctx.model.provider),
 *  not URL — it never sees the upstream URL the way the proxy does. */
export function resolveCompress(
  compress: CompressConfig | undefined,
  provider: string | undefined,
  modelId: string | undefined,
): CompressSettings {
  if (!compress) return {};
  const prov = provider ? compress.providers?.[provider] : undefined;
  const model = prov && modelId ? prov.models?.[modelId] : undefined;
  return mergeCompress(compress, prov, model);
}

export const DEFAULT_PRESERVE_RECENT_MESSAGES = 5;
export const DEFAULT_PRESERVE_RECENT_TOKENS = defaultConfig(150_000).preserveRecentTokens;

export function resolveConfig(adapter: AdapterConfig, liveContextLimit: number, provider?: string, modelId?: string): Config {
  const envLimit = process.env.ACP_MODEL_CONTEXT_LIMIT;
  const envLimitNum = envLimit ? Number(envLimit) : NaN;
  const FALLBACK_LIMIT = 150_000;
  const limit =
    !Number.isNaN(envLimitNum) && envLimitNum > 0
      ? envLimitNum
      : adapter.modelContextLimit && adapter.modelContextLimit > 0
        ? adapter.modelContextLimit
        : liveContextLimit > 0
          ? liveContextLimit
          : FALLBACK_LIMIT;
  // preserveRecentTools needs acp-kernel >= 0.0.93 (acp-kernel#428); the
  // package pin may still be 0.0.92 during the release window, whose
  // Partial<Config> does not know the key. Annotating the overrides keeps
  // this compiling against BOTH versions — the extra property rides through
  // defaultConfig's spread and is simply ignored by kernels that don't read
  // it (validateConfig does not flag unknown keys).
  const overrides: Partial<Config> & { preserveRecentTools?: string[] } = {
    protectedTools: adapter.protectedTools ?? [],
    protectedLatestTools: adapter.protectedLatestTools ?? [],
    neverPreserveRecentTools: adapter.neverPreserveRecentTools,
    preserveRecentTools: adapter.preserveRecentTools,
    preserveRecentMessages: adapter.preserveRecentMessages ?? DEFAULT_PRESERVE_RECENT_MESSAGES,
    ...(adapter.preserveRecentTokens !== undefined ? { preserveRecentTokens: adapter.preserveRecentTokens } : {}),
    ...adapter.coreOverrides,
  };
  const config = defaultConfig(limit, overrides);
  const c = resolveCompress(adapter.compress, provider, modelId);
  if (c.maxContextLimit !== undefined) {
    config.nudge.maxContextLimitPct = parsePercent(c.maxContextLimit);
    // The kernel's cold-start gate (minContextLimitPct, default 45%) is not
    // exposed; a documented maxContextLimit below it would trip validateConfig
    // every turn. Above max the pressure branch already fires, so clamping
    // changes no nudge decision, only drops the warning.
    config.nudge.minContextLimitPct = Math.min(config.nudge.minContextLimitPct, config.nudge.maxContextLimitPct);
  }
  if (c.emergencyThresholdPercent !== undefined) {
    const pct = parsePercent(c.emergencyThresholdPercent);
    config.nudge.emergencyThresholdPct = pct;
    config.truncate.threshold = pct;
    // validateConfig only warns when maxContextLimitPct exceeds the emergency
    // threshold, and emergency truncation would then fire before the normal
    // compress nudge. Pull the nudge thresholds down so they never overtake it.
    config.nudge.maxContextLimitPct = Math.min(config.nudge.maxContextLimitPct, pct);
    config.nudge.minContextLimitPct = Math.min(config.nudge.minContextLimitPct, config.nudge.maxContextLimitPct);
  }
  if (c.nudgeGrowthTokens !== undefined) {
    config.nudge.growthFloor = c.nudgeGrowthTokens;
    config.nudge.growthCap = c.nudgeGrowthTokens;
  }
  if (c.minPressureBenefitTokens !== undefined) {
    config.nudge.minPressureBenefitTokens = c.minPressureBenefitTokens;
  }
  return config;
}

export function parsePercent(v: number | string): number {
  if (typeof v === "number") return v;
  const s = v.trim();
  if (s.endsWith("%")) return Number(s.slice(0, -1)) / 100;
  return Number(s);
}
