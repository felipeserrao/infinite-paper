import type { App } from "obsidian";

/**
 * Smoothness experiments: each switch copies one thing tldraw does differently.
 * EXP_DEFAULTS is what everyone gets (picked on the iPad, 2026-12-27: switches 1, 2, 3, 5, 8, 9 on).
 * Changing them is a developer-mode tool: saved per device and vault (Obsidian's local storage), and used only
 * while developer mode is on, so turning it off goes back to the defaults.
 */
export interface Exp {
	/** finished ink re-rendered as vectors at exact screen resolution once the camera is still */
	crisp: boolean;
	/** draw the live stroke once per frame instead of on every pen event */
	rafBatch: boolean;
	/** cap live drawing at ~60 fps (tldraw's fpsThrottle) */
	fps60: boolean;
	/** live canvas in low-latency ("desynchronized") mode — our current default */
	desync: boolean;
	/** tldraw point filter: merge points < 1 screen px apart, round to 0.01, strip start/end points within size/3 */
	tlFilter: boolean;
	/** draw strokes as a smoothed centerline with a round pen, instead of a filled outline */
	centerline: boolean;
	/** use only the main pen event, not getCoalescedEvents() extra samples (tldraw does this on iOS) */
	noCoalesced: boolean;
	/** centerline only: tldraw's own point smoothing (its copy of freehand) — repeats the last point so the line
	 *  catches up to the pen, and skips only the first few points; instead of the perfect-freehand package's */
	tlPoints: boolean;
	/** centerline only: tldraw's curve shape — each curve's control point mirrors the previous one (SVG "T") */
	tlCurve: boolean;
	/** streamline (how much the ink trails the pen); tldraw uses 0.64 for finished solid strokes (0.62 is its pen-pressure variant) */
	streamline: number;
}

export const EXP_DEFAULTS: Exp = { crisp: true, rafBatch: true, fps60: false, desync: true, tlFilter: false, centerline: true, noCoalesced: false, tlPoints: true, tlCurve: true, streamline: 0.62 };
export const EXP_TLDRAW: Partial<Exp> = { crisp: true, rafBatch: true, fps60: true, desync: false, tlFilter: true, centerline: true, noCoalesced: true, tlPoints: true, tlCurve: true, streamline: 0.64 };

const KEY = "infinite-paper-exp";

export const exp: Exp = { ...EXP_DEFAULTS };

/** plugin load: the saved switches in developer mode, otherwise the defaults */
export function loadExp(app: App, devMode: boolean) {
	if (!devMode) return;
	const saved: unknown = app.loadLocalStorage(KEY);
	if (saved && typeof saved === "object") Object.assign(exp, EXP_DEFAULTS, saved as Partial<Exp>);
}

export function saveExp(app: App) { app.saveLocalStorage(KEY, { ...exp }); }

export function expLabel() {
	const on: string[] = [];
	if (exp.crisp) on.push("crisp");
	if (exp.rafBatch || exp.fps60) on.push(exp.fps60 ? "60fps" : "per-frame");
	if (!exp.desync) on.push("sync-canvas");
	if (exp.tlFilter) on.push("tl-filter");
	if (exp.centerline) on.push("centerline");
	if (exp.noCoalesced) on.push("no-coalesced");
	if (exp.tlPoints) on.push("tl-points");
	if (exp.tlCurve) on.push("tl-curve");
	if (exp.streamline !== 0.62) on.push("streamline " + exp.streamline);
	return on.length ? on.join(" ") : "baseline";
}
