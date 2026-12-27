// The menu as data: which buttons exist, where each one sits, and the ready-made layouts.
// The view (view.ts) knows what each button does; this file only knows names and places.

/** where a button can sit: the tool block, the small actions row, or the More menu. Anything not listed is hidden. */
export type Zone = "tools" | "actions" | "more";
export const ZONES: Zone[] = ["tools", "actions", "more"];
export interface ToolbarLayout { tools: string[]; actions: string[]; more: string[] }

/** the screen edge the tool block sits on */
export type ToolbarPosition = "right" | "left" | "top" | "bottom";
export const POSITIONS: ToolbarPosition[] = ["left", "right", "top", "bottom"];

export type PresetId = "paper" | "classic" | "minimal";

/** a paired button (two modes, tap again to switch) and the separate buttons it can be split into */
export const PAIRS: Record<string, string[]> = {
	pen: ["pen-solo", "eraser"],
	lasso: ["lasso-solo", "box"],
	color: ["black", "red"],
	size: ["size-s", "size-m"],
	shape: ["rect", "arrow", "line"],
};
const SINGLES = ["text", "hand", "undo", "redo", "paste", "pageline", "link", "picture", "touch"];
/** every button, in the order the "hidden" list shows them */
export const ALL_ITEMS: string[] = Object.entries(PAIRS).reduce<string[]>((all, [pair, solos]) => [...all, pair, ...solos], []).concat(SINGLES);

/** the paired button a separate button belongs to */
export function pairOf(id: string): string | null {
	for (const [pair, solos] of Object.entries(PAIRS)) if (solos.includes(id)) return pair;
	return null;
}

export const PRESETS: Record<PresetId, { name: string; desc: string; layout: ToolbarLayout; pins: string[] }> = {
	paper: {
		name: "Infinite Paper",
		desc: "Few buttons, each holding two tools: tap a button again to switch.",
		layout: {
			tools: ["pen", "lasso", "color", "size", "shape", "text"],
			actions: ["hand", "undo", "paste", "pageline"],
			more: ["redo", "link", "picture", "touch"],
		},
		pins: ["pen", "lasso"],
	},
	classic: {
		name: "Classic",
		desc: "One button per tool, as in most drawing apps.",
		layout: {
			tools: ["pen-solo", "eraser", "lasso-solo", "box", "black", "red", "size-s", "size-m", "rect", "arrow", "line", "text"],
			actions: ["hand", "undo", "redo", "paste"],
			more: ["pageline", "link", "picture", "touch"],
		},
		pins: ["pen-solo", "eraser", "lasso-solo"],
	},
	minimal: {
		name: "Minimal",
		desc: "Pen, eraser, lasso and undo. Everything else is in the More menu.",
		layout: {
			tools: ["pen-solo", "eraser", "lasso-solo"],
			actions: ["undo"],
			more: ["redo", "black", "red", "size-s", "size-m", "rect", "arrow", "line", "text", "hand", "paste", "pageline", "link", "picture", "touch"],
		},
		pins: ["pen-solo", "eraser"],
	},
};

export function isPreset(v: unknown): v is PresetId { return typeof v === "string" && v in PRESETS; }

export function cloneLayout(l: ToolbarLayout): ToolbarLayout { return { tools: [...l.tools], actions: [...l.actions], more: [...l.more] }; }

/**
 * A layout that is safe to draw, whatever was saved: unknown buttons dropped, each button once,
 * a paired button never next to its own separate buttons, and no paired buttons in the More menu
 * (a menu line can't be "tapped again", so a pair is listed there as its separate buttons).
 */
export function normalizeLayout(raw: Partial<ToolbarLayout> | null | undefined): ToolbarLayout {
	const out: ToolbarLayout = { tools: [], actions: [], more: [] };
	const seen = new Set<string>();
	const add = (zone: Zone, id: string) => {
		if (!ALL_ITEMS.includes(id) || seen.has(id)) return;
		const pair = pairOf(id);
		if (pair && seen.has(pair)) return; // its paired button is already placed
		if (PAIRS[id]?.some((s) => seen.has(s))) return; // one of its separate buttons is already placed
		seen.add(id);
		out[zone].push(id);
	};
	for (const zone of ZONES) {
		const list = Array.isArray(raw?.[zone]) ? raw[zone] : [];
		for (const id of list) {
			if (zone === "more" && PAIRS[id]) for (const s of PAIRS[id]) add(zone, s);
			else add(zone, id);
		}
	}
	return out;
}

/** buttons the layout doesn't show: a pair with nothing placed counts as one (paired) button */
export function hiddenItems(l: ToolbarLayout): string[] {
	const placed = new Set([...l.tools, ...l.actions, ...l.more]);
	const out: string[] = [];
	for (const [pair, solos] of Object.entries(PAIRS)) {
		if (placed.has(pair)) continue;
		if (solos.some((s) => placed.has(s))) out.push(...solos.filter((s) => !placed.has(s)));
		else out.push(pair);
	}
	out.push(...SINGLES.filter((s) => !placed.has(s)));
	return out;
}

/** which zone a button is in, or null when hidden */
export function zoneOf(l: ToolbarLayout, id: string): Zone | null {
	return ZONES.find((z) => l[z].includes(id)) ?? null;
}

/** move a button to a zone ("hidden" = take it off), before the button `before` (or at the end) */
export function moveItem(l: ToolbarLayout, id: string, to: Zone | "hidden", before: string | null): ToolbarLayout {
	const out = cloneLayout(l);
	const ids = to === "more" && PAIRS[id] ? PAIRS[id] : [id];
	for (const z of ZONES) out[z] = out[z].filter((x) => !ids.includes(x) && x !== id);
	if (to !== "hidden") {
		const at = before && !ids.includes(before) ? out[to].indexOf(before) : -1;
		out[to].splice(at < 0 ? out[to].length : at, 0, ...ids);
	}
	return normalizeLayout(out);
}

/** a paired button becomes its separate buttons, in the same place */
export function splitPair(l: ToolbarLayout, pair: string): ToolbarLayout {
	const out = cloneLayout(l);
	for (const z of ZONES) {
		const i = out[z].indexOf(pair);
		if (i >= 0) out[z].splice(i, 1, ...PAIRS[pair]);
	}
	return normalizeLayout(out);
}

/** separate buttons become their paired button again, where `solo` was */
export function joinPair(l: ToolbarLayout, solo: string): ToolbarLayout {
	const pair = pairOf(solo);
	const zone = zoneOf(l, solo);
	if (!pair || !zone || zone === "more") return l;
	const out = cloneLayout(l);
	out[zone][out[zone].indexOf(solo)] = pair;
	for (const z of ZONES) out[z] = out[z].filter((x) => !PAIRS[pair].includes(x));
	return normalizeLayout(out);
}
