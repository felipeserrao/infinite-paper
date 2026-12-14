import { Store, Stroke, Rect, LinkInfo, LINK_BOX, LINK_BORDER, compactPoints, computeBBox, centerlinePath, getPath, hitStroke, outlineToPath, paintStroke, pointInPoly, strokeOutline, tailLag,
	ArrowInfo, ShapeInfo, Bind, isImage, rectOf, labelSize, wrapLabel, LABEL_FONT, LABEL_PAD, LABEL_LINE, textBox, isTarget, paintShape, routeArrow, arrowEnds, arrowPoint, bendFor, shapePoly, strokeBBox, newUid } from "./store";
import { live } from "./settings";
import { exp } from "./exp";
import { TileCache, Tile, TILE, MIN_LEVEL, MAX_LEVEL, tileWorldSize } from "./tiles";

export type Tool = "pen" | "eraser" | "lasso" | "shape" | "text";
export type ShapeKind = "rect" | "arrow" | "line";

export interface Camera { x: number; y: number; z: number; }

type UndoEntry =
	| { type: "add"; strokes: Stroke[] }
	| { type: "remove"; strokes: Stroke[] }
	| { type: "move"; strokes: Stroke[]; dx: number; dy: number }
	| { type: "style"; strokes: Stroke[]; from: { color: string; size: number }[]; to: { color: string; size: number }[] }
	| { type: "swap"; removed: Stroke[]; added: Stroke[] }
	| { type: "multi"; entries: UndoEntry[] };

/** copied ink, detached from any drawing: the strokes, their bounds, and their typed words (see copySelection) */
export interface Clip { strokes: Stroke[]; bounds: Rect; text: string }

/** developer mode pen log: why it was taken, when, the tool, and the raw events around it (rows as in logEvent) */
export interface PenLogSnap { why: string; at: string; t: number; tool: string; events: unknown[][] }

const MIN_ZOOM = 0.03, MAX_ZOOM = 6;
/** a selection is drawn at least this wide/tall on screen, and can be grabbed this far outside its outline (px) */
const SEL_MIN_PX = 24, GRAB_MARGIN_PX = 16;
const ZOOM_IDLE_MS = 140;
/** two-finger gesture thresholds, in screen px (tldraw's): spread to start zooming, midpoint travel to start panning, spread to turn a pan into a zoom */
const PINCH_ZOOM_PX = 24, PINCH_PAN_PX = 16, PAN_TO_ZOOM_PX = 64;
/** palm guards for finger panning: a one-finger pan starts after this many screen px; touches this soon after the pen are ignored */
const PAN_START_PX = 10, PALM_COOLDOWN_MS = 500;
/**
 * palm guards for two-finger zoom (a palm often lands as two or more contacts that grow and split, which reads as a pinch):
 * a gesture with a touch that landed this soon after the pen can pan but not zoom; a touch landing this close (px) to where
 * the pen lifted, this soon after, is ignored; a zoom starts only once each of the two fingers has moved this far (px)
 */
const ZOOM_COOLDOWN_MS = 1200, PALM_NEAR_PX = 200, PALM_NEAR_MS = 1500, PINCH_EACH_PX = 6;
/**
 * ghost pen samples: the tablet now and then reports the pen far from where it is for one sample (on one axis, by hundreds
 * of px), then swings back over the next few. A sample is suspect when it lands more than JUMP_PX from the last one at more
 * than JUMP_SPEED px/ms (no hand does that); the next sample tells which of the two was wrong, and SETTLE more are dropped.
 */
const JUMP_PX = 60, JUMP_SPEED = 6, SETTLE = 2;
/**
 * ghost dots: a pen "tap" that never moved, lasted under DOT_MS, soon (DOT_RECENT_MS) after the pen lifted, level with
 * where it lifted on one axis (within DOT_ALIGN_PX) and more than DOT_FAR_PX away on the other
 */
const DOT_MS = 60, DOT_RECENT_MS = 3000, DOT_ALIGN_PX = 12, DOT_FAR_PX = 120;
/** developer mode pen log: raw events kept, and snapshots kept */
const PEN_LOG_EVENTS = 140, PEN_LOG_SNAPS = 20;
const FRAME_BUDGET_MS = 7;
/** eraser reach, in screen px (the ring around the eraser icon shows it) */
const ERASER_PX = 8;
const TRAIL_POINTS = 24;
/** above this many selected strokes, the selection is shown by its box only */
const MAX_TINTED = 4000;
const HINT_COLOR = "#3b82f6", GUIDE_COLOR = "#3b82f6";

class Ring {
	private a: number[] = [];
	constructor(private n = 120) {}
	push(v: number) { this.a.push(v); if (this.a.length > this.n) this.a.shift(); }
	avg() { return this.a.length ? this.a.reduce((x, y) => x + y, 0) / this.a.length : 0; }
	max() { return this.a.length ? Math.max(...this.a) : 0; }
	clear() { this.a = []; }
}

export class InkEngine {
	store = new Store();
	tiles = new TileCache(this.store);
	cam: Camera = { x: 0, y: 0, z: 1 };

	tool: Tool = "pen";
	/** what the shape tool draws */
	shapeKind: ShapeKind = "rect";
	/** new arrows go at right angles (tldraw's elbow arrows, most of what was drawn there) or curve */
	elbowArrows = true;
	color = "#1e1e1e";
	size = 4.5;
	touchDraws = false;
	/** setting "Pen mode": once the pen touches the page, one finger stops moving it (two fingers still pan and zoom) */
	penOnly: () => boolean = () => false;
	/** pen mode is on right now (entered by the pen, left with exitPenMode) */
	penMode = false;
	onPenModeChange: (on: boolean) => void = () => {};
	/** a pointer the browser calls a pen touched the page (the view remembers that this device has a pen) */
	onPenSeen: () => void = () => {};
	/** one finger started panning with touch drawing off (the view may hint at "Touch draws" for finger or rubber-tip stylus users) */
	onFingerPan: () => void = () => {};
	/** the tool to go back to after a stroke made with the pen's eraser end or side button */
	private toolBeforeEraser: Tool | null = null;

	onChange: () => void = () => {};
	/** ink was added, removed or moved (not camera moves) */
	onEdit: () => void = () => {};
	/** the pen stroke being added, while onEdit runs for it (lets the view tell a tap from writing) */
	lastPenStroke: Stroke | null = null;
	onSelectionChange: (n: number) => void = () => {};
	/** called whenever the camera or selection box moves (cheap: UI only) */
	onViewChange: () => void = () => {};
	/** pen/eraser down or up: the view fades its toolbars while you write */
	onWriting: (on: boolean) => void = () => {};
	/** a link box was opened: finger tap (iPad) or Cmd/Ctrl+click (desktop) */
	onLinkOpen: (target: string) => void = () => {};
	/** a long press with a finger, or a right-click, at this screen point: the view shows the copy / paste menu */
	onContextMenu: (sx: number, sy: number) => void = () => {};
	/** a finger resting in place: becomes a long press unless it moves, lifts, or another finger or the pen arrives */
	private hold: null | { id: number; x: number; y: number; timer: number } = null;
	/** a picture's file needs loading: the view reads it and answers with setImage */
	onNeedImage: (target: string) => void = () => {};
	/** pictures by link target: loaded, or null while loading or when the file is missing */
	private images = new Map<string, CanvasImageSource | null>();
	/** last pen down/up (ms): finger/palm taps right around pen use don't open links */
	private lastPenAt = 0;
	/** where the pen last went down or lifted (screen px): a palm lands near it */
	private lastPenPt: [number, number] = [-1e9, -1e9];
	/** pen went down on a link box: no ink until it moves; lifted in place = select the box */
	private penTap: null | { sx: number; sy: number; box: Stroke } = null;
	/** a tap on a selected box (or the selection bar) asks to type its label: the view opens a text field */
	onEditText: (box: Stroke) => void = () => {};
	/** link boxes were added or removed (the view keeps the header's [[ ]] lines in step) */
	onLinksChanged: (removed: string[]) => void = () => {};

	private root: HTMLElement;
	private ink: HTMLCanvasElement; private inkCtx: CanvasRenderingContext2D;
	private overlay: HTMLCanvasElement; private overlayCtx: CanvasRenderingContext2D;
	private live: HTMLCanvasElement; private liveCtx: CanvasRenderingContext2D;
	private cssW = 1; private cssH = 1; private dpr = 1;

	private undoStack: UndoEntry[] = [];
	private redoStack: UndoEntry[] = [];

	/** keep the pen log (the view turns it on in developer mode and in test builds) */
	penLogOn = false;
	/** a pen log snapshot is ready (the view saves it to a note) */
	onPenLog: (snaps: PenLogSnap[]) => void = () => {};
	/** pen log totals since the view opened: pen move events, and those that arrived twice (same time and place as the one before) */
	penStats = { moves: 0, dupMoves: 0, lastT: -1, lastX: 0, lastY: 0, dropped: 0 };
	/** developer mode: the last raw pointer events, as compact rows (see logEvent) */
	private penLog: unknown[][] = [];
	private penLogSnaps: PenLogSnap[] = [];
	private penLogTimer = 0;
	private penLogBaseline = 0;
	/** ghost sample filter, per pen stroke. lx/ly/lt: last good sample (screen px, ms); n: good samples so far; skip: samples
	 * still to drop; restart: the stroke's first point was the ghost, so it starts over at the sample that ends the skip;
	 * pend: a suspect sample waiting for the next one; dx/dy/t0: where and when the pen went down */
	private pf = { lx: 0, ly: 0, lt: 0, n: 0, skip: 0, restart: false, pend: null as null | { x: number; y: number }, dx: 0, dy: 0, t0: 0 };
	/** where and when the pen last lifted after real ink (screen px, ms) */
	private penUpPt: [number, number] = [-1e9, -1e9];
	private penUpAt = 0;
	/** the samples of the previous pen event (x, y, x, y…): the tablet can repeat them at the head of the next event's list */
	private lastBatch: number[] = [];

	// input state
	private drawPointer: number | null = null;
	private drawPointerType = "";
	/** fingers on the page; t: when each landed */
	private touches = new Map<number, { x: number; y: number; t: number }>();
	/**
	 * Touch gesture. Two fingers start "unsure" and become a pan or a zoom (tldraw's rule): a drag pans with
	 * the zoom held still, so fingers drifting apart while scrolling don't zoom. sx/sy: start midpoint; d: start spread;
	 * p0/p1: the two fingers' start points; noZoom: a touch landed right after the pen (likely a palm), so it only pans.
	 */
	private gesture: null | {
		kind: "pan" | "pinch"; mode: "unsure" | "pan" | "zoom"; sx: number; sy: number; d: number; cam: Camera; wx: number; wy: number;
		p0: [number, number]; p1: [number, number]; noZoom: boolean;
	} = null;
	/** menu: started with the right button, so lifting it without dragging opens the menu */
	private mousePan: null | { id: number; x: number; y: number; cam: Camera; menu?: boolean } = null;
	/** one-finger touch that may turn out to be a tap (opens a link box) */
	private tap: null | { id: number; x: number; y: number; t: number } = null;
	/** last pointer position on the canvas (CSS px): where "Insert link" puts the box */
	private lastPointer: [number, number] | null = null;

	// pen
	private livePts: number[] = [];
	private liveDirty: Rect | null = null;

	// eraser
	private erased: Stroke[] = [];
	/** eraser icon position (CSS px) while erasing or hovering, null = hidden */
	private eraserAt: [number, number] | null = null;
	/** recent eraser positions (CSS px, x,y pairs): the grey trail behind it */
	private eraserTrail: number[] = [];

	// lasso / selection
	private lassoPts: number[] = [];
	/** lasso being drawn: the strokes it would pick if the pen lifted now (painted blue) */
	private hint: Stroke[] = [];
	private hintAt = 0;
	/** how long the last hint took (ms): big pages check less often so the lasso stays smooth */
	private hintMs = 0;
	/** lasso tool in box mode: drag a rectangle instead of drawing a free loop */
	boxSelect = false;
	/** zoom frozen: pinch and ctrl-wheel only pan; buttons (setZoom) still work */
	zoomLocked = false;
	/** hand: pen, mouse and one finger pan; no drawing, no pinch zoom */
	panMode = false;
	selection: Stroke[] = [];
	private selBox: Rect | null = null;
	private moving: null | { sx: number; sy: number; dx: number; dy: number } = null;
	/** guides while moving: which way the selection is going lately (screen px, smoothed), and the last clear direction */
	private moveVel = { x: 0, y: 0, lx: 0, ly: 0, dir: null as null | "h" | "v" };
	/** dragging a selected link box's corner handle: (ax, ay) is the fixed top-left corner */
	private resizing: null | { box: Stroke; ax: number; ay: number; x: number; y: number; ghost: Stroke } = null;
	/** shape tool: the shape being dragged out from (x0, y0); sx/sy: where it started on screen (a tap selects) */
	private draft: null | { x0: number; y0: number; sx: number; sy: number; ghost: Stroke | null } = null;
	/** arrows attached to shapes being moved or resized: lifted off the page, drawn following them */
	private followers: Stroke[] = [];
	private followGhosts: Stroke[] = [];
	/** dragging a handle of the selected arrow: an end (re-attaches where it's dropped) or the middle (bends it) */
	private arrowEdit: null | { arrow: Stroke; which: "a" | "b" | "m"; ghost: Stroke } = null;
	/** the box whose label is being typed: off the page meanwhile, drawn without its label */
	private textEdit: Stroke | null = null;
	/** the text being typed is new (a tap with the shape tool): nothing on the page yet */
	private textNew = false;
	/** new text waiting for the view to open its text field */
	private pendingText: Stroke | null = null;
	private measureCtx: CanvasRenderingContext2D | null = null;

	// frame loop
	private raf = 0;
	private lastZoomAt = 0;
	private visibleTiles: Tile[] = [];

	// perf
	perf = {
		inputMs: new Ring(), composeMs: new Ring(), frameGap: new Ring(), lastFrameAt: 0,
		loadMs: 0, saveMs: 0, fileBytes: 0, interacting: false,
		// writing smoothness
		evtRate: new Ring(30), drawRate: new Ring(30), drawGap: new Ring(), latency: new Ring(), tail: new Ring(),
		strokeEvts: 0, strokeDraws: 0, strokeStart: 0, lastDrawAt: 0, crispMs: 0, crispStrokes: 0,
	};

	constructor(root: HTMLElement) {
		this.root = root;
		const mk = (cls: string) => { const c = root.createEl("canvas", { cls }); return c; };
		this.ink = mk("ink-layer");
		this.overlay = mk("ink-overlay");
		this.live = mk("ink-live");
		this.inkCtx = this.ink.getContext("2d")!;
		this.overlayCtx = this.overlay.getContext("2d")!;
		this.liveCtx = this.live.getContext("2d", { desynchronized: exp.desync } as CanvasRenderingContext2DSettings)!;
		this.liveDesync = exp.desync;
		this.bindInput();
	}

	private liveDesync = true;

	/** Experiments changed: drop cached paths/tiles; context options are fixed per canvas, so swap the live canvas if needed. */
	applyExp() {
		for (const s of this.store.strokes.values()) { s.path = undefined; s.cpath = undefined; }
		this.tiles.clear();
		this.crisp.valid = false; this.crisp.key = ""; this.crisp.job = null;
		if (exp.desync !== this.liveDesync) {
			const c = createEl("canvas");
			c.className = "ink-live";
			c.width = this.live.width; c.height = this.live.height;
			c.style.width = this.live.style.width; c.style.height = this.live.style.height;
			this.live.replaceWith(c);
			this.live = c;
			this.liveCtx = c.getContext("2d", { desynchronized: exp.desync } as CanvasRenderingContext2DSettings)!;
			this.liveDesync = exp.desync;
			this.bindInput();
		}
		this.resetPerf();
		this.requestFrame();
	}

	destroy() { window.cancelAnimationFrame(this.raf); this.endHold(); this.tiles.clear(); }

	resize(w: number, h: number) {
		this.dpr = window.devicePixelRatio || 1;
		this.cssW = Math.max(1, w); this.cssH = Math.max(1, h);
		this.crisp.canvas.width = Math.round(this.cssW * this.dpr); this.crisp.canvas.height = Math.round(this.cssH * this.dpr);
		this.crisp.valid = false; this.crisp.key = ""; this.crisp.job = null;
		for (const c of [this.ink, this.overlay, this.live]) {
			c.width = Math.round(this.cssW * this.dpr);
			c.height = Math.round(this.cssH * this.dpr);
			c.style.width = this.cssW + "px"; c.style.height = this.cssH + "px";
		}
		this.drawOverlay();
		this.requestFrame();
	}

	// ---------- coordinates ----------
	/** a stroke smaller than ~6 screen px: a tap or a dot, not writing */
	isTap(s: Stroke) {
		const b = s.bbox, pad = s.size;
		return Math.max(b.x1 - b.x0 - 2 * pad, b.y1 - b.y0 - 2 * pad) * this.cam.z < 6;
	}

	toWorld(sx: number, sy: number): [number, number] {
		return [(sx - this.cam.x) / this.cam.z, (sy - this.cam.y) / this.cam.z];
	}
	private local(e: PointerEvent | WheelEvent): [number, number] {
		const r = this.live.getBoundingClientRect();
		return [e.clientX - r.left, e.clientY - r.top];
	}
	private worldView(): Rect {
		const [x0, y0] = this.toWorld(0, 0);
		const [x1, y1] = this.toWorld(this.cssW, this.cssH);
		return { x0, y0, x1, y1 };
	}
	private setWorldTransform(ctx: CanvasRenderingContext2D, dx = 0, dy = 0) {
		const s = this.dpr * this.cam.z;
		ctx.setTransform(s, 0, 0, s, this.dpr * (this.cam.x + dx * this.cam.z), this.dpr * (this.cam.y + dy * this.cam.z));
	}

	// ---------- load / save ----------
	load(text: string) {
		const t0 = performance.now();
		this.tiles.clear();
		this.undoStack = []; this.redoStack = [];
		this.clearSelection();
		this.textEdit = null;
		const cam = this.store.load(text);
		if (cam) this.cam = cam;
		this.images.clear();
		this.needImages(this.imageBoxes());
		this.perf.loadMs = performance.now() - t0;
		this.perf.fileBytes = text.length;
		this.drawOverlay();
		this.requestFrame();
	}

	serialize(): string {
		const t0 = performance.now();
		const s = this.store.serialize(this.cam);
		this.perf.saveMs = performance.now() - t0;
		this.perf.fileBytes = s.length;
		return s;
	}

	clearAll() { this.store.clear(); this.tiles.clear(); this.undoStack = []; this.redoStack = []; this.clearSelection(); this.requestFrame(); }

	/** replace everything with these strokes (e.g. read from a tldraw note); no undo, no change events */
	loadStrokes(strokes: { color: string; size: number; pts: Float32Array; link?: LinkInfo; shape?: ShapeInfo; uid?: number }[], cam: Camera | null) {
		const t0 = performance.now();
		this.store.clear(); this.tiles.clear();
		this.undoStack = []; this.redoStack = [];
		this.clearSelection();
		for (const s of strokes) this.store.add(this.store.create(s.color, s.size, s.pts, s.link, s));
		if (cam) this.cam = { ...cam };
		this.perf.loadMs = performance.now() - t0;
		this.drawOverlay();
		this.requestFrame();
	}

	/**
	 * Stress test with real ink: copy the drawing's current ink (as written, with whatever smoothness switches were on)
	 * onto new pages in a grid until the drawing holds `total` strokes. Link boxes are not copied. Copies go right of and
	 * below everything already there, so running it again stacks (a 100k drawing copies its first 100k strokes beside itself).
	 * Returns the number of strokes added (0 if there was no ink to copy).
	 */
	cloneInkTo(total: number) {
		const src = [...this.store.strokes.values()].filter((s) => !s.link);
		if (!src.length) return 0;
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		for (const s of src) { x0 = Math.min(x0, s.bbox.x0); y0 = Math.min(y0, s.bbox.y0); x1 = Math.max(x1, s.bbox.x1); y1 = Math.max(y1, s.bbox.y1); }
		const w = x1 - x0 + 200, h = y1 - y0 + 200, COLS = 6;
		let added = 0;
		for (let copy = 1; this.store.strokes.size < total; copy++) {
			const dx = (copy % COLS) * w, dy = Math.floor(copy / COLS) * h;
			for (const s of src) {
				if (this.store.strokes.size >= total) break;
				const p = new Float32Array(s.pts.length);
				for (let i = 0; i < p.length; i += 2) { p[i] = s.pts[i] + dx; p[i + 1] = s.pts[i + 1] + dy; }
				const n = this.store.create(s.color, s.size, p);
				if (s.smooth) n.smooth = true;
				this.store.add(n);
				added++;
			}
		}
		this.tiles.clear();
		this.undoStack = []; this.redoStack = [];
		this.requestFrame();
		this.onChange();
		return added;
	}

	/** bulk insert (synthetic test) */
	addMany(strokes: { color: string; size: number; pts: Float32Array }[]) {
		for (const s of strokes) this.store.add(this.store.create(s.color, s.size, s.pts));
		this.tiles.clear();
		this.undoStack = []; this.redoStack = [];
		this.requestFrame();
		this.onChange();
	}

	// ---------- frame / compose ----------
	requestFrame() {
		if (this.raf) return;
		this.raf = window.requestAnimationFrame((ts) => { this.raf = 0; this.frame(ts); });
	}

	// ---------- crisp: exact-resolution vector render of the view once the camera is still ----------
	private crisp = { canvas: createEl("canvas"), ctx: null as CanvasRenderingContext2D | null, key: "", valid: false, job: null as Stroke[] | null, idx: 0, changedAt: 0, t: 0 };
	private camKey() { return `${this.cam.x},${this.cam.y},${this.cam.z},${this.cssW},${this.cssH}`; }

	/** returns true if more crisp work is pending */
	private crispWork(start: number): boolean {
		const c = this.crisp;
		if (!exp.crisp || c.valid) return false;
		if (performance.now() - c.changedAt < 150) return true;
		if (!c.ctx) c.ctx = c.canvas.getContext("2d")!;
		const ctx = c.ctx;
		if (!c.job) {
			const v = this.worldView(), pad = 20 / this.cam.z;
			c.job = this.store.query({ x0: v.x0 - pad, y0: v.y0 - pad, x1: v.x1 + pad, y1: v.y1 + pad });
			c.idx = 0; c.t = 0;
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(0, 0, c.canvas.width, c.canvas.height);
		}
		this.setWorldTransform(ctx);
		const t0 = performance.now(), deadline = start + FRAME_BUDGET_MS;
		while (c.idx < c.job.length) {
			paintStroke(ctx, c.job[c.idx++]);
			if ((c.idx & 15) === 0 && performance.now() > deadline) break;
		}
		c.t += performance.now() - t0;
		if (c.idx < c.job.length) return true;
		this.perf.crispMs = c.t; this.perf.crispStrokes = c.job.length;
		c.job = null; c.valid = true;
		this.compose(false);
		return false;
	}

	private zooming() { return performance.now() - this.lastZoomAt < ZOOM_IDLE_MS; }

	targetLevel() {
		const zd = this.cam.z * this.dpr;
		const L = Math.ceil(Math.log2(zd) - 0.2);
		return Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, L));
	}

	private frame(ts: number) {
		const start = performance.now();
		if (this.perf.interacting && this.perf.lastFrameAt) this.perf.frameGap.push(ts - this.perf.lastFrameAt);
		this.perf.lastFrameAt = this.perf.interacting ? ts : 0;

		this.compose(true);
		let more = false;
		if (exp.crisp && !this.crisp.valid && !this.zooming() && !this.visibleTiles.some((t) => !t.ready)) more = this.crispWork(start);
		if (!this.zooming()) {
			const deadline = start + FRAME_BUDGET_MS;
			const order = this.visibleTiles.filter((t) => !t.ready);
			if (order.length) { this.tiles.work(order, deadline); more = true; }
			else {
				// prefetch a coarser level as zoom-out fallback
				const pre = this.requestLevel(this.targetLevel() - 2, false);
				const pend = pre.filter((t) => !t.ready);
				if (pend.length) { this.tiles.work(pend, deadline); more = true; }
			}
		} else more = true;
		this.tiles.evict();
		this.tiles.stats.cached = this.tiles.size();
		this.tiles.stats.queue = this.visibleTiles.filter((t) => !t.ready).length;
		if (more) this.requestFrame();
	}

	private tileRange(L: number) {
		const ws = tileWorldSize(L);
		const v = this.worldView();
		return { ws, tx0: Math.floor(v.x0 / ws), tx1: Math.floor(v.x1 / ws), ty0: Math.floor(v.y0 / ws), ty1: Math.floor(v.y1 / ws) };
	}

	private requestLevel(L: number, sortByCenter: boolean): Tile[] {
		if (L < MIN_LEVEL) return [];
		const r = this.tileRange(L);
		const out: Tile[] = [];
		for (let ty = r.ty0; ty <= r.ty1; ty++) for (let tx = r.tx0; tx <= r.tx1; tx++) {
			const t = this.tiles.request(L, tx, ty);
			this.tiles.touch(t);
			out.push(t);
		}
		if (sortByCenter) {
			const cx = (r.tx0 + r.tx1) / 2, cy = (r.ty0 + r.ty1) / 2;
			out.sort((a, b) => (a.tx - cx) ** 2 + (a.ty - cy) ** 2 - ((b.tx - cx) ** 2 + (b.ty - cy) ** 2));
		}
		return out;
	}

	/** Copy tiles onto the ink layer. Never renders strokes itself (except via fallback copies). */
	compose(allowRequests: boolean) {
		const t0 = performance.now();
		this.tiles.beginFrame();
		const ctx = this.inkCtx;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.ink.width, this.ink.height);
		ctx.imageSmoothingEnabled = true;
		const L = this.targetLevel();
		const r = this.tileRange(L);
		const zd = this.cam.z * this.dpr;
		const req = allowRequests && !this.zooming();
		const visible: Tile[] = [];
		const toDev = (wx: number, wy: number) => [Math.round((wx * this.cam.z + this.cam.x) * this.dpr), Math.round((wy * this.cam.z + this.cam.y) * this.dpr)];

		for (let ty = r.ty0; ty <= r.ty1; ty++) for (let tx = r.tx0; tx <= r.tx1; tx++) {
			const [dx0, dy0] = toDev(tx * r.ws, ty * r.ws);
			const [dx1, dy1] = toDev((tx + 1) * r.ws, (ty + 1) * r.ws);
			const dw = dx1 - dx0, dh = dy1 - dy0;
			let t = this.tiles.get(L, tx, ty);
			if (!t && req) t = this.tiles.request(L, tx, ty);
			if (t) { this.tiles.touch(t); visible.push(t); }
			if (t && t.ready) { ctx.drawImage(t.canvas, dx0, dy0, dw, dh); continue; }
			// fallback: coarser parent, stretched
			let drew = false;
			for (let k = 1; k <= 4 && L - k >= MIN_LEVEL; k++) {
				const f = 1 << k;
				const px = Math.floor(tx / f), py = Math.floor(ty / f);
				const p = this.tiles.get(L - k, px, py);
				if (p && p.ready) {
					const sub = TILE / f;
					ctx.drawImage(p.canvas, (tx - px * f) * sub, (ty - py * f) * sub, sub, sub, dx0, dy0, dw, dh);
					this.tiles.touch(p); drew = true; break;
				}
			}
			// fallback: finer children
			for (let k = 1; k <= 2 && L + k <= MAX_LEVEL; k++) {
				const f = 1 << k;
				let found = 0;
				for (let cy = 0; cy < f; cy++) for (let cx = 0; cx < f; cx++) {
					const c = this.tiles.get(L + k, tx * f + cx, ty * f + cy);
					if (!c || !c.ready) continue;
					const cdx0 = dx0 + Math.round((cx * dw) / f), cdy0 = dy0 + Math.round((cy * dh) / f);
					const cdx1 = dx0 + Math.round(((cx + 1) * dw) / f), cdy1 = dy0 + Math.round(((cy + 1) * dh) / f);
					ctx.drawImage(c.canvas, cdx0, cdy0, cdx1 - cdx0, cdy1 - cdy0);
					this.tiles.touch(c); found++;
				}
				if (found || drew) break;
			}
		}
		this.visibleTiles = visible;
		if (exp.crisp) {
			const k = this.camKey();
			if (k !== this.crisp.key) { this.crisp.key = k; this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = performance.now(); }
			else if (this.crisp.valid) {
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.clearRect(0, 0, this.ink.width, this.ink.height);
				ctx.drawImage(this.crisp.canvas, 0, 0);
			}
		}
		this.perf.composeMs.push(performance.now() - t0);
		void zd;
	}

	private isTileVisible = (t: Tile) => this.visibleTiles.includes(t);

	// ---------- overlay (selection) ----------
	private drawOverlay() {
		this.drawOverlayInner();
		this.onViewChange();
	}

	/** selection box in CSS px, or null */
	selectionScreenBox(): Rect | null {
		if (!this.selection.length || !this.selBox) return null;
		const dx = this.moving?.dx ?? 0, dy = this.moving?.dy ?? 0, b = this.selBox, z = this.cam.z;
		return { x0: (b.x0 + dx) * z + this.cam.x, y0: (b.y0 + dy) * z + this.cam.y, x1: (b.x1 + dx) * z + this.cam.x, y1: (b.y1 + dy) * z + this.cam.y };
	}

	isMovingSelection() { return !!this.moving; }

	zoomBy(f: number) { this.setZoom(this.cam.z * f); }

	zoomToFit() {
		let r: Rect | null = null;
		for (const s of this.store.strokes.values()) {
			if (!r) r = { ...s.bbox };
			else { r.x0 = Math.min(r.x0, s.bbox.x0); r.y0 = Math.min(r.y0, s.bbox.y0); r.x1 = Math.max(r.x1, s.bbox.x1); r.y1 = Math.max(r.y1, s.bbox.y1); }
		}
		if (!r) { this.cam = { x: 0, y: 0, z: 1 }; this.camChanged(true); return; }
		const pad = 40;
		const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.min((this.cssW - 2 * pad) / (r.x1 - r.x0), (this.cssH - 2 * pad) / (r.y1 - r.y0))));
		this.cam = { z, x: this.cssW / 2 - ((r.x0 + r.x1) / 2) * z, y: this.cssH / 2 - ((r.y0 + r.y1) / 2) * z };
		this.camChanged(true);
		this.scheduleCamSave();
	}

	private drawOverlayInner() {
		const ctx = this.overlayCtx;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
		if (this.hint.length) {
			this.setWorldTransform(ctx);
			for (const s of this.hint) this.paintTinted(ctx, s, HINT_COLOR);
		}
		if (this.erased.length) {
			// strokes the eraser has touched stay faintly visible until the pen lifts
			this.setWorldTransform(ctx);
			ctx.globalAlpha = 0.25;
			for (const s of this.erased) paintStroke(ctx, s);
			ctx.globalAlpha = 1;
		}
		if (this.textEdit) { this.setWorldTransform(ctx); paintShape(ctx, this.textEdit, this.textEdit.color, true); }
		if (!this.selection.length || !this.selBox) return;
		if (this.moving && live.settings.moveGuides) this.drawGuides();
		const dx = this.moving?.dx ?? 0, dy = this.moving?.dy ?? 0;
		// selected ink stays blue (tldraw keeps it marked too); a huge selection only gets its box, to keep panning smooth
		if (this.moving || this.selection.length <= MAX_TINTED) {
			this.setWorldTransform(ctx, dx, dy);
			const list = this.arrowEdit ? [this.arrowEdit.ghost] : this.selection;
			if (this.selection.length <= MAX_TINTED) for (const s of list) this.paintTinted(ctx, s, HINT_COLOR);
			else for (const s of list) paintStroke(ctx, s);
		}
		if (this.resizing) { this.setWorldTransform(ctx); paintStroke(ctx, this.resizing.ghost); }
		if (this.followGhosts.length) { this.setWorldTransform(ctx); for (const g of this.followGhosts) paintStroke(ctx, g); }
		if (this.arrowEdit) { this.setWorldTransform(ctx); this.paintTargets(ctx, this.arrowEdit.ghost); }
		const ar = this.selectedArrow();
		if (ar) {
			// handles: both ends (drag to re-attach) and the middle (drag to bend)
			const g = this.arrowEdit?.ghost ?? ar;
			ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
			for (const [wx, wy] of this.arrowHandles(g)) {
				ctx.beginPath(); ctx.arc(wx * this.cam.z + this.cam.x + (this.arrowEdit ? 0 : dx * this.cam.z), wy * this.cam.z + this.cam.y + (this.arrowEdit ? 0 : dy * this.cam.z), 8, 0, Math.PI * 2);
				ctx.fillStyle = "#ffffff"; ctx.fill();
				ctx.lineWidth = 2; ctx.strokeStyle = "#3b82f6"; ctx.stroke();
			}
		}
		const lb = this.selectedFrame();
		if (lb && lb.shape?.kind !== "text") {
			// resize handle: bottom-right corner of the box (ink selections have none: it got in the way of moving)
			const r = this.resizing ? { x1: this.resizing.x, y1: this.resizing.y } : rectOf(lb);
			const hx = (r.x1 + dx) * this.cam.z + this.cam.x, hy = (r.y1 + dy) * this.cam.z + this.cam.y;
			ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
			ctx.beginPath(); ctx.arc(hx, hy, 9, 0, Math.PI * 2);
			ctx.fillStyle = "#ffffff"; ctx.fill();
			ctx.lineWidth = 2; ctx.strokeStyle = "#3b82f6"; ctx.stroke();
		}
		this.setWorldTransform(ctx, dx, dy);
		const b = this.selOutline(this.selBox);
		// a huge selection isn't tinted stroke by stroke: a light wash over its box shows it's selected, even when its edges are out of view
		if (this.selection.length > MAX_TINTED && !this.moving) { ctx.fillStyle = "rgba(59, 130, 246, 0.1)"; ctx.fillRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0); }
		ctx.lineWidth = 1.5 / this.cam.z;
		ctx.setLineDash([6 / this.cam.z, 4 / this.cam.z]);
		ctx.strokeStyle = "#3b82f6";
		ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
		ctx.setLineDash([]);
	}

	/** a stroke painted in one colour (lasso hint) */
	private paintTinted(ctx: CanvasRenderingContext2D, s: Stroke, color: string) {
		if (s.link) {
			// while dragging it is lifted off the tiles, so the overlay has to show the picture (or the box and its label) itself
			if (this.moving) paintStroke(ctx, s);
			const r = rectOf(s);
			ctx.lineWidth = 3 / this.cam.z; ctx.strokeStyle = color;
			ctx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
		} else if (s.shape) {
			paintShape(ctx, s, color);
		} else if (exp.centerline) {
			if (!s.cpath) s.cpath = centerlinePath(s.pts, s.size, true, s.smooth);
			ctx.strokeStyle = color; ctx.lineWidth = s.size; ctx.lineCap = "round"; ctx.lineJoin = "round";
			ctx.stroke(s.cpath);
		} else {
			ctx.fillStyle = color;
			ctx.fill(getPath(s));
		}
	}

	/**
	 * Alignment guides while dragging a selection (setting "Alignment guides when moving"):
	 * moving up/down shows horizontal lines through its top and bottom edges, moving sideways vertical
	 * lines through its left and right edges, across the whole view, to line it up with other writing.
	 * The direction follows the pen's recent movement and holds while it pauses.
	 */
	private drawGuides() {
		const m = this.moving!, b = this.selBox!, z = this.cam.z, dir = this.moveVel.dir;
		if (!dir) return;
		const ctx = this.overlayCtx;
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.lineWidth = 1;
		ctx.setLineDash([6, 5]);
		ctx.strokeStyle = GUIDE_COLOR;
		ctx.globalAlpha = 0.9;
		const line = (x0: number, y0: number, x1: number, y1: number) => {
			// half-pixel offset: a crisp 1 px line
			ctx.beginPath(); ctx.moveTo(Math.round(x0) + 0.5, Math.round(y0) + 0.5); ctx.lineTo(Math.round(x1) + 0.5, Math.round(y1) + 0.5); ctx.stroke();
		};
		if (dir === "h") {
			const y0 = (b.y0 + m.dy) * z + this.cam.y, y1 = (b.y1 + m.dy) * z + this.cam.y;
			line(0, y0, this.cssW, y0); line(0, y1, this.cssW, y1);
		} else {
			const x0 = (b.x0 + m.dx) * z + this.cam.x, x1 = (b.x1 + m.dx) * z + this.cam.x;
			line(x0, 0, x0, this.cssH); line(x1, 0, x1, this.cssH);
		}
		ctx.globalAlpha = 1;
		ctx.setLineDash([]);
	}

	// ---------- live layer ----------
	private clearLive() {
		const ctx = this.liveCtx;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.live.width, this.live.height);
		this.liveDirty = null;
	}

	private liveRaf = 0;
	private oldestPending = 0;

	/** pen moved: draw now, or once per frame (exp.rafBatch / exp.fps60) */
	private scheduleLive() {
		if (!(exp.rafBatch || exp.fps60)) { this.drawLiveStroke(); return; }
		if (this.liveRaf) return;
		const tick = () => {
			this.liveRaf = 0;
			if (this.drawPointer === null || this.tool !== "pen") return;
			if (exp.fps60 && performance.now() - this.perf.lastDrawAt < 15) { this.liveRaf = window.requestAnimationFrame(tick); return; }
			this.drawLiveStroke();
		};
		this.liveRaf = window.requestAnimationFrame(tick);
	}

	private drawLiveStroke() {
		const t0 = performance.now();
		const ctx = this.liveCtx;
		const pts = this.livePts;
		// clear previous bounds only
		if (this.liveDirty) {
			const d = this.liveDirty;
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0);
		}
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		this.setWorldTransform(ctx);
		if (exp.centerline) {
			for (let i = 0; i < pts.length; i += 2) { const x = pts[i], y = pts[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
			const h = this.size; x0 -= h; y0 -= h; x1 += h; y1 += h;
			ctx.strokeStyle = this.color; ctx.lineWidth = this.size; ctx.lineCap = "round"; ctx.lineJoin = "round";
			ctx.stroke(centerlinePath(pts, this.size, false));
		} else {
			const outline = strokeOutline(pts, this.size, false);
			for (const p of outline) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
			ctx.fillStyle = this.color;
			ctx.fill(outlineToPath(outline));
		}
		const s = this.dpr * this.cam.z;
		this.liveDirty = {
			x0: Math.floor(x0 * s + this.cam.x * this.dpr) - 4, y0: Math.floor(y0 * s + this.cam.y * this.dpr) - 4,
			x1: Math.ceil(x1 * s + this.cam.x * this.dpr) + 4, y1: Math.ceil(y1 * s + this.cam.y * this.dpr) + 4,
		};
		const now = performance.now();
		this.perf.inputMs.push(now - t0);
		if (this.oldestPending) { this.perf.latency.push(now - this.oldestPending); this.oldestPending = 0; }
		if (this.perf.lastDrawAt && this.perf.strokeDraws) this.perf.drawGap.push(now - this.perf.lastDrawAt);
		this.perf.lastDrawAt = now;
		this.perf.strokeDraws++;
		if (pts.length >= 4) this.perf.tail.push(tailLag(pts, this.size) * this.cam.z);
	}

	/** the eraser: a circle at the pen tip showing its reach, and a short grey trail (tldraw's look; live layer, screen px) */
	private drawEraser() {
		const ctx = this.liveCtx;
		this.clearLive();
		this.live.style.cursor = this.eraserAt ? "none" : "";
		if (!this.eraserAt) return;
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		const t = this.eraserTrail;
		if (t.length >= 4) {
			ctx.lineCap = "round"; ctx.lineJoin = "round";
			ctx.strokeStyle = "rgba(128, 128, 128, 0.35)";
			ctx.lineWidth = 6;
			ctx.beginPath(); ctx.moveTo(t[0], t[1]);
			for (let i = 2; i < t.length; i += 2) ctx.lineTo(t[i], t[i + 1]);
			ctx.stroke();
		}
		const [x, y] = this.eraserAt;
		ctx.beginPath(); ctx.arc(x, y, ERASER_PX, 0, Math.PI * 2);
		ctx.fillStyle = "rgba(255, 255, 255, 0.5)"; ctx.fill();
		ctx.lineWidth = 1.5; ctx.strokeStyle = "#6b7280"; ctx.stroke();
	}

	/** the view switched tools: hide the eraser icon until the pointer moves again */
	toolChanged() {
		if (!this.eraserAt || this.drawPointer !== null) return;
		this.eraserAt = null; this.eraserTrail = [];
		this.drawEraser();
	}

	/** shape tool: the shape being dragged out, and the shapes its arrow ends would attach to */
	private drawDraft() {
		const ctx = this.liveCtx;
		this.clearLive();
		const g = this.draft?.ghost;
		if (!g) return;
		this.setWorldTransform(ctx);
		this.paintTargets(ctx, g);
		paintShape(ctx, g);
	}

	/** outline (blue) the shapes an arrow is attached to */
	private paintTargets(ctx: CanvasRenderingContext2D, arrow: Stroke) {
		const info = arrow.shape?.kind === "arrow" ? arrow.shape : null;
		if (!info) return;
		ctx.lineWidth = 3 / this.cam.z; ctx.strokeStyle = HINT_COLOR; ctx.globalAlpha = 0.6;
		for (const b of [info.a, info.b]) {
			const r = b && this.rectFor(b.id);
			if (r) ctx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
		}
		ctx.globalAlpha = 1;
	}

	private drawLasso() {
		const ctx = this.liveCtx;
		this.clearLive();
		if (this.lassoPts.length < 4) return;
		this.setWorldTransform(ctx);
		ctx.beginPath();
		ctx.moveTo(this.lassoPts[0], this.lassoPts[1]);
		for (let i = 2; i < this.lassoPts.length; i += 2) ctx.lineTo(this.lassoPts[i], this.lassoPts[i + 1]);
		if (this.boxSelect) ctx.closePath();
		ctx.lineWidth = 1.5 / this.cam.z;
		ctx.setLineDash([5 / this.cam.z, 4 / this.cam.z]);
		ctx.strokeStyle = "#3b82f6";
		ctx.stroke();
		ctx.setLineDash([]);
	}

	// ---------- input ----------
	private bindInput() {
		const el = this.live;
		el.addEventListener("pointerdown", (e) => this.onDown(e));
		el.addEventListener("pointermove", (e) => this.onMove(e));
		el.addEventListener("pointerup", (e) => this.onUp(e, false));
		el.addEventListener("pointercancel", (e) => this.onUp(e, true));
		el.addEventListener("pointerleave", () => { if (this.drawPointer === null && this.eraserAt) { this.eraserAt = null; this.drawEraser(); } });
		el.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
		const stop = (e: TouchEvent) => { e.preventDefault(); e.stopPropagation(); };
		el.addEventListener("touchstart", stop, { passive: false });
		el.addEventListener("touchmove", stop, { passive: false });
		el.addEventListener("contextmenu", (e) => e.preventDefault());
	}

	private capture(id: number) { try { this.live.setPointerCapture(id); } catch { /* synthetic or already-ended pointer */ } }

	private onDown(e: PointerEvent) {
		e.preventDefault();
		// preventDefault stops the mousedown Obsidian's menus listen for to close on an outside click:
		// with a menu open, this tap closes it (and draws nothing), like a click anywhere else
		const menu = this.root.doc.body.querySelector(".menu");
		if (menu) { this.live.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); return; }
		const [x, y] = this.local(e);
		const isTouch = e.pointerType === "touch";
		this.logEvent("d", e);
		this.lastPointer = [x, y];
		if (!isTouch && e.pointerType !== "mouse") { this.lastPenAt = performance.now(); this.tap = null; }
		this.endHold();

		if (e.pointerType === "mouse" && e.button === 0 && (e.metaKey || e.ctrlKey)) {
			const l = this.linkAt(x, y);
			if (l && !isImage(l)) { this.onLinkOpen(l.link!.target); return; }
		}
		if (this.panMode && !isTouch && (e.pointerType !== "mouse" || e.button === 0)) {
			// hand: the pen (or mouse) drags the page; reuses the mouse-pan path
			this.mousePan = { id: e.pointerId, x, y, cam: { ...this.cam } };
			this.capture(e.pointerId);
			this.perf.interacting = true;
			return;
		}
		if (isTouch) {
			if (this.drawPointer !== null && this.drawPointerType !== "touch") return; // palm guard
			if (!this.touchDraws) {
				// a palm landing as the pen lifts between words never moves the page
				// (no contact-size check: on iPad a fingertip can report as wide as a palm, which blocked all panning)
				const sincePen = performance.now() - this.lastPenAt;
				if (sincePen < PALM_COOLDOWN_MS) return;
				// moving the hand to the next line: the palm lands near where the pen lifted
				if (sincePen < PALM_NEAR_MS && Math.hypot(x - this.lastPenPt[0], y - this.lastPenPt[1]) < PALM_NEAR_PX) return;
			}
			this.tap = this.touches.size === 0 ? { id: e.pointerId, x, y, t: performance.now() } : null;
			// long press: one finger that doesn't draw, held still, with the pen away (a resting palm lands while writing)
			if (this.touches.size === 0 && !this.touchDraws && this.drawPointer === null && performance.now() - this.lastPenAt > HOLD_PEN_QUIET_MS) {
				const id = e.pointerId;
				this.hold = { id, x, y, timer: window.setTimeout(() => this.fireHold(id), HOLD_MS) };
			}
			this.touches.set(e.pointerId, { x, y, t: performance.now() });
			this.capture(e.pointerId);
			// with touch drawing on, a finger on a link box pans/taps instead of drawing
			if (this.touchDraws && !this.panMode && this.touches.size === 1 && this.drawPointer === null && !this.noteLinkAt(x, y)) {
				this.startDraw(e, x, y);
				return;
			}
			if (this.drawPointerType === "touch" && this.drawPointer !== null) this.cancelDraw();
			this.startGesture();
			return;
		}
		if (e.pointerType === "mouse" && (e.button === 1 || e.button === 2)) {
			this.mousePan = { id: e.pointerId, x, y, cam: { ...this.cam }, menu: e.button === 2 };
			this.capture(e.pointerId);
			this.perf.interacting = true;
			return;
		}
		if (e.pointerType === "mouse" && e.button !== 0) return;
		// pen (or mouse left): cancel any finger gesture
		this.touches.clear(); this.gesture = null;
		if (e.pointerType === "pen") { this.onPenSeen(); this.lastPenPt = [x, y]; }
		if (e.pointerType === "pen" && !this.penMode && !this.touchDraws && this.penOnly()) { this.penMode = true; this.onPenModeChange(true); }
		if (this.drawPointer !== null) return;
		this.capture(e.pointerId);
		// eraser end (Surface, Wacom) or side button held (S Pen, Surface barrel): erase for this stroke only
		if (e.pointerType === "pen" && (e.buttons & (32 | 2)) && this.tool !== "eraser") {
			this.toolBeforeEraser = this.tool;
			this.tool = "eraser";
		}
		this.startDraw(e, x, y);
	}

	private endHold() { if (this.hold) { window.clearTimeout(this.hold.timer); this.hold = null; } }

	private fireHold(id: number) {
		const h = this.hold;
		this.hold = null;
		if (!h || h.id !== id || this.touches.size !== 1 || this.drawPointer !== null || performance.now() - this.lastPenAt < HOLD_PEN_QUIET_MS) return;
		// the finger is still down: it no longer pans or taps
		this.tap = null; this.gesture = null; this.perf.interacting = false;
		this.openContextMenu(h.x, h.y);
	}

	/** the menu's target: the selection if the point is on it, else the box, text, shape or picture there (now selected), else nothing */
	private openContextMenu(sx: number, sy: number) {
		const [wx, wy] = this.toWorld(sx, sy), b = this.selBox && this.selOutline(this.selBox);
		if (!(this.selection.length && b && wx >= b.x0 && wx <= b.x1 && wy >= b.y0 && wy <= b.y1)) {
			const s = this.linkAtWorld(wx, wy) ?? this.shapeAtWorld(wx, wy, true);
			if (s) this.selectShape(s); else this.clearSelection();
		}
		this.onContextMenu(sx, sy);
	}

	private startGesture() {
		const pts = [...this.touches.values()];
		if (pts.length === 0) { this.gesture = null; this.perf.interacting = false; return; }
		// pen mode: one finger does nothing (a tap still opens a link box); two fingers pan and zoom
		if (pts.length < 2 && this.inPenMode() && !this.panMode) { this.gesture = null; this.perf.interacting = false; return; }
		this.perf.interacting = true;
		const sx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
		const sy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
		const d = pts.length >= 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
		const [wx, wy] = this.toWorld(sx, sy);
		const kind = pts.length >= 2 ? "pinch" : "pan";
		const p0: [number, number] = [pts[0].x, pts[0].y];
		const p1: [number, number] = pts.length >= 2 ? [pts[1].x, pts[1].y] : p0;
		const noZoom = !this.touchDraws && pts.some((p) => p.t - this.lastPenAt < ZOOM_COOLDOWN_MS);
		this.gesture = { kind, mode: "unsure", sx, sy, d, cam: { ...this.cam }, wx, wy, p0, p1, noZoom };
	}

	private onMove(e: PointerEvent) {
		this.logEvent("m", e);
		if (this.mousePan && e.pointerId === this.mousePan.id) {
			const [x, y] = this.local(e);
			this.cam.x = this.mousePan.cam.x + (x - this.mousePan.x);
			this.cam.y = this.mousePan.cam.y + (y - this.mousePan.y);
			this.camChanged(false);
			return;
		}
		if (this.touches.has(e.pointerId) && this.drawPointer !== e.pointerId) {
			const [x, y] = this.local(e);
			const t = this.touches.get(e.pointerId)!;
			t.x = x; t.y = y;
			if (this.hold && (this.hold.id !== e.pointerId || Math.hypot(x - this.hold.x, y - this.hold.y) > HOLD_MOVE_PX)) this.endHold();
			if (this.tap && (this.tap.id !== e.pointerId || Math.hypot(x - this.tap.x, y - this.tap.y) > 10)) this.tap = null;
			this.updateGesture();
			return;
		}
		if (e.pointerId !== this.drawPointer) {
			if (e.pointerType === "mouse" && this.drawPointer === null) this.lastPointer = this.local(e); // hover
			// the eraser icon follows a hovering mouse; a hovering pencil shows nothing (the circle only appears while it touches)
			if (this.drawPointer === null && e.pointerType === "mouse" && this.tool === "eraser" && !this.panMode) {
				this.eraserAt = this.local(e); this.eraserTrail = [];
				this.drawEraser();
			}
			return;
		}
		const evs = !exp.noCoalesced && e.getCoalescedEvents ? e.getCoalescedEvents() : [];
		const list = evs.length ? evs : [e];
		const r = this.live.getBoundingClientRect();
		if (!this.oldestPending) this.oldestPending = list[0].timeStamp || e.timeStamp;
		// samples already drawn with the previous event are skipped (seen on iPad: a b c, then a b c d)
		let from = 0;
		const prev = this.lastBatch;
		if (prev.length && list.length * 2 >= prev.length) {
			from = prev.length / 2;
			for (let i = 0; i < prev.length; i += 2) if (list[i / 2].clientX !== prev[i] || list[i / 2].clientY !== prev[i + 1]) { from = 0; break; }
		}
		this.lastBatch = [];
		for (const ev of list) this.lastBatch.push(ev.clientX, ev.clientY);
		this.perf.strokeEvts += list.length - from;
		const pen = this.drawPointerType === "pen";
		for (let i = from; i < list.length; i++) {
			const ev = list[i], x = ev.clientX - r.left, y = ev.clientY - r.top;
			if (pen && !this.penSampleOk(x, y, ev.timeStamp || e.timeStamp)) continue;
			this.drawMove(x, y);
		}
		this.drawMoveEnd();
	}

	private updateGesture() {
		const g = this.gesture;
		if (!g) return;
		const pts = [...this.touches.values()];
		const sx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
		const sy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
		// one finger: pan only once it has really moved, so a resting palm or fingertip doesn't nudge the page
		if (g.kind === "pan" && g.mode === "unsure") {
			if (Math.hypot(sx - g.sx, sy - g.sy) <= PAN_START_PX) return;
			g.mode = "pan";
			if (!this.touchDraws && !this.panMode) this.onFingerPan();
		}
		let z = g.cam.z;
		if (g.kind === "pinch" && pts.length >= 2 && g.d > 0) {
			const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
			const canZoom = !this.zoomLocked && !this.panMode && !g.noZoom;
			const spread = Math.abs(d - g.d);
			// a real pinch moves both fingers; a palm's contacts change size and split while one stays put
			const bothMoved = Math.min(Math.hypot(pts[0].x - g.p0[0], pts[0].y - g.p0[1]), Math.hypot(pts[1].x - g.p1[0], pts[1].y - g.p1[1])) > PINCH_EACH_PX;
			if (g.mode === "unsure") {
				if (canZoom && spread > PINCH_ZOOM_PX && bothMoved) g.mode = "zoom";
				else if (Math.hypot(sx - g.sx, sy - g.sy) > PINCH_PAN_PX) g.mode = "pan";
				else return; // not decided yet: the view holds still
			} else if (g.mode === "pan" && canZoom && spread > PAN_TO_ZOOM_PX && bothMoved) {
				// a deliberate pinch during a pan: zoom from here, without a jump
				g.mode = "zoom"; g.cam = { ...this.cam }; g.d = d;
				[g.wx, g.wy] = this.toWorld(sx, sy);
			}
			if (g.mode === "zoom" && canZoom) z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, g.cam.z * (d / g.d)));
		}
		this.cam.z = z;
		this.cam.x = sx - g.wx * z;
		this.cam.y = sy - g.wy * z;
		this.camChanged(g.mode === "zoom");
	}

	private onUp(e: PointerEvent, cancelled: boolean) {
		this.logEvent(cancelled ? "c" : "u", e);
		if (e.pointerType === "pen") { this.lastPenAt = performance.now(); this.lastPenPt = this.local(e); }
		this.endHold();
		if (this.mousePan && e.pointerId === this.mousePan.id) {
			const p = this.mousePan, [mx, my] = this.local(e);
			this.mousePan = null; this.perf.interacting = false; this.onChange();
			if (p.menu && !cancelled && Math.hypot(mx - p.x, my - p.y) < 4) this.openContextMenu(mx, my);
			return;
		}
		if (this.touches.has(e.pointerId) && this.drawPointer !== e.pointerId) {
			const tap = this.tap;
			this.tap = null;
			if (tap && tap.id === e.pointerId && !cancelled && performance.now() - tap.t < 500) {
				const l = this.noteLinkAt(tap.x, tap.y);
				const penNear = this.drawPointer !== null || performance.now() - this.lastPenAt < 800 || tap.t - this.lastPenAt < 800;
				if (l && !penNear) this.onLinkOpen(l.link!.target);
			}
			this.touches.delete(e.pointerId);
			this.startGesture(); // re-anchor with remaining fingers
			if (!this.gesture) this.onChange(); // camera saved
			return;
		}
		if (e.pointerId !== this.drawPointer) return;
		this.touches.delete(e.pointerId);
		const ghost = e.pointerType === "pen" && !cancelled && this.ghostStroke();
		if (ghost) this.logSnap(ghost);
		if (cancelled || ghost) this.cancelDraw();
		else this.endDraw();
		if (e.pointerType === "pen" && !cancelled && !ghost) { this.penUpPt = this.local(e); this.penUpAt = performance.now(); }
		// the first pen stroke, then one in every 150, is logged as a baseline (what ordinary input looks like)
		if (this.penLogOn && e.pointerType === "pen" && this.penLogBaseline++ % 150 === 0) this.logSnap("baseline: an ordinary stroke");
		if (this.toolBeforeEraser) { this.tool = this.toolBeforeEraser; this.toolBeforeEraser = null; }
	}

	/**
	 * Ghost sample filter: false = don't draw this pen sample. A sample that jumps impossibly far is held back; the next
	 * one shows which was wrong. Back near the stroke: the far sample was a ghost. Still far, at the very start of a
	 * stroke: the pen-down point was the ghost, so the stroke starts over where the pen really is.
	 */
	private penSampleOk(x: number, y: number, t: number): boolean {
		const f = this.pf;
		if (f.skip > 0) {
			if (--f.skip === 0) {
				f.lx = x; f.ly = y; f.lt = t;
				if (f.restart) { f.restart = false; this.restartStroke(x, y); }
			}
			return false;
		}
		if (f.pend) {
			const p = f.pend, back = Math.hypot(x - f.lx, y - f.ly) <= Math.hypot(x - p.x, y - p.y);
			f.pend = null;
			if (back) { f.skip = SETTLE; this.logSnap("ghost sample dropped"); return false; }
			if (f.n < 3) { f.restart = true; f.skip = SETTLE; this.logSnap("ghost pen-down: stroke restarted"); return false; }
			// well into a stroke and the pen stays there: not the ghost pattern, keep it
			f.lx = x; f.ly = y; f.lt = t; f.n++;
			return true;
		}
		const d = Math.hypot(x - f.lx, y - f.ly);
		if (d > JUMP_PX && d / Math.max(t - f.lt, 4) > JUMP_SPEED) { f.pend = { x, y }; return false; }
		f.lx = x; f.ly = y; f.lt = t; f.n++;
		return true;
	}

	/** the stroke so far was drawn from a ghost pen-down: begin it again at this screen point */
	private restartStroke(x: number, y: number) {
		const [wx, wy] = this.toWorld(x, y);
		if (this.tool === "pen" && !this.moving && !this.resizing && !this.arrowEdit) {
			this.livePts = [wx, wy]; this.lastRecorded = [wx, wy]; this.mergeNext = false; this.penTap = null;
			this.clearLive();
		} else if (this.tool === "lasso" && !this.moving && !this.resizing && !this.arrowEdit) this.lassoPts = [wx, wy];
	}

	/** at pen-up: was this whole stroke a ghost? Returns why, or "" for real ink. */
	private ghostStroke(): string {
		const f = this.pf;
		if (this.tool !== "pen" || this.moving || this.resizing || this.arrowEdit || this.penTap) return "";
		// the pen-down point was a ghost and the pen lifted before the stroke could start over
		if (f.restart) return "ghost stroke dropped (pen-down was a ghost)";
		if (this.livePts.length > 4 || f.n > 3) return "";
		const p = this.livePts, n = p.length;
		if (n === 4 && Math.hypot(p[2] - p[0], p[3] - p[1]) * this.cam.z > 3) return "";
		const now = performance.now();
		if (now - f.t0 > DOT_MS || now - this.penUpAt > DOT_RECENT_MS) return "";
		const ax = Math.abs(f.dx - this.penUpPt[0]), ay = Math.abs(f.dy - this.penUpPt[1]);
		const level = (ax < DOT_ALIGN_PX && ay > DOT_FAR_PX) || (ay < DOT_ALIGN_PX && ax > DOT_FAR_PX);
		// a suspect sample was still waiting when the pen lifted: the "stroke" was a ghost point and a jump
		return level || f.pend ? "ghost dot dropped" : "";
	}

	/**
	 * Developer mode: remember a raw pointer event. Row: [ms, kind (d/m/u/c), pointer type initial, pointer id, x, y,
	 * then for a move its extra samples as [ms before the event, x, y, pointer id if different]].
	 */
	private logEvent(kind: string, e: PointerEvent) {
		if (!this.penLogOn) return;
		if (kind === "m" && e.pointerType === "pen") {
			const st = this.penStats;
			st.moves++;
			if (e.timeStamp === st.lastT && e.clientX === st.lastX && e.clientY === st.lastY) st.dupMoves++;
			st.lastT = e.timeStamp; st.lastX = e.clientX; st.lastY = e.clientY;
		}
		const r1 = (v: number) => Math.round(v * 10) / 10;
		const row: unknown[] = [r1(e.timeStamp), kind, e.pointerType.charAt(0), e.pointerId, r1(e.clientX), r1(e.clientY)];
		if (kind === "m" && e.getCoalescedEvents) {
			for (const c of e.getCoalescedEvents()) {
				const s = [r1(e.timeStamp - c.timeStamp), r1(c.clientX), r1(c.clientY)];
				if (c.pointerId !== e.pointerId) s.push(c.pointerId);
				row.push(s);
			}
		}
		this.penLog.push(row);
		if (this.penLog.length > PEN_LOG_EVENTS) this.penLog.shift();
	}

	/** Developer mode: keep the recent raw events under a reason, a moment later so what followed is included too */
	private logSnap(why: string) {
		if (!why.startsWith("baseline")) this.penStats.dropped++;
		if (!this.penLogOn) return;
		const at = new Date().toISOString(), t = Math.round(performance.now());
		window.clearTimeout(this.penLogTimer);
		const snap: PenLogSnap = { why, at, t, tool: this.tool, events: [] };
		this.penLogSnaps.push(snap);
		if (this.penLogSnaps.length > PEN_LOG_SNAPS) this.penLogSnaps.shift();
		this.penLogTimer = window.setTimeout(() => {
			for (const s of this.penLogSnaps) if (!s.events.length) s.events = this.penLog.slice();
			this.onPenLog(this.penLogSnaps);
		}, 400);
	}

	private inPenMode() { return this.penMode && !this.touchDraws && this.penOnly(); }

	/** leave pen mode: one finger pans again, until the pen next touches the page */
	exitPenMode() { if (!this.penMode) return; this.penMode = false; this.onPenModeChange(false); }

	private onWheel(e: WheelEvent) {
		e.preventDefault();
		const [x, y] = this.local(e);
		if (e.ctrlKey || e.metaKey) {
			if (this.zoomLocked) return;
			const [wx, wy] = this.toWorld(x, y);
			const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.cam.z * Math.exp(-e.deltaY * 0.01)));
			this.cam.z = z; this.cam.x = x - wx * z; this.cam.y = y - wy * z;
			this.camChanged(true);
		} else {
			this.cam.x -= e.deltaX; this.cam.y -= e.deltaY;
			this.camChanged(false);
		}
		this.scheduleCamSave();
	}

	private camSaveTimer = 0;
	private scheduleCamSave() {
		window.clearTimeout(this.camSaveTimer);
		this.camSaveTimer = window.setTimeout(() => this.onChange(), 1000);
	}

	private camChanged(zoom: boolean) {
		if (zoom) this.lastZoomAt = performance.now();
		// overlay + live depend on camera
		this.drawOverlay();
		if (this.drawPointer === null) this.clearLive();
		this.requestFrame();
	}

	setZoom(z: number) {
		const cx = this.cssW / 2, cy = this.cssH / 2;
		const [wx, wy] = this.toWorld(cx, cy);
		this.cam.z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
		this.cam.x = cx - wx * this.cam.z; this.cam.y = cy - wy * this.cam.z;
		this.camChanged(true);
		this.scheduleCamSave();
	}

	// ---------- tools ----------
	private startDraw(e: PointerEvent, x: number, y: number) {
		this.drawPointer = e.pointerId;
		this.drawPointerType = e.pointerType;
		this.pf = { lx: x, ly: y, lt: e.timeStamp, n: 0, skip: 0, restart: false, pend: null, dx: x, dy: y, t0: performance.now() };
		this.lastBatch = [];
		const [wx, wy] = this.toWorld(x, y);
		// a selection (lasso, or a link box picked with a pencil tap): handle = resize, inside = move
		if (this.tool !== "eraser" && this.selection.length && this.selBox) {
			const ar = this.selectedArrow();
			const h = ar && this.arrowHandleAt(ar, x, y);
			if (ar && h) { this.beginArrowEdit(ar, h); return; }
			const box = this.selectedFrame();
			if (box && box.shape?.kind !== "text" && this.onHandle(box, x, y)) { this.beginResize(box); return; }
			// grab zone: the outline plus a margin in screen px, so a thin line can be picked up at any zoom
			const o = this.selOutline(this.selBox), m = GRAB_MARGIN_PX / this.cam.z;
			if (wx >= o.x0 - m && wx <= o.x1 + m && wy >= o.y0 - m && wy <= o.y1 + m) { this.moveVel = { x: 0, y: 0, lx: x, ly: y, dir: null }; this.beginMove(wx, wy); return; }
			this.clearSelection();
		}
		if (this.tool !== "lasso") this.onWriting(true);
		if (this.tool === "pen") {
			this.livePts = [wx, wy];
			this.lastRecorded = [wx, wy]; this.mergeNext = false;
			this.perf.strokeEvts = 0; this.perf.strokeDraws = 0; this.perf.strokeStart = performance.now(); this.oldestPending = 0;
			this.clearLive();
			// on a picture the pen always writes (a dot must not select it): pick a picture with a lasso tap
			const at = e.pointerType !== "touch" ? this.linkAtWorld(wx, wy) : null;
			const box = at && !isImage(at) ? at : null;
			this.penTap = box ? { sx: x, sy: y, box } : null;
			if (!box) this.drawLiveStroke();
		} else if (this.tool === "shape" || this.tool === "text") {
			this.draft = { x0: wx, y0: wy, sx: x, sy: y, ghost: null };
			this.clearLive();
		} else if (this.tool === "eraser") {
			this.erased = [];
			this.eraserAt = [x, y]; this.eraserTrail = [x, y];
			this.eraseAt(wx, wy);
			this.drawEraser();
		} else {
			this.lassoPts = [wx, wy];
		}
	}

	private drawMove(x: number, y: number) {
		const [wx, wy] = this.toWorld(x, y);
		if (this.resizing) {
			const r = this.resizing, min = r.box.link ? MIN_LINK : MIN_RECT;
			r.x = Math.max(r.ax + min, wx); r.y = Math.max(r.ay + min, wy);
			if (isImage(r.box)) {
				// a picture keeps its shape: the corner follows the pen along the picture's diagonal
				const o = rectOf(r.box), ow = o.x1 - o.x0, oh = o.y1 - o.y0;
				const k = Math.max((wx - r.ax) / ow, (wy - r.ay) / oh, MIN_IMAGE / Math.min(ow, oh));
				r.x = r.ax + ow * k; r.y = r.ay + oh * k;
			}
			r.ghost = this.ghostBox(r.box, r.ax, r.ay, r.x, r.y);
			this.selBox = r.ghost.bbox;
			const g = r.ghost, uid = r.box.uid;
			this.followGhosts = this.followers.map((f) => this.rerouted(f, (id) => (id === uid ? rectOf(g) : this.rectFor(id))));
			return;
		}
		if (this.arrowEdit) {
			this.arrowEdit.ghost = this.editedArrow(this.arrowEdit.arrow, this.arrowEdit.which, wx, wy);
			this.selBox = this.arrowEdit.ghost.bbox;
			return;
		}
		if (this.draft) {
			const d = this.draft;
			d.ghost = this.tool === "text" || Math.hypot(x - d.sx, y - d.sy) < 6 ? null : this.shapeFrom(d.x0, d.y0, wx, wy);
			return;
		}
		if (this.moving) {
			const v = this.moveVel;
			v.x = v.x * 0.7 + (x - v.lx) * 0.3; v.y = v.y * 0.7 + (y - v.ly) * 0.3;
			v.lx = x; v.ly = y;
			// a direction sticks until the pen clearly goes the other way, so pausing to line up keeps the lines
			if (Math.hypot(v.x, v.y) > 0.8) {
				if (Math.abs(v.y) > Math.abs(v.x) * 1.3) v.dir = "h";
				else if (Math.abs(v.x) > Math.abs(v.y) * 1.3) v.dir = "v";
			}
			this.moving.dx = wx - this.moving.sx; this.moving.dy = wy - this.moving.sy;
			if (this.followers.length) this.followGhosts = this.followers.map((f) => this.rerouted(f, this.movedRectFor(this.moving!.dx, this.moving!.dy)));
			return;
		}
		if (this.tool === "pen") {
			// on a link box: ink starts only once the pen really moves (writing inside a box still works)
			if (this.penTap && Math.hypot(x - this.penTap.sx, y - this.penTap.sy) > 6) this.penTap = null;
			const n = this.livePts.length;
			if (exp.tlFilter) {
				// tldraw: round to 0.01; a point < 1 screen px from the last recorded one replaces it instead of adding
				const rx = Math.round(wx * 100) / 100, ry = Math.round(wy * 100) / 100;
				if (this.mergeNext && n >= 4) { this.livePts[n - 2] = rx; this.livePts[n - 1] = ry; }
				else this.livePts.push(rx, ry);
				if (Math.hypot(wx - this.lastRecorded[0], wy - this.lastRecorded[1]) >= 1 / this.cam.z) { this.lastRecorded = [wx, wy]; this.mergeNext = false; }
				else this.mergeNext = true;
			} else if (this.livePts[n - 2] !== wx || this.livePts[n - 1] !== wy) this.livePts.push(wx, wy);
		} else if (this.tool === "eraser") {
			this.eraserAt = [x, y];
			this.eraserTrail.push(x, y);
			if (this.eraserTrail.length > 2 * TRAIL_POINTS) this.eraserTrail.splice(0, this.eraserTrail.length - 2 * TRAIL_POINTS);
			this.eraseAt(wx, wy);
		} else if (this.boxSelect) {
			const sx = this.lassoPts[0], sy = this.lassoPts[1];
			this.lassoPts = [sx, sy, wx, sy, wx, wy, sx, wy];
		} else {
			this.lassoPts.push(wx, wy);
		}
	}

	private mergeNext = false;
	private lastRecorded: [number, number] = [0, 0];

	private drawMoveEnd() {
		if (this.moving || this.resizing || this.arrowEdit) this.drawOverlay();
		else if (this.draft) this.drawDraft();
		else if (this.tool === "pen") { if (!this.penTap) this.scheduleLive(); }
		else if (this.tool === "lasso") { this.drawLasso(); this.updateHint(); }
		else if (this.tool === "eraser") this.drawEraser();
	}

	private cancelDraw() {
		this.onWriting(false);
		this.penTap = null;
		if (this.tool === "eraser" || this.moving || this.resizing || this.arrowEdit) this.endDraw();
		this.draft = null;
		this.drawPointer = null; this.drawPointerType = "";
		this.livePts = []; this.lassoPts = [];
		this.clearHint();
		this.eraserTrail = []; this.eraserAt = null;
		this.clearLive();
	}

	private endDraw() {
		const tool = this.tool, ptype = this.drawPointerType;
		this.onWriting(false);
		this.drawPointer = null; this.drawPointerType = "";
		if (this.resizing) { this.endResize(); return; }
		if (this.arrowEdit) { this.endArrowEdit(); return; }
		if (this.moving) { this.endMove(); return; }
		if (this.draft) {
			const d = this.draft;
			this.draft = null;
			this.clearLive();
			if (d.ghost) {
				this.addStrokes([d.ghost]);
				this.push({ type: "add", strokes: [d.ghost] });
			} else {
				// a tap with the shape tool: select the shape under it
				const s = this.shapeAtWorld(d.x0, d.y0, tool !== "text");
				if (tool === "text") {
					// the text tool: tap a box or text to type in it, anywhere else for new text
					if (s && (s.shape?.kind === "rect" || s.shape?.kind === "text")) { this.selectShape(s); this.onEditText(s); }
					else this.newTextAt(d.x0, d.y0);
				} else if (s) this.selectShape(s);
			}
			return;
		}
		if (tool === "pen") {
			window.cancelAnimationFrame(this.liveRaf); this.liveRaf = 0;
			const dur = (performance.now() - this.perf.strokeStart) / 1000;
			if (dur > 0.15) { this.perf.evtRate.push(this.perf.strokeEvts / dur); this.perf.drawRate.push(this.perf.strokeDraws / dur); }
			// pencil tap on a link box: select it (tldraw: the pen edits, a finger opens); no dot
			const tapped = this.penTap?.box ?? null;
			this.penTap = null;
			if (tapped) {
				this.livePts = [];
				this.clearLive();
				this.selectLink(tapped);
				return;
			}
			if (this.livePts.length >= 2) {
				const raw = new Float32Array(this.livePts);
				// compact ink: keep the smoothed, simplified line instead of every pen sample
				const s = live.settings.compactInk
					? Object.assign(this.store.create(this.color, this.size, compactPoints(raw, this.size)), { smooth: true })
					: this.store.create(this.color, this.size, raw);
				this.lastPenStroke = s;
				try { this.addStrokes([s]); } finally { this.lastPenStroke = null; }
				this.push({ type: "add", strokes: [s] });
			}
			this.livePts = [];
			// addStrokes composed the ink layer in this same task, so clearing live now can't flicker
			this.clearLive();
		} else if (tool === "eraser") {
			if (this.erased.length) this.push({ type: "remove", strokes: this.erased });
			this.erased = [];
			this.drawOverlay();
			// the icon stays only for a hovering mouse; a pen that hovers brings it back on its own
			this.eraserTrail = [];
			if (ptype !== "mouse") this.eraserAt = null;
			this.drawEraser();
		} else {
			this.finishLasso();
			this.clearLive();
		}
	}

	private union(strokes: Stroke[]): Rect | null {
		if (!strokes.length) return null;
		const r = { ...strokes[0].bbox };
		for (const s of strokes) {
			if (s.bbox.x0 < r.x0) r.x0 = s.bbox.x0; if (s.bbox.y0 < r.y0) r.y0 = s.bbox.y0;
			if (s.bbox.x1 > r.x1) r.x1 = s.bbox.x1; if (s.bbox.y1 > r.y1) r.y1 = s.bbox.y1;
		}
		return r;
	}

	private addStrokes(strokes: Stroke[]) {
		const pics = strokes.filter(isImage);
		this.needImages(pics);
		for (const s of strokes) {
			this.store.add(s);
			// a picture goes under the ink: its tiles are painted again instead of adding it on top
			if (isImage(s)) this.tiles.invalidate(s.bbox, this.isTileVisible); else this.tiles.addStroke(s);
		}
		if (pics.length) { this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0; }
		else if (exp.crisp && this.crisp.ctx) {
			if (this.crisp.valid) { this.setWorldTransform(this.crisp.ctx); for (const s of strokes) paintStroke(this.crisp.ctx, s); }
			else if (this.crisp.job) this.crisp.job.push(...strokes);
		}
		this.compose(false); this.requestFrame();
		this.onChange(); this.onEdit();
		if (!this.moving && !this.resizing && strokes.some((s) => s.link)) this.onLinksChanged([]);
	}

	private removeStrokes(strokes: Stroke[]) {
		for (const s of strokes) this.store.remove(s);
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		const r = this.union(strokes);
		if (r) this.tiles.invalidate(r, this.isTileVisible);
		this.compose(false); this.requestFrame();
		this.onChange(); this.onEdit();
		const gone = strokes.filter((s) => s.link).map((s) => s.link!.target);
		if (gone.length) this.onLinksChanged(gone);
	}

	private eraseAt(wx: number, wy: number) {
		const rad = ERASER_PX / this.cam.z;
		const cands = this.store.query({ x0: wx - rad, y0: wy - rad, x1: wx + rad, y1: wy + rad });
		// pictures aren't erased: the eraser is for what's written on them
		const hit = cands.filter((s) => !isImage(s) && hitStroke(s, wx, wy, rad));
		if (!hit.length) return;
		this.erased.push(...hit);
		this.removeStrokes(hit);
		this.drawOverlay();
	}

	private polyBounds(poly: number[]): Rect {
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		for (let i = 0; i < poly.length; i += 2) {
			x0 = Math.min(x0, poly[i]); x1 = Math.max(x1, poly[i]); y0 = Math.min(y0, poly[i + 1]); y1 = Math.max(y1, poly[i + 1]);
		}
		return { x0, y0, x1, y1 };
	}

	/** a lasso this small is a tap (picks the link box under it), not a loop */
	private isLassoTap(poly: number[], r: Rect) { return poly.length < 6 || Math.max(r.x1 - r.x0, r.y1 - r.y0) * this.cam.z < 6; }

	/** while the lasso is drawn: show which strokes it would pick (tldraw shows the same), checked a few times a second */
	private updateHint() {
		const now = performance.now();
		if (now - this.hintAt < Math.max(40, this.hintMs * 4)) return;
		this.hintAt = now;
		let poly = this.lassoPts;
		const r = this.polyBounds(poly);
		let next: Stroke[] = [];
		if (!this.isLassoTap(poly, r)) {
			// a coarser loop (at most ~80 corners) is plenty for a preview; lifting the pen uses the full one
			const k = Math.max(1, Math.ceil(poly.length / 160));
			if (k > 1) { const p: number[] = []; for (let i = 0; i < poly.length; i += 2 * k) p.push(poly[i], poly[i + 1]); poly = p; }
			next = this.strokesInPoly(poly, r);
		}
		this.hintMs = performance.now() - now;
		if (next.length === this.hint.length && next.every((s, i) => s === this.hint[i])) return;
		this.hint = next;
		this.drawOverlay();
	}

	private clearHint() { if (this.hint.length) { this.hint = []; this.drawOverlay(); } }

	private finishLasso() {
		const poly = this.lassoPts;
		this.lassoPts = [];
		this.hint = [];
		if (!poly.length) { this.drawOverlay(); return; }
		const r = this.polyBounds(poly);
		// a tap with the lasso: pick the link box under it
		if (this.isLassoTap(poly, r)) {
			this.drawOverlay();
			const l = this.linkAtWorld(poly[0], poly[1]) ?? this.shapeAtWorld(poly[0], poly[1], true);
			if (l) this.selectShape(l);
			return;
		}
		this.setSelection(this.strokesInPoly(poly, r));
	}

	/** strokes inside a lasso: link boxes by their centre, ink when at least half its points are in */
	private strokesInPoly(poly: number[], r: Rect): Stroke[] {
		const sel: Stroke[] = [];
		for (const s of this.store.query(r)) {
			if (s.link) {
				if (pointInPoly((s.bbox.x0 + s.bbox.x1) / 2, (s.bbox.y0 + s.bbox.y1) / 2, poly)) sel.push(s);
				continue;
			}
			let inside = 0, total = 0;
			const p = s.shape ? shapePoly(s) : s.pts;
			const step = Math.max(2, Math.floor(p.length / 40) * 2);
			for (let i = 0; i < p.length; i += step) { total++; if (pointInPoly(p[i], p[i + 1], poly)) inside++; }
			if (inside / total >= 0.5) sel.push(s);
		}
		return sel;
	}

	private setSelection(sel: Stroke[]) {
		this.selection = sel;
		this.selBox = this.union(sel);
		this.drawOverlay();
		this.onSelectionChange(sel.length);
	}

	clearSelection() { if (this.selection.length || this.selBox) this.setSelection([]); }

	private beginMove(wx: number, wy: number) {
		this.moving = { sx: wx, sy: wy, dx: 0, dy: 0 };
		this.moveStartAt = performance.now();
		// lift strokes off the tiles; they ride on the overlay while dragging
		for (const s of this.selection) this.store.remove(s);
		this.liftFollowers(this.selection);
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		const r = this.union(this.selection);
		if (r) this.tiles.invalidate(r, this.isTileVisible);
		this.compose(false);
		this.drawOverlay();
	}

	private endMove() {
		const m = this.moving!;
		this.moving = null;
		this.landFollowers();
		for (const s of this.selection) this.store.translate(s, m.dx, m.dy);
		this.addStrokes(this.selection);
		// a quick tap on a selected box (not a drag): type its label
		const frame = !m.dx && !m.dy && performance.now() - this.moveStartAt < 350 ? this.selectedFrame() : null;
		if (frame?.shape?.kind === "rect" || frame?.shape?.kind === "text") { this.setSelection(this.selection); this.onEditText(frame); return; }
		if (m.dx || m.dy) {
			const move: UndoEntry = { type: "move", strokes: [...this.selection], dx: m.dx, dy: m.dy };
			const fix = this.fixArrows(this.selection);
			this.push(fix.removed.length ? { type: "multi", entries: [move, { type: "swap", ...fix }] } : move);
			this.selection = this.selection.map((s) => fix.swapped.get(s) ?? s);
		}
		this.setSelection(this.selection);
	}

	private moveStartAt = 0;

	// ---------- typed labels ----------
	/** start typing a box's label: it leaves the page (the overlay draws it without the label) until endTextEdit */
	beginTextEdit(box: Stroke): boolean {
		if (this.textEdit) return false;
		if (box === this.pendingText) {
			this.pendingText = null;
			this.textEdit = box; this.textNew = true;
			this.drawOverlay();
			return true;
		}
		if ((box.shape?.kind !== "rect" && box.shape?.kind !== "text") || !this.store.strokes.has(box.id)) return false;
		this.textNew = false;
		this.clearSelection();
		this.textEdit = box;
		this.store.remove(box);
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		this.tiles.invalidate(box.bbox, this.isTileVisible);
		this.compose(false);
		this.drawOverlay();
		return true;
	}

	/** tap with the shape tool on an empty spot: new free text there (the first line centred on the tap) */
	private newTextAt(wx: number, wy: number) {
		const fs = this.size <= 3 ? 18 : this.size <= 4.5 ? 24 : this.size <= 6 ? 36 : 44; // tldraw's text sizes
		const y0 = wy - (fs * LABEL_LINE) / 2;
		this.pendingText = this.store.create(this.color, this.size, new Float32Array([wx, y0, wx + fs, y0 + fs * LABEL_LINE]), undefined, { shape: { kind: "text", text: "", fs } });
		this.onEditText(this.pendingText);
	}

	/** widest line of a text, in world units */
	private textWidth(text: string, fs: number): number {
		if (!this.measureCtx) this.measureCtx = createEl("canvas").getContext("2d");
		const ctx = this.measureCtx!;
		ctx.font = `${fs}px ${LABEL_FONT}`;
		let w = 0;
		for (const l of text.split("\n")) w = Math.max(w, ctx.measureText(l).width);
		return w;
	}

	/**
	 * Where the text being typed sits, in CSS px: its box, font size and colour. Free text (`free`) is left-aligned from
	 * the top and as wide as `value` (what's typed so far); a box's label is centred in the box.
	 */
	textEditScreen(value = ""): null | { x0: number; y0: number; x1: number; y1: number; fs: number; pad: number; line: number; color: string; font: string; free: boolean } {
		const b = this.textEdit;
		if (!b) return null;
		const r = rectOf(b), z = this.cam.z, free = b.shape?.kind === "text", fs = labelSize(b);
		const x1 = free && !(b.shape?.kind === "text" && b.shape.wrap) ? r.x0 + this.textWidth(value, fs) + fs : r.x1;
		return { x0: r.x0 * z + this.cam.x, y0: r.y0 * z + this.cam.y, x1: x1 * z + this.cam.x, y1: r.y1 * z + this.cam.y, fs: fs * z, pad: free ? 0 : LABEL_PAD * z, line: LABEL_LINE, color: b.color, font: LABEL_FONT, free };
	}

	/** finish typing: the box gets the label (taller if the text needs it; its arrows follow), one undo step; stays selected */
	endTextEdit(text: string) {
		const box = this.textEdit;
		if (!box) return;
		this.textEdit = null;
		const t = text.replace(/\s+$/, "");
		if (box.shape?.kind === "text") { this.endFreeText(box, t); return; }
		const sh = box.shape as Extract<ShapeInfo, { kind: "rect" }>;
		if (t === (sh.text ?? "")) { this.addStrokes([box]); this.selectLink(box); return; }
		const fs = labelSize(box), r = rectOf(box);
		let y1 = r.y1;
		if (t) {
			if (!this.measureCtx) this.measureCtx = createEl("canvas").getContext("2d");
			const ctx = this.measureCtx!;
			ctx.font = `${fs}px ${LABEL_FONT}`;
			const need = wrapLabel(ctx, t, Math.max(fs, r.x1 - r.x0 - 2 * LABEL_PAD)).length * fs * LABEL_LINE + 2 * LABEL_PAD;
			y1 = Math.max(r.y1, r.y0 + need);
		}
		const shape: ShapeInfo = t ? { kind: "rect", text: t, fs } : { kind: "rect" };
		const nb = this.store.create(box.color, box.size, new Float32Array([r.x0, r.y0, r.x1, y1]), undefined, { shape, uid: box.uid });
		this.addStrokes([nb]);
		const fix = y1 !== r.y1 ? this.fixArrows([nb]) : { removed: [], added: [] };
		this.push({ type: "swap", removed: [box, ...fix.removed], added: [nb, ...fix.added] });
		this.selectLink(nb);
	}

	/** free text typed: sized to fit (new → added, emptied → removed, changed → replaced; arrows follow); one undo step */
	private endFreeText(box: Stroke, t: string) {
		const isNew = this.textNew, sh = box.shape as Extract<ShapeInfo, { kind: "text" }>;
		this.textNew = false;
		if (!t) {
			if (isNew) { this.drawOverlay(); return; }
			this.push({ type: "remove", strokes: [box] });
			this.drawOverlay(); this.onChange(); this.onEdit();
			return;
		}
		if (!isNew && t === sh.text) { this.addStrokes([box]); this.selectLink(box); return; }
		const r = rectOf(box), fs = sh.fs;
		const pts = textBox(r.x0, r.y0, t, fs, sh.wrap ? r.x1 - r.x0 : undefined);
		const nb = this.store.create(box.color, box.size, pts, undefined, { shape: { ...sh, text: t }, uid: box.uid });
		this.addStrokes([nb]);
		if (isNew) this.push({ type: "add", strokes: [nb] });
		else {
			const fix = this.fixArrows([nb]);
			this.push({ type: "swap", removed: [box, ...fix.removed], added: [nb, ...fix.added] });
		}
		this.selectLink(nb);
	}

	// ---------- shapes ----------
	/** the rectangle of a shape on the page, by lasting id */
	private rectFor = (id: number): Rect | null => { const t = this.store.target(id); return t ? rectOf(t) : null; };

	/** rectFor while the selection is lifted and dragged by (dx, dy) */
	private movedRectFor(dx: number, dy: number) {
		const moved = new Map<number, Stroke>();
		for (const s of this.selection) if (s.uid) moved.set(s.uid, s);
		return (id: number): Rect | null => {
			const s = moved.get(id);
			if (!s) return this.rectFor(id);
			const r = rectOf(s);
			return { x0: r.x0 + dx, y0: r.y0 + dy, x1: r.x1 + dx, y1: r.y1 + dy };
		};
	}

	/** a copy of an arrow sent along its (possibly moved) shapes; `info` swaps in new settings */
	private rerouted(a: Stroke, rectFor: (id: number) => Rect | null, info = a.shape as ArrowInfo): Stroke {
		return this.store.create(a.color, a.size, routeArrow(info, arrowEnds(a.pts), rectFor), undefined, { shape: info });
	}

	/** arrows attached to these strokes (and not among them) */
	private attachedTo(strokes: Stroke[]): Stroke[] {
		const uids = new Set<number>(), own = new Set(strokes);
		for (const s of strokes) if (s.uid) uids.add(s.uid);
		if (!uids.size) return [];
		const out: Stroke[] = [];
		for (const a of this.store.arrows) {
			const i = a.shape as ArrowInfo;
			if (!own.has(a) && ((i.a && uids.has(i.a.id)) || (i.b && uids.has(i.b.id)))) out.push(a);
		}
		return out;
	}

	/** take the arrows attached to these off the page while they're dragged; the overlay draws them following */
	private liftFollowers(strokes: Stroke[]) {
		this.followers = this.attachedTo(strokes);
		this.followGhosts = [];
		if (!this.followers.length) return;
		for (const f of this.followers) this.store.remove(f);
		const r = this.union(this.followers);
		if (r) this.tiles.invalidate(r, this.isTileVisible);
	}

	/** put lifted arrows back (fixArrows then re-routes them) */
	private landFollowers() {
		for (const f of this.followers) this.store.add(f);
		const r = this.union(this.followers);
		if (r) this.tiles.invalidate(r, this.isTileVisible);
		this.followers = []; this.followGhosts = [];
	}

	/**
	 * Shapes changed (already on the page in their new form): arrows attached to them follow, and arrows among them let
	 * go of shapes that didn't come along. Applied here; returns the swap for the undo step and old → new arrows.
	 */
	private fixArrows(changed: Stroke[]): { removed: Stroke[]; added: Stroke[]; swapped: Map<Stroke, Stroke> } {
		const removed: Stroke[] = [], added: Stroke[] = [], swapped = new Map<Stroke, Stroke>();
		const uids = new Set<number>();
		for (const s of changed) if (s.uid) uids.add(s.uid);
		for (const a of changed) {
			const i = a.shape?.kind === "arrow" ? a.shape : null;
			if (!i || ((!i.a || uids.has(i.a.id)) && (!i.b || uids.has(i.b.id)))) continue;
			const info: ArrowInfo = { ...i };
			if (i.a && !uids.has(i.a.id)) delete info.a;
			if (i.b && !uids.has(i.b.id)) delete info.b;
			const n = this.store.create(a.color, a.size, new Float32Array(a.pts), undefined, { shape: info });
			removed.push(a); added.push(n); swapped.set(a, n);
		}
		for (const a of this.attachedTo(changed)) {
			const n = this.rerouted(a, this.rectFor);
			removed.push(a); added.push(n); swapped.set(a, n);
		}
		if (removed.length) { this.removeStrokes(removed); this.addStrokes(added); }
		return { removed, added, swapped };
	}

	/** the shape tool's shape from (x0, y0) to (x1, y1); arrow ends inside a box or link box attach to it */
	private shapeFrom(x0: number, y0: number, x1: number, y1: number): Stroke {
		if (this.shapeKind === "rect") return this.store.create(this.color, this.size, new Float32Array([x0, y0, x1, y1]), undefined, { shape: { kind: "rect" } });
		const info: ArrowInfo = { kind: "arrow", heads: this.shapeKind === "line" ? 0 : 1, bend: 0 };
		if (this.shapeKind === "arrow" && this.elbowArrows) info.elbow = true;
		const ta = this.targetAt(x0, y0), tb = this.targetAt(x1, y1);
		if (ta) info.a = anchorIn(ta, x0, y0);
		if (tb && tb !== ta) info.b = anchorIn(tb, x1, y1);
		return this.store.create(this.color, this.size, routeArrow(info, [x0, y0, x1, y1], this.rectFor), undefined, { shape: info });
	}

	/** the topmost box or link box containing a world point */
	private targetAt(wx: number, wy: number, not?: Stroke): Stroke | null {
		const hits = this.store.query({ x0: wx - 1, y0: wy - 1, x1: wx + 1, y1: wy + 1 });
		for (let i = hits.length - 1; i >= 0; i--) {
			const s = hits[i];
			if (s === not || !isTarget(s) || !s.uid) continue;
			const r = rectOf(s);
			if (wx >= r.x0 && wx <= r.x1 && wy >= r.y0 && wy <= r.y1) return s;
		}
		return null;
	}

	/** what a tap at a world point picks: an arrow or box outline near it (or with `ink`, a stroke), else the box it's inside */
	shapeAtWorld(wx: number, wy: number, ink = false): Stroke | null {
		const rad = 10 / this.cam.z;
		const hits = this.store.query({ x0: wx - rad, y0: wy - rad, x1: wx + rad, y1: wy + rad });
		for (let i = hits.length - 1; i >= 0; i--) if ((hits[i].shape || (ink && !hits[i].link)) && hitStroke(hits[i], wx, wy, rad)) return hits[i];
		for (let i = hits.length - 1; i >= 0; i--) {
			const s = hits[i];
			if (s.shape?.kind !== "rect") continue;
			const r = rectOf(s);
			if (wx >= r.x0 && wx <= r.x1 && wy >= r.y0 && wy <= r.y1) return s;
		}
		return null;
	}

	/** select a shape: a box (or link box) with the ink inside it, an arrow on its own */
	selectShape(s: Stroke) {
		if (isTarget(s)) this.selectLink(s);
		else this.setSelection([s]);
	}

	/** the selection is one arrow: that arrow */
	selectedArrow(): Stroke | null {
		const s = this.selection.length === 1 ? this.selection[0] : null;
		return s?.shape?.kind === "arrow" ? s : null;
	}

	/** where the arrow's handles are: start, end, middle of the curve */
	private arrowHandles(a: Stroke): [number, number][] {
		const e = arrowEnds(a.pts);
		return [[e[0], e[1]], [e[2], e[3]], arrowPoint(a, 0.5)];
	}

	private arrowHandleAt(a: Stroke, sx: number, sy: number): "a" | "b" | "m" | null {
		const hs = this.arrowHandles(a), names = ["a", "b", "m"] as const;
		let best: "a" | "b" | "m" | null = null, bd = 22;
		hs.forEach(([wx, wy], i) => {
			const d = Math.hypot(wx * this.cam.z + this.cam.x - sx, wy * this.cam.z + this.cam.y - sy);
			if (d < bd) { bd = d; best = names[i]; }
		});
		return best;
	}

	private beginArrowEdit(a: Stroke, which: "a" | "b" | "m") {
		this.arrowEdit = { arrow: a, which, ghost: a };
		this.store.remove(a);
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		this.tiles.invalidate(a.bbox, this.isTileVisible);
		this.compose(false);
		this.drawOverlay();
	}

	/** the arrow with one handle dragged to (wx, wy): an end follows and attaches to the box under it; the middle bends it */
	private editedArrow(a: Stroke, which: "a" | "b" | "m", wx: number, wy: number): Stroke {
		const i = a.shape as ArrowInfo, p = arrowEnds(a.pts);
		if (which === "m") return this.rerouted(a, this.rectFor, { ...i, bend: bendFor(a, this.rectFor, wx, wy) });
		const info: ArrowInfo = { ...i };
		const other = which === "a" ? i.b : i.a;
		const t = this.targetAt(wx, wy);
		const bind: Bind | undefined = t && t.uid !== other?.id ? anchorIn(t, wx, wy) : undefined;
		if (which === "a") { if (bind) info.a = bind; else delete info.a; } else { if (bind) info.b = bind; else delete info.b; }
		const ends = which === "a" ? [wx, wy, p[2], p[3]] : [p[0], p[1], wx, wy];
		return this.store.create(a.color, a.size, routeArrow(info, ends, this.rectFor), undefined, { shape: info });
	}

	/** the selected arrow: right angles ↔ curve (one undo step); new arrows follow the last choice */
	toggleElbow(): boolean {
		const a = this.selectedArrow();
		if (!a) return false;
		const i = a.shape as ArrowInfo, info: ArrowInfo = { ...i, bend: 0 };
		if (i.elbow) delete info.elbow; else info.elbow = true;
		this.elbowArrows = !!info.elbow;
		const n = this.rerouted(a, this.rectFor, info);
		this.removeStrokes([a]); this.addStrokes([n]);
		this.push({ type: "swap", removed: [a], added: [n] });
		this.setSelection([n]);
		return true;
	}

	private endArrowEdit() {
		const e = this.arrowEdit!;
		this.arrowEdit = null;
		if (e.ghost === e.arrow) { this.addStrokes([e.arrow]); this.setSelection([e.arrow]); return; }
		this.addStrokes([e.ghost]);
		this.push({ type: "swap", removed: [e.arrow], added: [e.ghost] });
		this.setSelection([e.ghost]);
	}

	/**
	 * Page line: a straight vertical stroke `length` long, for splitting the canvas into columns ("pages").
	 * Placed at the middle of the view, its top level with the top of the existing ink, and left selected
	 * (lasso tool) so it can be dragged straight into place. Returns the stroke.
	 */
	addPageLine(length: number): Stroke {
		const v = this.worldView();
		let top = Infinity;
		for (const s of this.store.strokes.values()) if (s.bbox.y0 < top) top = s.bbox.y0 + s.size;
		if (!isFinite(top)) top = v.y0 + 40 / this.cam.z;
		const x = (v.x0 + v.x1) / 2;
		const n = Math.max(2, Math.ceil(length / 20) + 1), pts = new Float32Array(n * 2);
		for (let i = 0; i < n; i++) { pts[i * 2] = x; pts[i * 2 + 1] = top + (length * i) / (n - 1); }
		const s = this.store.create(this.color, this.size, pts);
		this.addStrokes([s]);
		this.push({ type: "add", strokes: [s] });
		this.tool = "lasso";
		this.setSelection([s]);
		return s;
	}

	selectionBounds(): Rect | null { return this.selection.length ? this.union(this.selection) : null; }
	contentBounds(): Rect | null { return this.union([...this.store.strokes.values()]); }
	viewSize(): [number, number] { return [this.cssW, this.cssH]; }

	/** "move selection to drawing": the strokes leave, a link box takes their place; one undo step */
	replaceWithLink(strokes: Stroke[], link: LinkInfo, center: [number, number], size: number): Stroke {
		this.clearSelection();
		const h = size / 2, [cx, cy] = center;
		const box = this.store.create(this.color, LINK_BORDER, new Float32Array([cx - h, cy - h, cx + h, cy + h]), { ...link });
		this.removeStrokes(strokes);
		this.addStrokes([box]);
		this.push({ type: "swap", removed: strokes, added: [box] });
		return box;
	}

	/** ink brought in from another drawing, shifted by (dx, dy); undoable */
	addFrom(strokes: Stroke[], dx: number, dy: number): Stroke[] {
		// boxes keep their ids (arrows coming along stay attached) unless one is already on this page
		const ids = new Map<number, number>();
		for (const s of strokes) if (s.uid) ids.set(s.uid, this.store.target(s.uid) ? newUid() : s.uid);
		const bind = (b?: Bind) => (b && ids.has(b.id) ? { ...b, id: ids.get(b.id)! } : undefined);
		const out = strokes.map((s) => {
			const p = new Float32Array(s.pts.length);
			for (let i = 0; i < p.length; i += 2) { p[i] = s.pts[i] + dx; p[i + 1] = s.pts[i + 1] + dy; }
			let shape = s.shape;
			if (shape?.kind === "arrow") {
				const a = bind(shape.a), b = bind(shape.b);
				shape = { kind: "arrow", heads: shape.heads, bend: shape.bend };
				if (a) shape.a = a;
				if (b) shape.b = b;
			}
			const n = this.store.create(s.color, s.size, p, s.link && { ...s.link }, { shape, uid: s.uid && ids.get(s.uid) });
			if (s.smooth) n.smooth = true;
			return n;
		});
		this.addStrokes(out);
		this.push({ type: "add", strokes: out });
		return out;
	}

	/** copy the selection onto this page, just to the right of it, top-aligned (one undo step); the copy becomes the selection */
	duplicateSelection(): boolean {
		const b = this.selectionBounds();
		if (!this.selection.length || !b) return false;
		this.setSelection(this.addFrom(this.selection, b.x1 - b.x0 + 40 / this.cam.z, 0));
		this.requestFrame();
		return true;
	}

	/**
	 * The selection as detached copies (for the clipboard): they stay valid after this drawing changes or closes.
	 * `text` is what the selection says in typed words (typed text, box labels, links), one per line.
	 */
	copySelection(): Clip | null {
		const bounds = this.selectionBounds();
		if (!this.selection.length || !bounds) return null;
		const strokes = this.selection.map((s): Stroke => {
			const c: Stroke = { id: 0, color: s.color, size: s.size, pts: new Float32Array(s.pts), bbox: { ...s.bbox }, stamp: 0 };
			if (s.link) c.link = { ...s.link };
			if (s.shape) c.shape = { ...s.shape };
			if (s.uid) c.uid = s.uid;
			if (s.smooth) c.smooth = true;
			return c;
		});
		const text = this.selection.map((s) => (s.link ? `[[${s.link.target}]]` : s.shape?.kind === "text" || s.shape?.kind === "rect" ? s.shape.text ?? "" : "")).filter(Boolean).join("\n");
		return { strokes, bounds: { ...bounds }, text };
	}

	/** select everything on the page; false if it's empty */
	selectAll(): boolean {
		if (!this.store.strokes.size) return false;
		this.setSelection([...this.store.strokes.values()]);
		this.requestFrame();
		return true;
	}

	/**
	 * The selection drawn on a white canvas (for copying it as a picture): 2 px per unit, less if that would pass
	 * `maxPx` on the long side. Null with nothing selected, or more than `maxStrokes` (it would freeze the page).
	 */
	selectionCanvas(maxPx = 4096, maxStrokes = 50000): HTMLCanvasElement | null {
		const b = this.selectionBounds();
		if (!b || !this.selection.length || this.selection.length > maxStrokes) return null;
		const pad = 16, w = b.x1 - b.x0 + 2 * pad, h = b.y1 - b.y0 + 2 * pad, k = Math.min(2, maxPx / Math.max(w, h));
		const c = createEl("canvas");
		c.width = Math.max(1, Math.ceil(w * k)); c.height = Math.max(1, Math.ceil(h * k));
		const ctx = c.getContext("2d")!;
		ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, c.width, c.height);
		ctx.setTransform(k, 0, 0, k, -(b.x0 - pad) * k, -(b.y0 - pad) * k);
		// as on the page: pictures under everything, then in the order written
		const order = [...this.selection].sort((s, t) => (isImage(t) ? 1 : 0) - (isImage(s) ? 1 : 0) || s.id - t.id);
		for (const s of order) paintStroke(ctx, s);
		return c;
	}

	/** paste copied ink in the middle of the view (or centred on `at`), selected, ready to drag into place (one undo step) */
	pasteClip(clip: Clip, at?: [number, number]): boolean {
		if (!clip.strokes.length) return false;
		const [cx, cy] = at ?? this.viewCentre(), b = clip.bounds;
		this.setSelection(this.addFrom(clip.strokes, cx - (b.x0 + b.x1) / 2, cy - (b.y0 + b.y1) / 2));
		this.requestFrame();
		return true;
	}

	/** pasted text becomes free text in the middle of the view, wrapped if it's wider than most of the view; selected (one undo step) */
	insertText(text: string, at?: [number, number]): Stroke | null {
		const t = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/\s+$/, "");
		if (!t.trim()) return null;
		const fs = this.size <= 3 ? 18 : this.size <= 4.5 ? 24 : this.size <= 6 ? 36 : 44; // as newTextAt
		const maxW = Math.max(fs * 8, (this.cssW * 0.7) / this.cam.z);
		const wrap = this.textWidth(t, fs) > maxW;
		const box = textBox(0, 0, t, fs, wrap ? maxW : undefined);
		const [cx, cy] = at ?? this.viewCentre();
		const pts = textBox(cx - (box[2] - box[0]) / 2, cy - (box[3] - box[1]) / 2, t, fs, wrap ? maxW : undefined);
		const shape: ShapeInfo = wrap ? { kind: "text", text: t, fs, wrap: true } : { kind: "text", text: t, fs };
		const s = this.store.create(this.color, this.size, pts, undefined, { shape });
		this.addStrokes([s]);
		this.push({ type: "add", strokes: [s] });
		this.setSelection([s]);
		this.requestFrame();
		return s;
	}

	/** compact ink for every stroke not compact yet (one undo step); returns how many were changed */
	compactAll(): number {
		const old = [...this.store.strokes.values()].filter((s) => !s.link && !s.smooth).sort((a, b) => a.id - b.id);
		if (!old.length) return 0;
		this.clearSelection();
		const added = old.map((s) => Object.assign(this.store.create(s.color, s.size, compactPoints(s.pts, s.size)), { smooth: true }));
		this.removeStrokes(old);
		this.addStrokes(added);
		this.push({ type: "swap", removed: old, added });
		this.tiles.clear();
		this.requestFrame();
		return old.length;
	}

	/** the topmost link box under a screen point, or null */
	linkAt(sx: number, sy: number): Stroke | null {
		const [wx, wy] = this.toWorld(sx, sy);
		const hits = this.store.query({ x0: wx - 1, y0: wy - 1, x1: wx + 1, y1: wy + 1 });
		for (let i = hits.length - 1; i >= 0; i--) {
			const s = hits[i], b = s.bbox;
			if (s.link && wx >= b.x0 && wx <= b.x1 && wy >= b.y0 && wy <= b.y1) return s;
		}
		return null;
	}

	/** the topmost link box at a world point, or null */
	linkAtWorld(wx: number, wy: number): Stroke | null {
		const hits = this.store.query({ x0: wx - 1, y0: wy - 1, x1: wx + 1, y1: wy + 1 });
		for (let i = hits.length - 1; i >= 0; i--) {
			const s = hits[i], r = s.link && rectOf(s);
			if (r && wx >= r.x0 && wx <= r.x1 && wy >= r.y0 && wy <= r.y1) return s;
		}
		return null;
	}

	/** select a link box together with the ink inside it (a framed word moves with its frame) */
	selectLink(box: Stroke) {
		const r = rectOf(box);
		const inner = this.store.query(r).filter((s) => s !== box && !s.link
			&& s.bbox.x0 >= r.x0 && s.bbox.x1 <= r.x1 && s.bbox.y0 >= r.y0 && s.bbox.y1 <= r.y1);
		this.setSelection([box, ...inner]);
	}

	/** the selection is one link box (plus the ink inside it): that box, else null */
	selectedLinkBox(): Stroke | null {
		const links = this.selection.filter((s) => s.link);
		if (links.length !== 1) return null;
		const box = links[0], r = rectOf(box);
		const ok = this.selection.every((s) => s === box || (s.bbox.x0 >= r.x0 && s.bbox.x1 <= r.x1 && s.bbox.y0 >= r.y0 && s.bbox.y1 <= r.y1));
		return ok ? box : null;
	}

	/** the selection is one box or link box (plus what's inside it): that box, else null */
	selectedFrame(): Stroke | null {
		for (const box of this.selection) {
			if (!isTarget(box)) continue;
			const r = rectOf(box);
			if (this.selection.every((s) => s === box || (s.bbox.x0 >= r.x0 && s.bbox.x1 <= r.x1 && s.bbox.y0 >= r.y0 && s.bbox.y1 <= r.y1))) return box;
		}
		return null;
	}

	/** all link boxes in the drawing (pictures are listed by imageBoxes) */
	linkBoxes(): Stroke[] { return this.allLinks().filter((s) => !isImage(s)); }

	/** all pictures in the drawing */
	imageBoxes(): Stroke[] { return this.allLinks().filter(isImage); }

	private allLinks(): Stroke[] {
		const out: Stroke[] = [];
		for (const s of this.store.strokes.values()) if (s.link) out.push(s);
		// boxes lifted off the page while being dragged or resized still count
		if (this.moving) for (const s of this.selection) if (s.link && !this.store.strokes.has(s.id)) out.push(s);
		if (this.resizing?.box.link) out.push(this.resizing.box);
		return out;
	}

	/** the link box under a screen point that a tap opens (a picture doesn't open on a tap) */
	private noteLinkAt(sx: number, sy: number): Stroke | null {
		const l = this.linkAt(sx, sy);
		return l && !isImage(l) ? l : null;
	}

	/** the middle of the view, in world units: where a paste lands unless a point was picked (long press, right-click) */
	viewCentre(): [number, number] { return this.toWorld(this.cssW / 2, this.cssH / 2); }

	/** give pictures their loaded image, or ask the view to load it */
	private needImages(pics: Stroke[]) {
		for (const s of pics) {
			const l = s.link!;
			if (l.src) { if (!this.images.get(l.target)) this.images.set(l.target, l.src); continue; }
			const have = this.images.get(l.target);
			if (have) l.src = have;
			else if (have === undefined) { this.images.set(l.target, null); this.onNeedImage(l.target); }
		}
	}

	/** the view loaded a picture's file (null: it's missing): show it everywhere it's used */
	setImage(target: string, src: CanvasImageSource | null) {
		this.images.set(target, src);
		if (!src) return;
		let any = false;
		for (const s of this.store.strokes.values()) {
			if (!isImage(s) || s.link!.target !== target) continue;
			s.link!.src = src;
			this.tiles.invalidate(s.bbox, this.isTileVisible);
			any = true;
		}
		for (const s of this.selection) if (isImage(s) && s.link!.target === target) s.link!.src = src;
		if (!any) return;
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		this.compose(false); this.requestFrame();
	}

	/** add a picture (undoable) in the middle of the view, w x h in world units; selected */
	insertImage(link: LinkInfo, w: number, h: number, at?: [number, number]): Stroke {
		const [cx, cy] = at ?? this.viewCentre();
		const s = this.store.create("#000000", LINK_BORDER, new Float32Array([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]), { ...link, image: true });
		this.addStrokes([s]);
		this.push({ type: "add", strokes: [s] });
		// only the picture: ink it happens to land on stays where it is (selectLink would take it along)
		this.setSelection([s]);
		this.requestFrame();
		return s;
	}

	/** the size (world units) for a new picture of pw x ph pixels: half its pixels (screenshots are 2x), at most 70% of the view */
	imageSize(pw: number, ph: number): [number, number] {
		const k = Math.min(0.5, (this.cssW * 0.7) / this.cam.z / pw, (this.cssH * 0.7) / this.cam.z / ph);
		return [pw * k, ph * k];
	}

	/** the selection box, widened so each side is at least SEL_MIN_PX on screen (a thin line zoomed out is ~1 px wide) */
	private selOutline(b: Rect): Rect {
		const min = SEL_MIN_PX / this.cam.z;
		const px = Math.max(0, (min - (b.x1 - b.x0)) / 2), py = Math.max(0, (min - (b.y1 - b.y0)) / 2);
		return { x0: b.x0 - px, y0: b.y0 - py, x1: b.x1 + px, y1: b.y1 + py };
	}

	/** screen point near the box's resize handle */
	private onHandle(box: Stroke, sx: number, sy: number) {
		const r = rectOf(box);
		return Math.hypot(r.x1 * this.cam.z + this.cam.x - sx, r.y1 * this.cam.z + this.cam.y - sy) <= 24;
	}

	private ghostBox(box: Stroke, x0: number, y0: number, x1: number, y1: number): Stroke {
		const pts = new Float32Array([x0, y0, x1, y1]);
		return { ...box, pts, bbox: computeBBox(pts, box.size), lines: undefined, poly: undefined };
	}

	private beginResize(box: Stroke) {
		const r = rectOf(box);
		this.resizing = { box, ax: r.x0, ay: r.y0, x: r.x1, y: r.y1, ghost: this.ghostBox(box, r.x0, r.y0, r.x1, r.y1) };
		this.store.remove(box);
		this.liftFollowers([box]);
		this.crisp.valid = false; this.crisp.job = null; this.crisp.changedAt = 0;
		this.tiles.invalidate(box.bbox, this.isTileVisible);
		this.compose(false);
		this.drawOverlay();
	}

	private endResize() {
		const r = this.resizing!;
		this.resizing = null;
		const o = rectOf(r.box);
		this.landFollowers();
		if (o.x1 === r.x && o.y1 === r.y) { this.addStrokes([r.box]); this.setSelection(this.selection); return; }
		const nb = this.store.create(r.box.color, r.box.size, new Float32Array([r.ax, r.ay, r.x, r.y]), r.box.link && { ...r.box.link }, r.box);
		this.addStrokes([nb]);
		const fix = this.fixArrows([nb]);
		this.push({ type: "swap", removed: [r.box, ...fix.removed], added: [nb, ...fix.added] });
		this.selectLink(nb);
	}

	/** "make smaller / bigger": scale the selection about its top-left corner, as if written at another zoom (undoable) */
	scaleSelection(k: number): boolean {
		const b = this.selBox;
		if (!this.selection.length || !b) return false;
		return this.scaleStrokes(this.selection, k, b.x0, b.y0);
	}

	/** replace strokes with copies scaled by k about (ax, ay); pen width scales too, a link box keeps its border. One undo step; the copies stay selected. */
	private scaleStrokes(strokes: Stroke[], k: number, ax: number, ay: number): boolean {
		// a link box can't shrink below the smallest box a drag allows
		for (const s of strokes) if (s.link && !isImage(s)) { const r = rectOf(s); if (Math.min(r.x1 - r.x0, r.y1 - r.y0) * k < MIN_LINK) return false; }
		const added = strokes.map((s) => {
			const p = new Float32Array(s.pts.length);
			for (let i = 0; i < p.length; i += 2) { p[i] = ax + (s.pts[i] - ax) * k; p[i + 1] = ay + (s.pts[i + 1] - ay) * k; }
			const shape: ShapeInfo | undefined = s.shape?.kind === "arrow" ? { ...s.shape, bend: s.shape.bend * k }
				: (s.shape?.kind === "rect" && s.shape.text) || s.shape?.kind === "text" ? { ...s.shape, fs: labelSize(s) * k } : s.shape;
			return this.store.create(s.color, s.link ? s.size : s.size * k, p, s.link && { ...s.link }, { shape, uid: s.uid });
		});
		this.removeStrokes(strokes);
		this.addStrokes(added);
		const fix = this.fixArrows(added);
		this.push({ type: "swap", removed: [...strokes, ...fix.removed], added: [...added, ...fix.added] });
		this.setSelection(added.map((s) => fix.swapped.get(s) ?? s));
		return true;
	}

	/** point link boxes at another note (one undo step); returns the new boxes, the selection follows */
	relink(boxes: Stroke[], link: LinkInfo): Stroke[] {
		if (!boxes.length) return [];
		const added = boxes.map((b) => this.store.create(b.color, b.size, new Float32Array(b.pts), { ...link, frame: b.link?.frame }, { uid: b.uid }));
		const sel = this.selection;
		this.removeStrokes(boxes);
		this.addStrokes(added);
		this.push({ type: "swap", removed: boxes, added });
		const i = boxes.findIndex((b) => sel.includes(b));
		if (i >= 0) this.selectLink(added[i]);
		return added;
	}

	/** a link box drawn around the selected ink (the handwriting is the label); one undo step; stays selected */
	linkSelection(link: LinkInfo): Stroke | null {
		const b = this.union(this.selection);
		if (!b) return null;
		const pad = 18, top = 34; // room for the caption
		const box = this.store.create(this.color, LINK_BORDER, new Float32Array([b.x0 - pad, b.y0 - top, b.x1 + pad, b.y1 + pad]), { ...link, frame: true });
		this.addStrokes([box]);
		this.push({ type: "add", strokes: [box] });
		this.selectLink(box);
		return box;
	}

	/** pan so the stroke is in the middle of the view, then select it */
	focusLink(box: Stroke) {
		const r = rectOf(box);
		this.cam.x = this.cssW / 2 - ((r.x0 + r.x1) / 2) * this.cam.z;
		this.cam.y = this.cssH / 2 - ((r.y0 + r.y1) / 2) * this.cam.z;
		this.camChanged(false);
		this.scheduleCamSave();
		this.selectLink(box);
	}

	/** tldraw's insertion point: the last pointer position on the canvas if it's in view, else the middle of the view */
	insertionPoint(): [number, number] {
		const p = this.lastPointer;
		if (p && p[0] >= 0 && p[1] >= 0 && p[0] <= this.cssW && p[1] <= this.cssH) return this.toWorld(p[0], p[1]);
		return this.toWorld(this.cssW / 2, this.cssH / 2);
	}

	/** add a link box (undoable) centered on (cx, cy), `size` wide and tall; defaults: tldraw's 240 at the insertion point */
	insertLink(link: LinkInfo, at?: [number, number], size = LINK_BOX): Stroke {
		const [cx, cy] = at ?? this.insertionPoint();
		const h = size / 2;
		const s = this.store.create(this.color, LINK_BORDER, new Float32Array([cx - h, cy - h, cx + h, cy + h]), { ...link });
		this.addStrokes([s]);
		this.push({ type: "add", strokes: [s] });
		return s;
	}

	/** change colour and/or size of the selected strokes (undoable); returns false with nothing selected */
	restyleSelection(patch: { color?: string; size?: number }): boolean {
		const sel = this.selection;
		if (!sel.length) return false;
		const from = sel.map((s) => ({ color: s.color, size: s.size }));
		const to = sel.map((s) => ({ color: patch.color ?? s.color, size: patch.size ?? s.size }));
		this.setStyles(sel, to);
		this.push({ type: "style", strokes: [...sel], from, to });
		this.setSelection(sel);
		return true;
	}

	private setStyles(strokes: Stroke[], styles: { color: string; size: number }[]) {
		this.removeStrokes(strokes);
		strokes.forEach((s, i) => {
			const st = styles[i];
			if (st.size !== s.size && !s.link) { s.size = st.size; s.bbox = strokeBBox(s.pts, s.size, s.shape); s.path = undefined; s.cpath = undefined; }
			s.color = st.color;
		});
		this.addStrokes(strokes);
	}

	/** remove these strokes as one undo step */
	removeStrokesUndoable(strokes: Stroke[]) {
		if (!strokes.length) return;
		this.setSelection(this.selection.filter((s) => !strokes.includes(s)));
		this.removeStrokes(strokes);
		this.push({ type: "remove", strokes });
	}

	/** remove the selected link box but keep the ink inside it, still selected */
	unlinkSelection() {
		const box = this.selectedLinkBox();
		if (!box) return;
		const inner = this.selection.filter((s) => s !== box);
		this.removeStrokes([box]);
		this.push({ type: "remove", strokes: [box] });
		this.setSelection(inner);
	}

	deleteSelection() {
		if (!this.selection.length) return;
		const sel = this.selection;
		this.removeStrokes(sel);
		this.push({ type: "remove", strokes: sel });
		this.setSelection([]);
	}

	// ---------- undo ----------
	private push(e: UndoEntry) { this.undoStack.push(e); this.redoStack = []; if (this.undoStack.length > 300) this.undoStack.shift(); }

	undo() {
		const e = this.undoStack.pop(); if (!e) return;
		this.clearSelection();
		this.apply(e, true); this.redoStack.push(e);
	}
	redo() {
		const e = this.redoStack.pop(); if (!e) return;
		this.clearSelection();
		this.apply(e, false); this.undoStack.push(e);
	}
	private apply(e: UndoEntry, inverse: boolean) {
		if (e.type === "multi") { for (const x of inverse ? [...e.entries].reverse() : e.entries) this.apply(x, inverse); return; }
		if (e.type === "add") inverse ? this.removeStrokes(e.strokes) : this.addStrokes(e.strokes);
		else if (e.type === "remove") inverse ? this.addStrokes(e.strokes) : this.removeStrokes(e.strokes);
		else if (e.type === "style") this.setStyles(e.strokes, inverse ? e.from : e.to);
		else if (e.type === "swap") {
			this.removeStrokes(inverse ? e.added : e.removed);
			this.addStrokes(inverse ? e.removed : e.added);
		}
		else {
			this.removeStrokes(e.strokes);
			const k = inverse ? -1 : 1;
			for (const s of e.strokes) this.store.translate(s, e.dx * k, e.dy * k);
			this.addStrokes(e.strokes);
		}
	}

	stats() {
		const ts = this.tiles.stats;
		return {
			strokes: this.store.strokes.size,
			zoom: this.cam.z,
			level: this.targetLevel(),
			inputAvg: this.perf.inputMs.avg(), inputMax: this.perf.inputMs.max(),
			composeAvg: this.perf.composeMs.avg(), composeMax: this.perf.composeMs.max(),
			gapAvg: this.perf.frameGap.avg(), gapMax: this.perf.frameGap.max(),
			tilesCached: ts.cached, tilesQueued: ts.queue, tilesRendered: ts.rendersDone, tileMs: ts.renderMs, strokesDrawn: ts.strokesDrawn,
			loadMs: this.perf.loadMs, saveMs: this.perf.saveMs, fileBytes: this.perf.fileBytes,
			evtRate: this.perf.evtRate.avg(), drawRate: this.perf.drawRate.avg(),
			drawGapAvg: this.perf.drawGap.avg(), drawGapMax: this.perf.drawGap.max(),
			latAvg: this.perf.latency.avg(), latMax: this.perf.latency.max(), tailAvg: this.perf.tail.avg(), tailMax: this.perf.tail.max(),
			crispMs: this.perf.crispMs, crispStrokes: this.perf.crispStrokes,
		};
	}

	resetPerf() {
		this.perf.inputMs.clear(); this.perf.composeMs.clear(); this.perf.frameGap.clear();
		for (const r of [this.perf.evtRate, this.perf.drawRate, this.perf.drawGap, this.perf.latency, this.perf.tail]) r.clear();
		this.tiles.stats.rendersDone = 0; this.tiles.stats.renderMs = 0; this.tiles.stats.strokesDrawn = 0;
	}
}

const MIN_LINK = 80, MIN_RECT = 12, MIN_IMAGE = 24;
/** long press: how long a finger stays still (within HOLD_MOVE_PX), and how long the pen must have been away before it landed */
const HOLD_MS = 550, HOLD_MOVE_PX = 8, HOLD_PEN_QUIET_MS = 1500;

/**
 * Where an arrow end dropped at (wx, wy) aims inside its box: that exact spot (tldraw's "precise" end, which most
 * attached ends were), or the centre when dropped near it.
 */
function anchorIn(box: Stroke, wx: number, wy: number): Bind {
	const r = rectOf(box), w = r.x1 - r.x0 || 1, h = r.y1 - r.y0 || 1;
	const x = Math.min(1, Math.max(0, (wx - r.x0) / w)), y = Math.min(1, Math.max(0, (wy - r.y0) / h));
	return Math.abs(x - 0.5) < 0.15 && Math.abs(y - 0.5) < 0.15 ? { id: box.uid!, x: 0.5, y: 0.5 } : { id: box.uid!, x, y };
}
