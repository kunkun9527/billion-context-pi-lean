export type FoldAnchorSetting = boolean | "tool-output";
export type FoldAnchorMode = "text" | "tool-output";
/** Anchor mode, or undefined when off: the anchor applies only when not
 *  disabled in config AND the live model is a Claude model on a `*responses`
 *  API (the wire format handled here). Any value other than false or
 *  "tool-output" means the default text-part anchor. */
export declare function claudeFoldAnchorMode(setting: FoldAnchorSetting | undefined, model: {
    api?: string;
    id?: string;
} | undefined): FoldAnchorMode | undefined;
/** First compressible ref past every message the active blocks actually
 *  cover (`coveredRefs`: refs of their effectiveMessageIds; a block's endRef
 *  is the requested boundary, which the fold may not reach). A kernel range
 *  can start before the frontier and run past it (it steps over blocks), so
 *  the answer may be a ref inside a range rather than a range start; the
 *  anchor only compares ref numbers. undefined when nothing lies past it. */
export declare function laterAnchorStart(ranges: Array<{
    startRef: string;
    endRef: string;
}>, coveredRefs: Iterable<string>): string | undefined;
/** Earliest ref by numeric order (refs may outgrow 5 digits). */
export declare function earliestRef(refs: string[]): string | undefined;
export interface FoldAnchorOutcome {
    body?: unknown;
    /** Index of the anchored input item, when one was marked. */
    index?: number;
    reason?: string;
}
/** Mark the last text part (or, in "tool-output" mode, tool output) that precedes `startRef` (the earliest compressible
 *  message, or the previous one when none remains; it may already be folded
 *  away — the scan compares ref numbers, so it need not appear in the body).
 *  Conservative: the anchor sits at or before the last tagged item
 *  whose ref is below `startRef`, so untagged assistant items belonging to the
 *  range can never be anchored. Pure: returns a shallow-copied body. */
export declare function applyFoldAnchor(body: unknown, startRef: string | undefined, mode?: FoldAnchorMode): FoldAnchorOutcome;
