import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { acpJsonFiles } from "./config-dir.js";
import { parseAcpJson } from "./user-config.js";
import { Box, Text } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import type { NudgeDecision, CompressionBlock, Prompts } from "acp-kernel";
import { renderNudgeText, resolvePrompts, defaultPrompts, viableRanges } from "acp-kernel";
import { resolveCompress, type AdapterConfig } from "./config.js";
import { createRuntime, type AcpRuntime } from "./runtime.js";
import { makeCompressTool, isCompressSuccessText, isCompressNoopText } from "./compress-tool.js";
import { SESSION_MODEL_REF } from "./compress-model.js";
import { makeDecompressTool } from "./decompress-tool.js";
import { makeSearchTool } from "./search-tool.js";
import { makeStatusTool } from "./status-tool.js";
import { makeCacheTool } from "./cache-tool.js";
import { makeRuleTool } from "./rule-tool.js";
import { makeCommands } from "./commands.js";
import { mergeSurface, readToolSurfaceWithPacks, resolveActivePack, resolvePackName, surfaceMetaOf } from "./prompt-pack.js";
import type { NudgeSectionsConfig } from "./surface.js";
import { extractText, protectLatestUserMessage, rememberEmergencyTruncation, ACP_NUDGE_CUSTOM_TYPE, type AcpNudgeRecord } from "./messages.js";
import { liveOnlyTailCached } from "./live-only-tail.js";
import { prepareHistoryForSend, finalizeOutboundMessages } from "./outbound.js";
import { buildAcpSystemPrompt } from "./system-prompt.js";
import { applyStripImages } from "./strip-images.js";
import { applyFoldAnchor, claudeFoldAnchorMode, earliestRef, laterAnchorStart, type FoldAnchorMode } from "./fold-anchor.js";

// compress.claudeFoldAnchor: per session, the earliest viable compressible
// start ref and the earliest one past everything already folded (see
// src/fold-anchor.ts), recorded by the context transform for the next
// provider request. Each is sticky: a turn with no candidate keeps the
// previous ref, because the prefix before it is unchanged and was cached by
// the previous request. The first turn after a fold keeps both refs even when
// new candidates exist: the previous request wrote cache entries exactly
// there, and a new position further on may sit beyond the 20-block lookback.
const foldAnchorStart = new Map<string, { early?: string; late?: string; blocks: string }>();
const foldAnchorLogged = new Map<string, string>();

/** Drop the anchor start when the history it was measured against may change
 *  (session start/resume, /tree branch switch, shutdown). */
function forgetFoldAnchor(sid: string): void {
  foldAnchorStart.delete(sid);
  foldAnchorLogged.delete(sid);
}

function claudeFoldAnchorOn(runtime: AcpRuntime, ctx: ExtensionContext): FoldAnchorMode | undefined {
  const m = ctx.model as { provider?: string; id?: string; api?: string } | undefined;
  return claudeFoldAnchorMode(resolveCompress(runtime.adapter.compress, m?.provider, m?.id).claudeFoldAnchor, m);
}
import { wireToolGuardrails } from "./tool-guardrails.js";
import { wireIdleCompact, type IdleCompactHandle } from "./idle-compact.js";
import { makeConfigCommand } from "./config-panel.js";
import { debug, logError, logInfo, logWarn, logThrow, closeLogStream } from "./log.js";
import { collectCoveredMessageIds, estimateTokens, measureTurnInputs, sentViewTokenCount, sentViewMeterMatches, adoptedViewTokens, blockSignature, historyCanary } from "./tokens.js";
import { lastTurnBoundaryId, lastTurnBoundaryIndex } from "./turn-boundary.js";
import {
  THROTTLE_RETRY_ERROR_MESSAGE,
  THROTTLE_KICK_TEXT,
  abortableSleep,
  isKickMessage,
  isThrottleError,
  resolveThrottleRetry,
  throttleDelayMs,
} from "./throttle-retry.js";
import { inspectOverflowMessage, isNoBody4xxError } from "./overflow-selfheal.js";
import { isBiliProxyBaseUrl, PROXY_STAND_DOWN_MESSAGE, nativeStandDownMessage } from "./proxy-detect.js";

type AgentMessage = SessionMessageEntry["message"];

declare const CURRENT_VERSION: string;

export function createAcpExtension(adapter: AdapterConfig = {}): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    if (process.env.BILLION_CONTEXT_PROXY) {
      console.log("[bcp] disabled: BILLION_CONTEXT_PROXY detected — proxy handles compression");
      return;
    }
    if (adapter.enabled === false || userConfigDisabled(process.cwd())) {
      console.log("[bcp] disabled: enabled=false — ACP tools and system prompt off; Pi's native context management is in control");
      return;
    }
    const runtime = createRuntime(adapter);
    // Double-compression guards (#296, #461): exactly one side may own
    // compression. Three signals, ALL checked lazily on every event because
    // none can be trusted at factory time:
    //  - BILLION_CONTEXT_PROXY: exported by the `bili <client>` launchers
    //    (inherited by the child), but never set by the standalone-proxy +
    //    manual-wiring path below.
    //  - /bili/ baseUrl prefix: manual wiring (#296) — `bili start` + models.json
    //    baseUrl pointed at http://127.0.0.1:PORT/bili/<scheme>://upstream...
    //    without the env var.
    //  - BILLION_CONTEXT_NATIVE: set synchronously (before any await) by a
    //    host-native entry's module evaluation (billion-context#820/#824) — the
    //    ONLY signal visible in native mode, where the bootstrap writes
    //    BILLION_CONTEXT_PROXY only after the proxy is up (past the synchronous
    //    extension load) and the fetch-layer rewrite keeps the configured
    //    baseUrl clean.
    // The env vars are re-read on every call — an async bootstrap writes them
    // after extensions load, so a one-shot factory read misses them (#461).
    // Checked lazily because ctx.model only exists on events, not in the
    // factory; warn once per process.
    let standDownWarned = false;
    const standDownIfProxied = (ctx: ExtensionContext): boolean => {
      const nativeHost = process.env.BILLION_CONTEXT_NATIVE || undefined;
      if (
        nativeHost === undefined &&
        !process.env.BILLION_CONTEXT_PROXY &&
        !isBiliProxyBaseUrl((ctx.model as { baseUrl?: string } | undefined)?.baseUrl)
      ) return false;
      const message = nativeHost !== undefined ? nativeStandDownMessage(nativeHost) : PROXY_STAND_DOWN_MESSAGE;
      runtime.refused = true;
      runtime.refusalMessage = message;
      if (!standDownWarned) {
        standDownWarned = true;
        logWarn("host", { event: nativeHost !== undefined ? "native-host-detected" : "proxy-detected", sid: ctx.sessionManager.getSessionId(), action: "refused", native: nativeHost ?? null });
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.error(message);
      }
      return true;
    };
    wireCompactionDisable(pi, runtime);
    wireSessionLifecycle(pi, runtime, standDownIfProxied);
    wireBeforeProviderRequest(pi, runtime, standDownIfProxied);
    // After the strip-images hook so its before_provider_request handler stays
    // first; wireContextTransform registers only "context", so moving it is safe.
    const idle = wireIdleCompact(pi, runtime);
    wireContextTransform(pi, runtime, standDownIfProxied, idle);
    wireSystemPrompt(pi, runtime);
    wireToolGuardrails(pi, runtime);
    wireOverflowSelfHeal(pi, runtime);
    wireThrottleRetry(pi, runtime);
    const toolSurface = readToolSurfaceWithPacks(process.cwd());
    pi.registerTool(makeCompressTool(runtime, toolSurface.compress, pi));
    pi.registerTool(makeDecompressTool(runtime, toolSurface.decompress));
    pi.registerTool(makeSearchTool(runtime, toolSurface.search_context));
    pi.registerTool(makeStatusTool(runtime, toolSurface.acp_status));
    pi.registerTool(makeCacheTool(runtime, toolSurface.acp_cache));
    for (const { name, options } of [...makeCommands(runtime, pi), makeConfigCommand(runtime, idle)]) {
      pi.registerCommand(name, options);
    }
    wireNudgeRecords(pi);
  };
}

export default createAcpExtension();

// Sync factory-time read of the `enabled` master switch: the factory runs at
// extension load, before session_start (where the async loadUserConfig runs),
// so a disabled adapter must be detected here to register nothing at all —
// no tools, no system prompt, no context transform, and no compaction-cancel,
// leaving Pi's native context management in control (issue #250: models too
// small to handle ACP). Project acp.json overrides global; only a literal
// enabled:true/false counts; missing files mean "not disabled", while bad
// files are repaired when possible and otherwise warned about loudly (#467).
function userConfigDisabled(cwd: string): boolean {
  let disabled: boolean | undefined;
  for (const file of acpJsonFiles(cwd)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue; // missing file → nothing to say
    }
    // #467: hand-edited configs commonly carry BOM heads, unquoted keys, or
    // trailing commas (Windows notepad defaults). Strict JSON.parse made every
    // one of those silently mean "not disabled" — the exact opposite of the
    // user's intent. parseAcpJson repairs the common shapes and warns loudly
    // on whatever still fails instead of swallowing it.
    const r = parseAcpJson(file, text);
    if (r.status === "failed") {
      console.warn(`[bcp] ${r.reason}`);
      continue;
    }
    if (r.status === "repaired") {
      console.warn(`[bcp] ${r.reason}`);
    }
    if (r.value) {
      const v = r.value.enabled;
      if (v === true || v === false) disabled = v;
      else if (v !== undefined) {
        console.warn(`[bcp] ${file}: enabled must be the literal boolean true/false, got ${JSON.stringify(v)} — ignoring. ACP stays enabled.`);
      }
    }
  }
  return disabled === false;
}

// ACP owns compression; cancel Pi's built-in auto-compaction entirely. When ACP
// stands down for the billion-context proxy, Pi compacts normally instead.
function wireCompactionDisable(pi: ExtensionAPI, runtime: AcpRuntime): void {
  pi.on("session_before_compact", () => {
    if (runtime.refused) return;
    return { cancel: true };
  });
}

function wireSessionLifecycle(pi: ExtensionAPI, runtime: AcpRuntime, standDownIfProxied: (ctx: ExtensionContext) => boolean): void {
  pi.on("session_start", async (_event, ctx) => {
    if (standDownIfProxied(ctx)) return;
    runtime.startSession(ctx.sessionManager.getSessionId());
    const sid = ctx.sessionManager.getSessionId();
    forgetFoldAnchor(sid);
    // Model identity on every session start: diagnosing "which model loops
    // on compress rejections" from user logs required cwd forensics — the log
    // never said which model it was. id + contextWindow also catch window
    // misconfigurations.
    const modelInfo = ctx.model as { id?: string; contextWindow?: number; api?: string } | undefined;
    logInfo("session", { event: "start", sid, cwd: ctx.cwd, debug: runtime.adapter.debug ?? null, version: typeof CURRENT_VERSION !== "undefined" ? CURRENT_VERSION : null, model: modelInfo?.id ?? null, modelApi: modelInfo?.api ?? null, contextWindow: modelInfo?.contextWindow ?? null });
    try {
      await runtime.reloadConfig(ctx.cwd);
    } catch (e) {
      logThrow("config", e, { sid, phase: "session_start" });
    }
    try {
      runtime.setPrompts(resolvePrompts(runtime.adapter.prompts, { acknowledgeRisk: runtime.adapter.acknowledgePromptsRisk === true }));
    } catch (e) {
      logWarn("config", { event: "prompts-resolve-failed", error: e instanceof Error ? e.message : String(e) });
      runtime.setPrompts(defaultPrompts);
    }
    // #433: opt-in record tool (default off). Registered here, not at factory
    // load, because the gate is user config applied in reloadConfig above.
    if (runtime.adapter.rules === true) {
      pi.registerTool(makeRuleTool(runtime));
    }
  });
  pi.on("session_tree", (_event, ctx) => {
    forgetFoldAnchor(ctx.sessionManager.getSessionId());
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    forgetFoldAnchor(sid);
    runtime.releaseSession(sid);
    closeLogStream();
  });
}

// Opt-in wire-level strip of historical image payloads (issue #321, kernel
// #215). pi serializes the provider request body from the (already transformed)
// messages and fires before_provider_request with the RAW payload right before
// the HTTP call — the same wire point the billion-context proxy strips at. We
// only touch the body when the policy is enabled AND something was actually
// removed; returning undefined keeps pi's payload reference untouched.
function wireBeforeProviderRequest(pi: ExtensionAPI, runtime: AcpRuntime, standDownIfProxied: (ctx: ExtensionContext) => boolean): void {
  pi.on("before_provider_request", async (event, ctx) => {
    if (runtime.refused) return;
    if (standDownIfProxied(ctx)) return;
    const sid = ctx.sessionManager.getSessionId();
    const model = ctx.model as { api?: string; id?: string } | undefined;
    let body: unknown;
    const settings = runtime.stripImagesFor(ctx);
    if (settings.enabled) {
      const outcome = applyStripImages(event.payload, model?.api, settings);
      if (outcome.removed > 0) {
        logInfo("strip-images", { sid, event: "stripped", removed: outcome.removed, keepRecent: settings.keepRecent });
        body = outcome.body;
      }
    }
    const anchorMode = claudeFoldAnchorOn(runtime, ctx);
    if (anchorMode) {
      const starts = foldAnchorStart.get(sid);
      const startRef = starts?.early;
      const anchor = applyFoldAnchor(body ?? event.payload, startRef, anchorMode);
      if (anchor.body) body = anchor.body;
      const lateRef = starts?.late !== undefined && starts.late !== startRef ? starts.late : undefined;
      const late = lateRef ? applyFoldAnchor(body ?? event.payload, lateRef, anchorMode) : undefined;
      if (late?.body) body = late.body;
      const outcome = {
        sid, startRef: startRef ?? null, index: anchor.index ?? null, reason: anchor.reason ?? "marked",
        ...(late ? { lateRef, lateIndex: late.index ?? null, lateReason: late.reason ?? "marked" } : {}),
      };
      const key = JSON.stringify(outcome);
      if (foldAnchorLogged.get(sid) !== key) {
        foldAnchorLogged.set(sid, key);
        logInfo("fold-anchor", outcome);
      }
    }
    return body;
  });
}

// The core integration: Pi's `context` event fires before every LLM call with the
// messages about to be sent. We run acp-kernel's processTurn (prune + ref-tag +
// nudge decision) and return the transformed AgentMessage[].
function wireContextTransform(pi: ExtensionAPI, runtime: AcpRuntime, standDownIfProxied: (ctx: ExtensionContext) => boolean, idle?: IdleCompactHandle): void {
  pi.on("context", async (event, ctx) => {
    // Stood down for the proxy: leave the context completely
    // untouched — no ref tags, no compression, no nudge. Returning undefined
    // makes pi send the original messages verbatim.
    if (runtime.refused) return;
    // Fallback for hosts where session_start did not fire before the first LLM
    // call: detect the proxied baseUrl here instead.
    if (standDownIfProxied(ctx)) return;
    const sid = ctx.sessionManager.getSessionId();
    const release = await runtime.acquireLock(sid);
    try {
      await runtime.reloadConfig(ctx.cwd);
      const modelId = (ctx.model as { id?: string } | undefined)?.id ?? "default";
      const { state, coreMessages, entries } = await runtime.stateFor(ctx);
      const measurement = measureTurnInputs(runtime, ctx, { state, coreMessages, entries });
      const { config, fullWindow, systemPromptTokens, imageTokens, fixedTokens, sentTokens, realUsage, realPromptTokens, predates, hostFloor } = measurement;
      const ov = runtime.overflowFor(sid);
      // Self-heal (armed): after an overflow, force this turn's usage to >=95%
      // so the kernel's emergency nudge + tool-result truncate fire immediately,
      // even if the estimate under-reports the sent view. Consumed exactly once.
      let armedFloor = 0;
      if (ov.armed && config.modelContextLimit > 0) {
        ov.armed = false;
        armedFloor = Math.floor(config.modelContextLimit * 0.95);
        logWarn("overflow-selfheal", { sid, event: "armed-emergency", floor: armedFloor, limit: config.modelContextLimit });
      }
      // Host floor (#257/#258): the provider's real prompt size, anchored on the
      // last assistant's provider-reported usage + trailing estimate. While the
      // anchor predates a successful compress its raw value still reflects the
      // pre-compression request, so subtract the tokens genuinely freed since
      // it (issue #325, floor-stale.ts) instead of skipping the floor entirely —
      // the skip dropped the meter onto the undercounting estimate (~70-80K low)
      // and the next fresh reading snapped it back into the emergency band.
      // Calibration anchor (issue #455): the estimate carries systematic phantom
      // mass (content counted locally that never goes on the wire) which the
      // raise-only floors below can never pull down — in #452 the meter ran
      // 1.5-2x above provider truth for the whole session and never re-anchored.
      // When the provider measurement is FRESH (anchor postdates the last
      // successful compress) and STABLE (recent samples agree), cap the estimate
      // at measured × 1.2: density-scaling toward provider truth while keeping
      // pre-send prediction for growth beyond the lagged-by-one-response
      // measurement. Stale or jittering measurements fall back to the raw
      // estimate; the divergence watch below keeps that fallback visible.
      const hostUsageStable = !predates && realPromptTokens > 0 ? runtime.noteHostUsage(sid, realPromptTokens) : false;
      const calibrate = (base: number): number =>
        hostUsageStable ? Math.min(base, Math.ceil(realPromptTokens * 1.2)) : base;
      const applyFloors = (base: number): number => Math.max(calibrate(base), hostFloor, armedFloor);
      // Basis for the no-body-4xx overflow guard (wireOverflowSelfHeal): the
      // sent-view estimate of the request about to be sent, on the same scale
      // as the turn log below — but WITHOUT the armed 95% floor: that floor is
      // an artifact of a prior arm, not evidence of size, and feeding it back
      // into the ratio guard would re-arm unconditionally right after any
      // emergency.
      const guardBasis = (base: number): number => Math.max(calibrate(base), hostFloor);
      let tokenCount = applyFloors(sentTokens);
      let guardTokens = guardBasis(sentTokens);
      // View-based recount (issue #289): the raw-view estimate counts uncovered
      // messages that prune strips from the sent view every turn (orphaned tool
      // pairs straddling block boundaries, absorbed/filtered messages) — in long
      // multi-block sessions that pins tokenCount far above reality, holding
      // usage in the emergency band and driving low/zero-yield compression loops.
      // Issue #561: re-measuring that view used to cost a second full processTurn
      // (structuredClone + whole-history pass) EVERY turn. Steady state now adopts
      // the previous turn's exact measured view (recorded after the real pass
      // below) whenever the signature matches; the probe only runs to resync —
      // first turn, structural change (compress/decompress/window), or after a
      // truncation-band turn whose output under-reports.
      if (state.blocks.some((b) => b.active && b.effectiveMessageIds.length > 0)) {
        const meter = runtime.peekSentViewCount(sid);
        if (meter && sentViewMeterMatches(meter, state, config, sentTokens, coreMessages)) {
          const viewTokens = adoptedViewTokens(meter, sentTokens);
          if (Math.abs(viewTokens - sentTokens) > Math.max(1000, 0.1 * sentTokens)) {
            tokenCount = applyFloors(viewTokens);
            guardTokens = guardBasis(viewTokens);
            logInfo("turn", { sid, event: "view-recount", source: "prev-turn", prelim: sentTokens, viewTokens, tokenCount });
          }
        } else {
          const view = sentViewTokenCount(runtime.core, coreMessages, state, config, tokenCount, imageTokens, fixedTokens);
          if (view.drifted) {
            tokenCount = applyFloors(view.viewTokens);
            guardTokens = guardBasis(view.viewTokens);
            logInfo("turn", { sid, event: "view-recount", source: "probe", prelim: sentTokens, viewTokens: view.viewTokens, tokenCount });
          }
        }
      }
      ov.noteSentView(guardTokens, config.modelContextLimit);
      // Divergence watch (issue #455): persistent >2x disagreement between the
      // internal meter and the FRESH provider measurement means calibration
      // could not engage (stale anchor or jittering usage) — warn once per
      // episode instead of silently driving every threshold off the wrong ruler.
      // With calibration engaged the capped tokenCount stays within 20% of the
      // measurement, so this only fires in the fallback states it diagnoses.
      const sizeDivergent = !predates && realPromptTokens > 0 && Math.abs(tokenCount - realPromptTokens) / realPromptTokens > 0.5;
      if (runtime.noteSizeDivergence(sid, sizeDivergent)) {
        logWarn("turn", { sid, event: "size-divergence", est: tokenCount, host: realPromptTokens, ratio: Number((tokenCount / realPromptTokens).toFixed(2)), stable: hostUsageStable });
      }
      // Growth scale guard (issue #267, re-anchored in #455, hysteresis in #598):
      // the meter switches rulers when one ruler clearly overtakes the other
      // (hostFloor vs sentTokens, not raw staleness — a stale anchor whose adjusted
      // floor still dominates is not a switch, #325). A growth delta spanning that
      // switch is a false artifact, not real growth. Near-tied rulers jitter across
      // the equality line turn-to-turn; without the dead-band every micro-crossing
      // re-anchored the baselines and growth could never reach growthFloor (#598).
      // Zeroing the baselines (the original fix) re-armed the kernel's one-shot
      // first-sight-mass bypass on EVERY flip (it requires
      // lastNudgeShownTokens === 0 && baseline === 0) — flips happen twice per
      // compress cycle, so a sawtooth session kept treating the mass bypass as
      // available and re-fired emergency nudges forever (#452/#455). Re-anchor
      // existing references to the current tokenCount instead: growth since
      // reference resets to zero, cadence baselines stay meaningful on the new
      // ruler, and the mass bypass keeps its consumed state. Genuine cold starts
      // (references already 0) are untouched and keep their one-shot.
      if (runtime.noteTokenScale(sid, hostFloor, sentTokens)) {
        state.nudge.lastNudgeShownTokens = state.nudge.lastNudgeShownTokens > 0 ? tokenCount : 0;
        state.nudge.lastPerMessageNudgeTokens = state.nudge.lastPerMessageNudgeTokens > 0 ? tokenCount : 0;
        const reanchored: Record<number, number> = {};
        for (const [tier, shown] of Object.entries(state.nudge.lastShownByTier)) {
          if (shown > 0) reanchored[Number(tier)] = tokenCount;
        }
        state.nudge.lastShownByTier = reanchored;
        runtime.clearNudgeTokenStamps(sid);
        logInfo("growth-scale", { sid, event: "scale-flip-reanchor", estScaleWins: sentTokens >= hostFloor, predates, hostFloor, sentTokens, tokenCount });
      }
      debug.event("context-in", {
        sid,
        modelId,
        eventMsgs: event.messages?.length ?? 0,
        entries: entries.length,
        coreMsgs: coreMessages.length,
        tokenCount,
        sessionTokens: realUsage?.tokens ?? null,
        limit: config.modelContextLimit,
        blocksBefore: state.blocks.length,
        activeBefore: state.blocks.filter((b) => b.active).length,
      });

      const turn = runtime.core.processTurn({ messages: coreMessages, state, config, tokenCount });
      if (claudeFoldAnchorOn(runtime, ctx)) {
        const ranges = viableRanges(turn.nudge?.compressibleRanges ?? []);
        const active = turn.state.blocks.filter((b) => b.active);
        const blocks = active.map((b) => b.blockId).join(",");
        const prev = foldAnchorStart.get(sid);
        if (prev && prev.blocks !== blocks) {
          foldAnchorStart.set(sid, { ...prev, blocks });
        } else {
          const covered = active.flatMap((b) => b.effectiveMessageIds.map((id) => turn.state.messageRefs.byRaw[id] ?? ""));
          foldAnchorStart.set(sid, {
            early: earliestRef(ranges.map((r) => r.startRef)) ?? prev?.early,
            late: laterAnchorStart(ranges, covered) ?? prev?.late,
            blocks,
          });
        }
      }
      idle?.noteNudge(sid, turn.nudge);
      // Lean: emergency truncation must not cut the latest user message,
      // which compression already treats as protected.
      const userGuard = protectLatestUserMessage(coreMessages, turn.messages, config, tokenCount);
      if (userGuard.restoredId) {
        turn.messages = userGuard.messages;
        const overLimit = config.modelContextLimit > 0 && userGuard.remainingTokens > config.modelContextLimit;
        logWarn("overflow", { sid, event: "latest-user-kept", id: userGuard.restoredId, remaining: userGuard.remainingTokens, limit: config.modelContextLimit });
        if (runtime.noteLatestUserOverLimit(sid, overLimit) && ctx.hasUI) {
          ctx.ui.notify("[ACP] ⚠️ 最近一条用户消息太大，不截断它就放不进上下文。请用原生压缩或新会话，或拆小这条消息。", "warning");
        }
      } else {
        runtime.noteLatestUserOverLimit(sid, false);
      }

      if (turn.state.emergencyTruncateLatch?.length || userGuard.restoredId) {
        rememberEmergencyTruncation(coreMessages, turn.messages, turn.state);
      }
      await runtime.save(turn.state, ctx);

      // Issue #561: measure the EXACT view that just went out (turn.messages is
      // the pruned, summary-injected projection the provider receives) and
      // record it as next turn's recount source — this is what lets the probe
      // processTurn above stay on the resync-only path. Unusable when this turn
      // ran in the truncate band or replayed clips (both under-report the
      // pre-truncation ruler the kernel needs for its remaining budget).
      const truncateBand = config.modelContextLimit > 0 ? Math.floor(config.truncate.threshold * config.modelContextLimit) : Number.MAX_SAFE_INTEGER;
      runtime.noteSentViewCount(sid, {
        viewTokens: estimateTokens(turn.messages, collectCoveredMessageIds(turn.state), imageTokens) + fixedTokens,
        rawTokens: estimateTokens(coreMessages, collectCoveredMessageIds(turn.state), imageTokens) + fixedTokens,
        blockSig: blockSignature(turn.state),
        history: historyCanary(coreMessages),
        limit: config.modelContextLimit,
        usable: tokenCount < truncateBand && !turn.state.emergencyTruncateLatch?.length,
      });

      // [#464] Surface the kernel's end-game observability signals: they fire
      // every stuck turn inside the kernel, but before this were invisible —
      // exactly when compression can no longer save the session is the moment
      // the user must hear about. One log + one UI notice per episode.
      if (turn.terminalEscape) {
        if (runtime.noteTerminalEscape(sid, true)) {
          logWarn("overflow", {
            sid,
            event: "terminal-escape",
            stuckEvents: turn.terminalEscape.stuckEvents,
            usage: turn.terminalEscape.usage,
            tokens: turn.terminalEscape.tokenCount,
            limit: turn.terminalEscape.modelContextLimit,
          });
          if (ctx.hasUI) {
            ctx.ui.notify(`[ACP] ⚠️ ${turn.terminalEscape.message}`, "warning");
          }
        }
      } else {
        runtime.noteTerminalEscape(sid, false);
      }
      if (turn.truncationSkipped) {
        if (runtime.noteTruncationSkipped(sid, true)) {
          logWarn("overflow", { sid, event: "truncation-skipped", detail: turn.truncationSkipped });
        }
      } else {
        runtime.noteTruncationSkipped(sid, false);
      }

      logInfo("turn", {
        sid,
        model: (ctx.model as { id?: string } | undefined)?.id ?? null,
        inMsgs: coreMessages.length,
        outMsgs: turn.messages.length,
        tokens: tokenCount,
        pct: config.modelContextLimit > 0 ? Number(((tokenCount / config.modelContextLimit) * 100).toFixed(2)) : null,
        limit: config.modelContextLimit,
        ...(fullWindow !== config.modelContextLimit ? { fullWindow } : {}),
        nudge: turn.nudge?.shouldInject ? (turn.nudge.breakdown?.emergencyOverride === 1 ? "emergency" : "active") : "idle",
        nudgeReason: turn.nudge?.reason ?? null,
        blocks: turn.state.blocks.length,
        activeBlocks: turn.state.blocks.filter((b) => b.active).length,
        // #289: host-reported usage (Pi window scale) logged separately so
        // tokens/pct above stay on one scale; field order after activeBlocks
        // keeps the pre-existing [turn] layout stable for log consumers.
        hostTokens: realUsage?.tokens ?? null,
        hostPct: realUsage?.percent ?? null,
        ...(realUsage?.tokens && realPromptTokens === 0 ? { hostIgnored: "estimate" } : {}),
      });
      debug.event("processTurn", {
        modelId,
        outMsgs: turn.messages.length,
        summaryMsgs: turn.messages.filter((m) => m.id.startsWith("acp_summary")).length,
        prunedMsgs: coreMessages.length - turn.messages.length + turn.messages.filter((m) => m.id.startsWith("acp_summary")).length,
        nudgeShouldInject: turn.nudge?.shouldInject ?? false,
        nudgeReason: turn.nudge?.reason ?? null,
        nudgeVoice: turn.nudge ? renderNudgeText(turn.nudge, runtime.prompts, activeNudgeSections(runtime, ctx)).voice : null,
      nudgePct: turn.nudge ? Math.round(turn.nudge.contextUsage * 100) : null,
      nudgeTier: turn.nudge?.tier ?? null,
      nudgeCompressibleCount: turn.nudge?.compressibleRanges.length ?? 0,
      nudgeProtectedCount: turn.nudge?.protectedRanges?.length ?? 0,
      nothingToCompress: turn.nudge?.reason?.includes("nothing to compress") ?? false,
      blocksAfter: turn.state.blocks.length,
      activeAfter: turn.state.blocks.filter((b) => b.active).length,
    });

    // Phase 1: persisted-history rewrites, before ANY synthetic user message.
    const reasoningDrop = runtime.reasoningDropFor(ctx);
    const history = prepareHistoryForSend({
      messages: turn.messages, blocks: turn.state.blocks, entries, reasoningDrop,
      degenerationGuard: runtime.adapter.degenerationGuard,
    });
    let rebuilt = history.messages;
    if (history.droppedThinkingChars > 0) {
      debug.event("reasoning-drop", { sid, droppedChars: history.droppedThinkingChars, drop: reasoningDrop.drop, threshold: reasoningDrop.threshold });
    }
    if (history.collapsedMessages > 0) {
      logWarn("degeneration", { sid, event: "runs-collapsed", msgs: history.collapsedMessages, maxRun: history.maxCollapsedRun, minRun: history.minRun });
      debug.event("degeneration-collapsed", { sid, msgs: history.collapsedMessages, maxRun: history.maxCollapsedRun });
    }
    if (history.recoveryRun) {
      const top = history.recoveryRun;
      logInfo("degeneration", { sid, event: "recovery-notice", maxRun: top.count });
      if (ctx.hasUI && runtime.noteDegenerationNotice(sid, `${top.count}:${top.char.codePointAt(0)}`)) {
        ctx.ui.notify(`[ACP] previous turn ended in degenerate generation (${top.count}× repeat) — the repeated segment was truncated above and a recovery notice injected.`);
      }
    }
    // Phase 2: transient notices/nudges. Keep outcome/cadence/UI effects here,
    // after round-closure detection and before host restoration/sanitization.
    const debugOn = debug.enabled;

    const turnKey = lastTurnBoundaryId(entries) ?? sid;

    // Compress-outcome tracking feeds ONLY the nudge circuit breaker below:
    // failed/no-op attempts are counted (capped at MAX_COMPRESS_ATTEMPTS per
    // user turn) to stop re-injecting the nudge at a model that keeps failing
    // compress. The failed toolResult itself already persists in the session
    // log with the full error text — the model sees it and can self-correct —
    // so NO transient retry prompt is injected (transient re-injection per
    // LLM call caused the #223 infinite-append loop). Only outcomes from the
    // CURRENT user turn are considered; processed BEFORE the nudge block so
    // the cap suppression sees the newest outcome (a success on this fire
    // must lift the cap on this same fire).
    const compressOutcomes = collectCompressOutcomes(entries, lastTurnBoundaryIndex(entries));
    const outcome = compressOutcomes.length > 0 ? runtime.noteCompressOutcomes(sid, turnKey, compressOutcomes) : null;

    // Growth-aware re-inject bookkeeping (issue #269) runs on EVERY context
    // event, not only when the kernel wants to inject: the drop re-anchor
    // must advance even on idle events (post-compress collapse), or the
    // baseline would keep pointing at the pre-compress peak and suppress the
    // next pressure nudge straight into the emergency band.
    // Floor mirrors the kernel's decideNudge cadence inputs (config carries
    // kernel defaults via defaultConfig, so unset fields are the kernel's own):
    //   nudgeGrowthTokens = min(growthCap, max(growthFloor, limit × growthRatio))
    //   floor = max(minGrowthFloor, minGrowthRatio × nudgeGrowthTokens)
    const adaptiveGrowth =
      !config.modelContextLimit || config.modelContextLimit <= 0
        ? config.nudge.growthFloor
        : Math.min(
            config.nudge.growthCap,
            Math.max(config.nudge.growthFloor, Math.round(config.modelContextLimit * config.nudge.growthRatio)),
          );
    const reInjectFloor = Math.max(config.nudge.minGrowthFloor, config.nudge.minGrowthRatio * adaptiveGrowth);
    let shownAt = runtime.nudgeShownTokensFor(sid, turnKey);
    if (shownAt !== undefined && tokenCount < shownAt - adaptiveGrowth) {
      // Mirror the kernel's drop re-anchor (nudgeNode): after a successful
      // compress the meter collapses; growth since the last shown must
      // restart from the new baseline, not from the old peak.
      logInfo("nudge", { sid: ctx.sessionManager.getSessionId(), event: "drop-reanchor", turnKey, from: shownAt, to: tokenCount });
      shownAt = tokenCount;
      runtime.markNudgeShown(sid, turnKey, tokenCount);
    }

    let nudgeInjected = false;
    if (turn.nudge?.shouldInject) {
      // Two independent channels for the nudge:
      //  1. CONTEXT injection (always on): the nudge is appended to the
      //     messages returned to the LLM so the model sees it and compresses.
      //     This is a per-turn append — the next context event rebuilds the
      //     array from scratch, so it does NOT permanently pollute context.
      //  2. TERMINAL echo (debug only): when debug is on, also print the exact
      //     text via ctx.ui.notify so the user can observe what is being
      //     injected while debugging. The model never sees terminal output.
      // Emergency nudges (usage >= 95%) bypass the per-turn dedup so the
      // overflow warning always reaches the model. Other nudges inject at most
      // once per turn: pi fires the context event multiple times per assistant
      // reply (streaming/tool loop), and without this gate the same nudge
      // would be appended on every event. Exception (issue #269): once the
      // context has GROWN by a full growth floor since the last actual
      // injection, the nudge is allowed to re-inject within the same turn — a
      // model that ignored the earlier nudge gets a fresh reminder on the new
      // growth instead of being driven into the emergency band first. The
      // floor mirrors the kernel's own anti-thrashing cadence (decideNudge:
      // growthFloor = max(minGrowthFloor, minGrowthRatio × nudgeGrowthTokens),
      // nudgeGrowthTokens = resolveAdaptiveGrowth — acp-kernel), so the
      // re-inject never fires more eagerly than the kernel's growth-branch
      // cadence and merely extends it to the pressure branch (75%+), which the
      // kernel re-decides on every event by design.
      const emergency = turn.nudge.breakdown?.emergencyOverride === 1;
      // Recommend only ranges the model can actually compress: a tiny
      // fragmented range in the list makes batched attempts fail atomically
      // (kernel validates the whole batch). See viableRanges in acp-kernel.
      turn.nudge.compressibleRanges = viableRanges(turn.nudge.compressibleRanges);
      // Retry-cap circuit breaker (issue #6): emergency nudges re-inject on
      // every LLM call, so a model answering each one with a failed/no-op
      // compress call loops forever (each attempt adds protected tokens and
      // keeps usage pinned at emergency). Once this turn burned
      // MAX_COMPRESS_ATTEMPTS attempts, stop re-injecting the nudge — the
      // kernel's emergency truncation still shrinks context mechanically.
      const retryCapped = runtime.compressRetryCappedFor(sid, turnKey);
      const reInjectReady = shownAt === undefined || tokenCount - shownAt >= reInjectFloor;
      const alreadyShown = retryCapped || (!emergency && runtime.nudgeShownFor(sid, turnKey) && !reInjectReady);
      if (!alreadyShown) {
        const prompts = nudgePrompts(runtime);
        rebuilt.push(nudgeMessage(turn.nudge, turn.state.blocks.filter((b) => b.active), prompts, activeNudgeSections(runtime, ctx)));
        nudgeInjected = true;
        const rendered = renderNudgeText(turn.nudge, prompts, activeNudgeSections(runtime, ctx));
        const top = [...turn.nudge.compressibleRanges].sort((a, b) => b.tokens - a.tokens)[0];
        const example = top ? `\n\nExample: compress({ content: [{ startId: "${top.startRef}", endId: "${top.endRef}", summary: "..." }] })` : "";
        if (emergency) {
          logWarn("nudge", { sid: ctx.sessionManager.getSessionId(), event: "emergency-inject", pct: Math.round(turn.nudge.contextUsage * 100), voice: rendered.voice, compressible: turn.nudge.compressibleRanges.length });
        }
        if (debugOn && ctx.hasUI) {
          ctx.ui.notify(`[ACP nudge → context]${emergency ? " [EMERGENCY]" : ""}\n${rendered.text}${example}`);
        }
        if (!emergency) runtime.markNudgeShown(sid, turnKey, tokenCount);
        debug.event("nudge-injected", { sid: ctx.sessionManager.getSessionId(), voice: rendered.voice, channels: ["context", debugOn ? "terminal" : null].filter(Boolean), emergency, turnKey, reInject: shownAt !== undefined, text: rendered.text + example });
        // issue #326: persist a compact display-only record so the injection
        // survives restarts (TUI scrollback + session file). One per user turn:
        // emergency nudges re-inject on every LLM call and must not flood the
        // session file; type:"custom" entries are never projected into the
        // sent view, so model context stays clean.
        if (typeof pi.appendEntry === "function" && !runtime.nudgeRecordedFor(sid, turnKey)) {
          try {
            pi.appendEntry(ACP_NUDGE_CUSTOM_TYPE, { text: formatNudgeRecord(turn.nudge, emergency) });
            runtime.markNudgeRecorded(sid, turnKey);
          } catch (e) {
            logWarn("nudge", { sid: ctx.sessionManager.getSessionId(), event: "persist-failed", error: e instanceof Error ? e.message : String(e) });
          }
        }
      } else {
        debug.event("nudge-suppressed", { sid: ctx.sessionManager.getSessionId(), turnKey, reason: turn.nudge.reason, shownAt: shownAt ?? null, tokenCount, adaptiveGrowth, reInjectFloor });
      }
    }

    // Lean idle check (src/idle-compact.ts): show the nudge once, even below
    // the usual thresholds; the model decides whether to compress.
    if (idle?.takeForcedNudge(sid) && !nudgeInjected && turn.nudge) {
      const ranges = viableRanges(turn.nudge.compressibleRanges);
      if (ranges.length > 0) {
        const forced = { ...turn.nudge, compressibleRanges: ranges };
        rebuilt.push(nudgeMessage(forced, turn.state.blocks.filter((b) => b.active), nudgePrompts(runtime), activeNudgeSections(runtime, ctx)));
        logInfo("idle-compact", { sid, event: "nudge-injected", ranges: ranges.length });
      }
    }

    if (outcome !== null && outcome.cappedNow) {
      logWarn("nudge", { sid, event: "compress-retry-capped", failures: outcome.count });
      debug.event("compress-retry-capped", { sid, turnKey, failures: outcome.count });
      if (ctx.hasUI) {
        ctx.ui.notify(`[ACP] compress failed ${outcome.count}× this turn — nudge paused until the next user message (emergency truncation still active).`);
      }
    }

    // Phase 3: host restoration and FINAL tool-pair sanitization.
    const outbound = finalizeOutboundMessages({
      messages: rebuilt, liveMessages: event.messages,
      liveTail: liveOnlyTailCached(sid, entries, event.messages),
      hasCompression: turn.state.blocks.length > 0,
    });
    rebuilt = outbound.messages;
    if (outbound.appendedTail > 0) {
      logInfo("live-only-tail", { sid, event: "appended", tail: outbound.appendedTail, outMsgs: rebuilt.length });
    }
    if (outbound.carriedSystems > 0) {
      logInfo("system-passthrough", { sid, event: "carried", systems: outbound.carriedSystems, outMsgs: rebuilt.length });
    }
    if (outbound.droppedResults.length > 0) {
      logWarn("tool-pair-sanitize", { sid, event: "dropped-orphan-results", count: outbound.droppedResults.length, droppedResults: outbound.droppedResults });
    }


    // Always return the transformed array: every message needs its [mNNNNN] ref
    // tag applied, so there is no meaningful "no change" case to short-circuit.
    // Capture the provider-bound prefix for the `session` summary model (#241).
    runtime.setLastSentMessages(sid, rebuilt);
    debug.event("context-out", { outMsgs: rebuilt.length, injected: turn.nudge?.shouldInject ?? false, emergency: turn.nudge?.breakdown?.emergencyOverride === 1 });
    return { messages: rebuilt };
    } catch (e) {
      logThrow("context", e, { sid, phase: "transform" });
      throw e;
    } finally {
      release();
    }
  });
}

let lastPackPromptGateKeys: string | null = null;
let lastIgnoredPromptKeys = "";

function wireSystemPrompt(pi: ExtensionAPI, runtime: AcpRuntime): void {
  pi.on("before_agent_start", (event, ctx) => {
    // Stood down for the proxy: don't inject the ACP system prompt.
    if (runtime.refused) return;
    const m = ctx?.model as { provider?: string; id?: string } | undefined;
    const cwd = ctx?.cwd ?? process.cwd();
    const requested = resolvePackName(runtime.adapter, m?.provider, m?.id);
    const activePack = resolveActivePack(runtime.adapter, cwd, m?.provider, m?.id);
    const merged = mergeSurface(activePack, runtime.adapter);
    // Audit stamp (#431 forensics): record the effective pack for this
    // session; persisted into the sidecar on the next state save.
    try {
      const sid = ctx?.sessionManager?.getSessionId();
      if (sid) runtime.store.setActivePack(ctx?.sessionManager?.getSessionFile?.(), sid, surfaceMetaOf(activePack, requested).pack);
    } catch {
      // best-effort — status reporting never depends on the stamp
    }
    // Unconditional: switching to a model/pack without prompt overrides must
    // reset the rules to kernel defaults, not keep the previous pack's.
    try {
      runtime.setPrompts(resolvePrompts(merged.prompts, { acknowledgeRisk: runtime.adapter.acknowledgePromptsRisk === true }));
    } catch (e) {
      const keys = Object.keys(merged.prompts).sort().join(",");
      if (keys !== lastPackPromptGateKeys) {
        lastPackPromptGateKeys = keys;
        logWarn("config", { event: "pack-prompts-gated", keys, error: e instanceof Error ? e.message : String(e) });
      }
      runtime.setPrompts(defaultPrompts);
    }
    if (runtime.adapter.externalSystemPrompt) {
      const ignored = [
        // Only keys the user wrote: built-in packs (lean) ship promptSections
        // of their own, and warning about those would fire on every start.
        ...Object.keys(runtime.adapter.promptSections ?? {}).map((k) => `promptSections.${k}`),
      ].sort();
      const key = ignored.join(",");
      if (ignored.length > 0 && key !== lastIgnoredPromptKeys) {
        const message = `ACP: ${ignored.join(", ")} ignored — this build replaces the ACP system prompt. Use prompts (with acknowledgePromptsRisk) to change compression rules.`;
        logWarn("config", { event: "prompt-config-ignored", keys: key });
        if (ctx?.hasUI) ctx.ui.notify(message, "warning");
      }
      lastIgnoredPromptKeys = key;
    }
    const prompt = buildAcpSystemPrompt(runtime.prompts, merged.promptSections);
    return { systemPrompt: `${event.systemPrompt}\n\n${prompt}` };
  });
}

// With a registry summary model the caller only picks ranges: the full
// summary-writing rules go to that model (buildSummarizeSystemPrompt), not into
// every nudge. `session` mode keeps them — its summary call reuses this prefix.
const DEDICATED_CALLER_RULES = `HOW TO COMPRESS (dedicated summary model active)
A separate model reads the original messages of each range and writes the real summary; your job is choosing ranges.
- Pick consumed content: finished tool outputs, dead ends, resolved threads, completed phases. Leave active work and anything the next step needs.
- Prefer ranges of uncompressed messages. Fold existing blocks into a new range only to merge closely related ones; it rewrites their summaries again.
- summary: a 1-2 sentence fallback naming what was done or examined in the range, why, and the outcome with its decisive values (e.g. "Read session X's log to check Y; found Z in 3 of 5 runs"). The summary model also reads it to understand the range's purpose; it is used as the summary only if that model fails. Do not write a detailed summary.
- Give each range a short topic. Do not decompress a block you just created.`;

function nudgePrompts(runtime: AcpRuntime): Prompts {
  const ref = runtime.getCompressionModelRef();
  return ref && ref !== SESSION_MODEL_REF ? { ...runtime.prompts, howToCompressRules: DEDICATED_CALLER_RULES } : runtime.prompts;
}

function activeNudgeSections(runtime: AcpRuntime, ctx?: ExtensionContext): NudgeSectionsConfig {
  const m = ctx?.model as { provider?: string; id?: string } | undefined;
  const cwd = ctx?.cwd ?? process.cwd();
  const pack = resolveActivePack(runtime.adapter, cwd, m?.provider, m?.id);
  return mergeSurface(pack, runtime.adapter).nudgeSections;
}

// Context-overflow self-heal: when the model API rejects a request because the
// context is too large (a context-overflow 400), learn the real window (if the
// error states it) and arm an emergency for the next turn. The `context` handler
// (wireContextTransform) reads the learned window + armed flag via
// runtime.overflowFor(sid). Design: src/overflow-selfheal.ts.
//
// Unlike throttle-retry we do NOT rewrite the error or ask pi to retry: the
// overflow is real, and re-sending the same context would overflow again. The
// error surfaces; the next turn self-heals.
function wireOverflowSelfHeal(pi: ExtensionAPI, runtime: AcpRuntime): void {
  pi.on("message_end", (event, ctx) => {
    const msg = event.message;
    if (msg.role !== "assistant") return;
    const sid = ctx.sessionManager.getSessionId();
    const ov = runtime.overflowFor(sid);
    if (msg.stopReason !== "error") {
      // Successful assistant turn: the request loop is unwedged, so the
      // consecutive no-body-4xx count (possible-overflow path below)
      // restarts from zero.
      ov.noteSuccess();
      return;
    }
    // Haystack = errorMessage + error content: some relays put the upstream
    // error body in the streamed content and leave errorMessage generic
    // ("Provider finish_reason: error_finish") — errorMessage alone would miss
    // them. (Same haystack approach as isThrottleError.)
    const haystack = `${msg.errorMessage ?? ""}\n${extractText(msg.content)}`;
    const info = inspectOverflowMessage(haystack);
    const modelId = (ctx.model as { id?: string } | undefined)?.id ?? "default";
    if (info.isOverflow) {
      if (info.window) ov.setLearnedWindow(modelId, info.window);
      ov.armed = true;
      logWarn("overflow-selfheal", { sid, modelId, event: "detected", window: info.window ?? null, message: info.message.slice(0, 200) });
      if (ctx.hasUI) ctx.ui.notify(`[ACP] context overflow detected${info.window ? ` (window ${info.window})` : ""} — forcing emergency compression next turn`);
      return;
    }
    // Possible overflow: pi's bodyless "4xx ... (no body)" (incident
    // 2026-08-23: a huge bash tool result pushed every request past sglang's
    // input+max_tokens cap; each retry returned "400 status code (no body)"
    // forever and the text-marker path above never matched, so the emergency
    // never fired and the session dead-looped). The text is ambiguous — the
    // same 4xx comes back for invalid models / malformed requests (see
    // messages.ts) — so arm only with corroboration: sent-view >= 50% of the
    // effective limit, or the >=2nd consecutive no-body since the last
    // successful turn. Unlike the path above no window can be parsed from a
    // bodyless error, so none is learned: the armed emergency uses the
    // already-resolved effective limit (wireContextTransform).
    if (!isNoBody4xxError(haystack)) return;
    const decision = ov.onNoBody4xx();
    if (!decision.arm) return;
    ov.armed = true;
    logWarn("overflow-selfheal", { sid, modelId, event: "no-body-arm", consecutive: decision.consecutive, ratio: decision.ratio, message: haystack.slice(0, 200) });
    if (ctx.hasUI) ctx.ui.notify(`[ACP] possible context overflow (4xx no-body error, ${decision.consecutive} consecutive) — forcing emergency compression next turn`);
  });
}

// Bedrock per-minute token-throttle auto-retry (hybrid design):
//  1. message_end (sync, no sleep): when a finalized assistant message is a
//     provider throttle error, rewrite its errorMessage to a pi-retryable
//     form. Pi's native post-run classifier then re-runs the same turn via
//     agent.continue() (error message removed from LLM state, native TUI
//     indicator) within its own in-memory budget (default 3).
//  2. agent_settled: if the run still ended on a rewritten throttle error and
//     the ACP episode budget remains, ACP sleeps its own progressive delay
//     (60s exponential base, capped) then pi.sendUserMessage(kick) to resume
//     the task — covering attempts Pi's in-memory budget refuses.
//     agent_settled fires in _runAgentPrompt's finally (after all of pi's
//     retry/compaction/continue decisions) with the agent idle, so the sleep
//     blocks nothing; ctx.signal is undefined there, so ACP keeps its own
//     AbortController. Any non-kick user input cancels the pending kick
//     (input event, source !== "extension"); the throttled error stays in
//     context and the system-prompt line guides the model to resume.
function wireThrottleRetry(pi: ExtensionAPI, runtime: AcpRuntime): void {
  pi.on("message_end", (event, ctx) => {
    const th = runtime.throttleFor(ctx.sessionManager.getSessionId());
    const msg = event.message;
    if (msg.role === "user") {
      th.onUserMessage(isKickMessage(msg));
      return;
    }
    if (msg.role !== "assistant") return;
    if (msg.stopReason !== "error") {
      th.onProgress();
      return;
    }
    if (!isThrottleError(msg)) {
      th.onNonThrottleError();
      return;
    }
    const cfg = resolveThrottleRetry(runtime.adapter.throttleRetry);
    if (!cfg.enabled) {
      th.onNonThrottleError();
      return;
    }
    const decision = th.onThrottleError(cfg.maxRetries);
    if (decision === "exhausted") {
      logWarn("throttle-retry", { sid: ctx.sessionManager.getSessionId(), event: "budget-exhausted", max: cfg.maxRetries });
      if (ctx.hasUI) ctx.ui.notify(`[ACP] provider throttled — retry budget exhausted (${cfg.maxRetries}); surfacing error`);
      return;
    }
    logInfo("throttle-retry", { sid: ctx.sessionManager.getSessionId(), event: "rewrite", attempt: th.state.attempts, max: cfg.maxRetries, path: "native" });
    if (ctx.hasUI) ctx.ui.notify(`[ACP] provider throttled — retry ${th.state.attempts}/${cfg.maxRetries} (fast probe)`);
    return { message: { ...msg, errorMessage: THROTTLE_RETRY_ERROR_MESSAGE } };
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const th = runtime.throttleFor(ctx.sessionManager.getSessionId());
    const cfg = resolveThrottleRetry(runtime.adapter.throttleRetry);
    if (!cfg.enabled || !th.readyToKick(cfg.maxRetries)) return;
    const kickNumber = th.state.kicks + 1;
    const delayMs = throttleDelayMs(kickNumber, cfg);
    th.onKickStarted();
    const sid = ctx.sessionManager.getSessionId();
    logInfo("throttle-retry", { sid, event: "kick-sleep", kickNumber, delayMs });
    if (ctx.hasUI) ctx.ui.notify(`[ACP] provider throttled — waiting ${Math.round(delayMs / 1000)}s before retry ${th.state.attempts + 1}/${cfg.maxRetries}`);
    const result = await abortableSleep(delayMs, th.sleepController().signal);
    if (result === "aborted") {
      th.onKickCancelled();
      logInfo("throttle-retry", { sid, event: "kick-cancelled", kickNumber });
      if (ctx.hasUI) ctx.ui.notify("[ACP] throttle retry cancelled (user input received)");
      return;
    }
    if (!th.readyToKick(cfg.maxRetries)) return;
    pi.sendUserMessage(THROTTLE_KICK_TEXT);
    logInfo("throttle-retry", { sid, event: "kick-sent", kickNumber, attempt: th.state.attempts + 1, max: cfg.maxRetries });
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension") runtime.throttleFor(ctx.sessionManager.getSessionId()).cancelSleep();
  });
}



// Compress toolResults from the CURRENT user turn only — the raw material for
// the nudge circuit breaker above. Scoping matters: feeding the whole session
// would keep an old failure counting against the current turn's budget
// forever (review finding on 7ddd2c6).
function collectCompressOutcomes(entries: Array<{ type: string; id: string; message?: AgentMessage }>, startIndex: number): Array<{ toolCallId: string; isError: boolean; success: boolean; noop: boolean; text: string }> {
  const out: Array<{ toolCallId: string; isError: boolean; success: boolean; noop: boolean; text: string }> = [];
  for (let i = Math.max(startIndex, -1) + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.type !== "message" || !entry.message) continue;
    const m = entry.message as { role?: string; toolName?: string; toolCallId?: string; isError?: boolean; content?: unknown };
    if (m.role !== "toolResult" || m.toolName !== "compress" || !m.toolCallId) continue;
    const text = extractText(m.content);
    out.push({ toolCallId: m.toolCallId, isError: m.isError === true, success: m.isError !== true && isCompressSuccessText(text), noop: m.isError !== true && isCompressNoopText(text), text });
  }
  return out;
}

function nudgeMessage(nudge: NudgeDecision, blocks: CompressionBlock[], prompts: Prompts, sections?: NudgeSectionsConfig): AgentMessage {
  const rendered = renderNudgeText(nudge, prompts, sections);
  const lines = [rendered.text];

  if (blocks.length > 0) {
    const totalSummary = blocks.reduce((s, b) => s + Math.ceil((b.summary || "").length / 4), 0);
    const totalCompressed = blocks.reduce((s, b) => s + (b.compressedTokens || 0), 0);
    const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : `${n}`);
    const tierCounts: Record<number, number> = {};
    for (const b of blocks) {
      const t = b.tier ?? 1;
      tierCounts[t] = (tierCounts[t] || 0) + 1;
    }
    const tierStr = Object.keys(tierCounts).map(Number).sort().map((t) => `T${t}:${tierCounts[t]}`).join(" ");
    const ids = blocks.slice(0, 10).map((b) => b.blockId).join(", ");
    const extra = blocks.length > 10 ? ` (+${blocks.length - 10} more)` : "";
    lines.push("");
    lines.push(`Compressed blocks: ${blocks.length} active (${tierStr}) — ${fmt(totalSummary)} summary, ${fmt(totalCompressed)} original compressed. Blocks: ${ids}${extra}.`);
  }

  return {
    role: "user",
    content: [{ type: "text", text: lines.join("\n") }],
    timestamp: Date.now(),
  } as AgentMessage;
}

// issue #326: render persisted nudge records in the TUI. Without a registered
// renderer pi silently drops custom entries on both live append and session
// rebuild, so this is required for the records to be visible at all.
function wireNudgeRecords(pi: ExtensionAPI): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer<AcpNudgeRecord>(ACP_NUDGE_CUSTOM_TYPE, (entry, _options, theme) => {
    const text = entry.data?.text;
    if (!text) return undefined;
    const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
    box.addChild(new Text(theme.fg("dim", text), 0, 0));
    return box;
  });
}

// Compact one-line twin of nudgeMessage() for the persisted session entry
// (issue #326): auditability only — the full multi-line nudge deliberately
// stays out of the session file.
export function formatNudgeRecord(nudge: NudgeDecision, emergency: boolean): string {
  const pct = Math.round(nudge.contextUsage * 100);
  const tier = `T${nudge.tier ?? 1}`;
  const top = [...nudge.compressibleRanges].sort((a, b) => b.tokens - a.tokens)[0];
  const range = top ? ` · top range ${top.startRef}–${top.endRef}` : "";
  return `[ACP nudge]${emergency ? " EMERGENCY" : ""} ${pct}% · ${tier}${range}`;
}
