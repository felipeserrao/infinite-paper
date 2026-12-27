import { exp, saveExp, expLabel, EXP_DEFAULTS, EXP_TLDRAW, Exp } from "./exp";
import { Menu, MenuPositionDef, Notice, TFile, TextFileView, WorkspaceLeaf, sanitizeHTMLToDom, setIcon } from "obsidian";
import { Clip, InkEngine, PenLogSnap, ShapeKind, Tool } from "./engine";
import type { LinkInfo, Stroke } from "./store";
import { addBacklinks, joinMarkdown, parseBacklinks, setBacklinks, setImageLinks, splitMarkdown } from "./mdformat";
import { NotePicker } from "./picker";
import { applyPreset, live } from "./settings";
import { PAIRS, POSITIONS, PRESETS, PresetId, ToolbarLayout, ToolbarPosition, Zone, hiddenItems, isPreset, joinPair, moveItem, normalizeLayout, pairOf, splitPair, zoneOf } from "./toolbar";
import { importTldraw, isTldrawMarkdown } from "./tldraw-import";
import type InfinitePaperPlugin from "./main";

/** per device (Obsidian local storage): touch drawing on, a pen has been used here, the touch hint was shown */
/** developer mode: where the pen log is written (vault root, so it syncs) */
const PEN_LOG_PATH = "Infinite Paper pen log.md";
const TOUCH_DRAWS_KEY = "infinite-paper-touch-draws", PEN_SEEN_KEY = "infinite-paper-pen-seen", TOUCH_HINT_KEY = "infinite-paper-touch-hint-shown";

/** one tap of "Make bigger" (and its inverse for "Make smaller") */
const SCALE_STEP = 1.25;

export const VIEW_TYPE = "infinite-paper";

/** `[[a/b|alias]]` -> `a/b` */
function lineTarget(raw: string) { return raw.replace(/^\[\[|\]\]$/g, "").split("|")[0]; }

/** replace an element's content with a fixed SVG icon (no innerHTML) */
function setSvg(el: HTMLElement, markup: string) { el.empty(); el.append(sanitizeHTMLToDom(markup)); }

const COLORS: [string, string][] = [["#1e1e1e", "Black"], ["#e03131", "Red"]];
const SIZES: [string, number][] = [["S", 3], ["M", 4.5]];

/** fills a button (or half of a paired button) with its icon */
type Fill = (el: HTMLElement) => void;
/** one button of the menu */
interface ToolItem {
	/** tooltip on the button */
	label: string;
	/** its name in the More menu and in the "Edit toolbar" lists */
	title: string;
	/** icon name: on the button (unless `draw` is given) and in the More menu */
	icon: string;
	/** a drawn icon for the button, where no stock icon fits */
	draw?: Fill;
	run: () => void;
	/** in use right now: ringed on the bar, ticked in the More menu */
	on?: () => boolean;
	/** an on/off switch rather than a tool */
	check?: boolean;
	/** a paired button: its two halves, which half is current, and whether the pair is the tool in use */
	split?: { halves: [Fill, Fill]; mode: () => 0 | 1; active: () => boolean; tool?: boolean };
	/** extra listeners for the button (the hand's press-and-hold) */
	wire?: (b: HTMLElement) => void;
}
/** where a dragged button would land while arranging the menu */
interface DropTarget { zone: Zone | "hidden"; zoneEl: HTMLElement; before: string | null; mark: { x: number; y: number; h: number } | null }

export class InkView extends TextFileView {
	engine!: InkEngine;
	private stage!: HTMLElement;
	private perfEl!: HTMLElement;
	private perfTimer = 0;
	private ro?: ResizeObserver;
	private buttons = new Map<string, HTMLElement>();
	private selBar!: HTMLElement;
	private zoomLabel!: HTMLElement;
	private zoomPreset!: HTMLElement;
	private writingTimer = 0;
	private saveAction?: HTMLElement;

	private setDirty(d: boolean) { this.saveAction?.toggleClass("ink-unsaved", d); }

	/** the file's text when it couldn't be read: the view is then read-only and never writes the file */
	private unreadable: string | null = null;

	async save(clear?: boolean) {
		if (this.tldraw) return; // a tldraw note is shown read-only: never written
		if (this.unreadable !== null) return; // never overwrite a note we couldn't read
		await super.save(clear);
		this.setDirty(false);
	}
	private loading = false;

	constructor(leaf: WorkspaceLeaf, private readonly owner: InfinitePaperPlugin) { super(leaf); }

	getViewType() { return VIEW_TYPE; }
	getDisplayText() { return this.file?.basename ?? "Infinite Paper"; }
	getIcon() { return "pen-tool"; }

	async onOpen() {
		// EditableFileView.onOpen makes the header title editable (click the name to rename the file)
		await super.onOpen();
		this.contentEl.empty();
		this.contentEl.addClass("infinite-paper-view");
		this.stage = this.contentEl.createDiv({ cls: "ink-stage" });
		this.engine = new InkEngine(this.stage);
		this.stage.addEventListener("pointerdown", () => { if (this.expanded) this.setExpanded(false); this.closeMenus(); if (this.linksPopOpen) this.toggleLinksPop(false); }, { capture: true });
		this.engine.onChange = () => { if (!this.loading && !this.tldraw && this.unreadable === null) { this.setDirty(true); this.requestSave(); } };
		this.engine.onEdit = () => {
			if (this.loading || !this.tldraw || this.discarding) return;
			// read-only: a stray tap leaves no mark and makes no copy; real writing, erasing or moving does
			const s = this.engine.lastPenStroke;
			if (s && this.engine.isTap(s)) {
				this.discarding = true;
				window.setTimeout(() => { try { this.engine.undo(); } finally { this.discarding = false; } }, 0);
				return;
			}
			void this.copyOnEdit();
		};
		// Save lives in the view header, next to the tab's "…" menu.
		this.saveAction = this.addAction("save", "Save (saves automatically ~2 s after each change)", async () => {
			await this.save();
			new Notice("Saved");
		});
		this.addAction("file-text", "Open as markdown (edit links and tags)", () => this.openAsMarkdown());
		// palm guard lives in the header, next to Save (also in the rail's "…" menu)
		this.touchAction = this.addAction("hand-metal", "Palm guard on: only the pen draws (tap to let touch draw)", () => this.toggleTouch());
		// "Touch draws" is remembered per device: a device without a pen keeps it on
		if (this.app.loadLocalStorage(TOUCH_DRAWS_KEY) === true) this.setTouch(true);
		this.engine.onPenSeen = () => {
			if (this.app.loadLocalStorage(PEN_SEEN_KEY) !== true) this.app.saveLocalStorage(PEN_SEEN_KEY, true);
		};
		this.engine.onFingerPan = () => this.maybeTouchHint();
		this.engine.onPenLog = (snaps) => { void this.savePenLog(snaps); };
		// test builds (version like 1.2.3-goal.4) always keep the pen log
		this.engine.penLogOn = live.settings.devMode || this.plugin().manifest.version.includes("-");
		this.engine.onViewChange = () => this.updateOverlays();
		this.engine.onEditText = (box) => this.editBoxText(box);
		// (0.9.4–0.9.8 faded the toolbars while writing; removed in 0.9.9: it flickered on every word)
		// links open in a new tab
		this.engine.onLinkOpen = (target) => { void this.app.workspace.openLinkText(target, this.file?.path ?? "", true); };
		this.buildToolbar();
		this.buildZoom();
		this.buildPenModeChip();
		this.buildSelectionBar();
		this.linksPop = this.contentEl.createDiv({ cls: "ink-linkpop is-hidden" });
		this.linksAction = this.addAction("link", "Links in this drawing", () => this.toggleLinksPop());
		this.linksAction.addClass("ink-links-action");
		this.engine.onLinksChanged = (removed) => this.syncLinkLines(removed);
		this.engine.onNeedImage = (target) => { void this.loadImage(target); };
		this.engine.onContextMenu = (sx, sy) => this.showContextMenu(sx, sy);
		// drop pictures or text from another app (iPad Split View, Finder, a browser)
		this.stage.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.some((t) => t === "Files" || t === "text/plain")) e.preventDefault(); });
		this.stage.addEventListener("drop", (e) => {
			const d = e.dataTransfer;
			if (!d) return;
			const image = [...d.files].find((f) => f.type.startsWith("image/")) ?? null, text = d.getData("text/plain");
			if (!image && !text) return;
			e.preventDefault();
			// lands where it was dropped
			const r = this.stage.getBoundingClientRect();
			this.pasteOutside(image, text, this.engine.toWorld(e.clientX - r.left, e.clientY - r.top));
		});
		this.engine.onSelectionChange = () => this.renderSelBar();
		this.banner = this.contentEl.createDiv({ cls: "ink-banner is-hidden" });
		this.perfEl = this.contentEl.createDiv({ cls: "ink-perf is-hidden" });
		this.ro = new ResizeObserver(() => this.engine.resize(this.stage.clientWidth, this.stage.clientHeight));
		this.ro.observe(this.stage);

		this.scope?.register(["Mod"], "z", () => { this.engine.undo(); return false; });
		this.scope?.register(["Mod", "Shift"], "z", () => { this.engine.redo(); return false; });
		this.scope?.register([], "Delete", () => { this.deleteSelection(); return false; });
		this.scope?.register([], "Backspace", () => { this.deleteSelection(); return false; });
		this.scope?.register([], "Escape", () => { this.engine.clearSelection(); return false; });
		this.scope?.register(["Mod"], "d", () => { this.engine.duplicateSelection(); return false; });
		this.scope?.register(["Mod"], "a", () => { this.selectAll(); return false; });
		// Cmd/Ctrl+C, X, V arrive as clipboard events: they carry the clipboard itself, so no permission prompt
		const doc = this.contentEl.doc;
		this.registerDomEvent(doc, "copy", (e) => this.onClipboardEvent(e, false));
		this.registerDomEvent(doc, "cut", (e) => this.onClipboardEvent(e, true));
		this.registerDomEvent(doc, "paste", (e) => {
			if (!this.ownsClipboardEvent(e) || !e.clipboardData) return;
			e.preventDefault();
			const d = e.clipboardData;
			const image = [...d.files].find((f) => f.type.startsWith("image/")) ?? null;
			this.pasteContent({ image, text: d.getData("text/plain"), readOk: true });
		});
	}

	async onClose() {
		this.ro?.disconnect();
		window.clearInterval(this.perfTimer);
		this.engine?.destroy();
	}

	/** markdown part above the data block (frontmatter, links, tags); kept as written */
	private mdHeader = "";
	private isMarkdown() { return this.file?.extension === "md"; }

	getViewData(): string {
		if (this.tldraw) return this.tldraw.raw;
		if (this.unreadable !== null) return this.unreadable;
		const data = this.engine.serialize();
		return this.isMarkdown() ? joinMarkdown(this.mdHeader, data) : data;
	}

	setViewData(data: string, clear: boolean): void {
		this.loading = true;
		if (clear && this.perfEl) this.togglePerf(false); // another file opened in this tab: the overlay belonged to the last one
		this.tldraw = null;
		this.unreadable = null;
		try {
			if (this.isMarkdown() && isTldrawMarkdown(data)) {
				const r = importTldraw(data);
				this.tldraw = { raw: data, skipped: r.skipped, copying: false };
				this.engine.loadStrokes(r.strokes, r.camera);
			} else if (this.isMarkdown()) {
				const { header, data: json } = splitMarkdown(data);
				this.mdHeader = header;
				this.engine.load(json);
			} else this.engine.load(data);
		} catch (e) {
			this.unreadable = data;
			this.engine.clearAll();
			new Notice(`Can't show this note: ${(e as Error)?.message ?? e}\nIt is left unchanged; nothing you draw here is saved.`, 0);
		} finally { this.loading = false; this.renderBanner(); this.renderLinks(); this.syncImageLines(); }
	}

	// ---------- tldraw notes: read-only, the first edit makes an Ink copy ----------
	private discarding = false;
	private tldraw: null | { raw: string; skipped: Record<string, number>; copying: boolean } = null;
	private banner!: HTMLElement;
	private plugin() { return this.owner; }

	/** a compact, translucent note under the toolbar: what this view is, what an edit does, and the options */
	private bannerClosed = new Set<string>();
	private renderBanner() {
		const b = this.banner;
		if (!b) return;
		b.empty();
		const file = this.file;
		if (!this.tldraw || !file || this.bannerClosed.has(file.path)) { b.addClass("is-hidden"); return; }
		b.removeClass("is-hidden");
		const plugin = this.plugin();
		const text = b.createDiv({ cls: "ink-banner-text" });
		text.createEl("strong", { text: "tldraw note, read-only. " });
		const copies = plugin.findInkCopies(file);
		if (copies.length) {
			// already copied: point to the copy, and say plainly that writing here would make another one
			text.appendText(copies.length === 1 ? "Already copied to " : `Already copied ${copies.length} times, newest: `);
			const a = text.createEl("a", { text: copies[0].basename, href: "#" });
			a.addEventListener("click", (e) => { e.preventDefault(); void this.leaf.setViewState({ type: VIEW_TYPE, state: { file: copies[0].path }, active: true }); });
			text.appendText(". Writing here makes another copy; this note stays unchanged.");
		} else {
			text.appendText(`Writing makes a new Infinite Paper note (${plugin.previewCopyPath(file)}); this note stays unchanged.`);
		}
		const skipped = Object.entries(this.tldraw.skipped).map(([t, n]) => `${n} ${t}`);
		if (skipped.length) text.createDiv({ cls: "ink-banner-sub", text: `Not shown: ${skipped.join(", ")}.` });
		const btns = b.createDiv({ cls: "ink-banner-btns" });
		const mk = (label: string, fn: () => void) => {
			const el = btns.createEl("button", { text: label });
			el.addEventListener("click", (e) => { e.preventDefault(); fn(); });
		};
		mk("Open in tldraw", () => { void plugin.openInTldraw(file, this.leaf); });
		mk("Make copy", () => { void this.copyOnEdit(); });
		const x = btns.createEl("button", { cls: "ink-banner-x", attr: { "aria-label": "Hide" } });
		setIcon(x, "x");
		x.addEventListener("click", (e) => { e.preventDefault(); this.bannerClosed.add(file.path); this.renderBanner(); });
	}

	/** tab "…" menu: switch between Ink, tldraw and the original */
	onPaneMenu(menu: Menu, source: string) {
		super.onPaneMenu(menu, source);
		const file = this.file;
		if (!file) return;
		const plugin = this.plugin();
		if (this.tldraw) {
			menu.addItem((i) => i.setSection("action").setTitle("Open in tldraw").setIcon("pencil").onClick(() => plugin.openInTldraw(file, this.leaf)));
			menu.addItem((i) => i.setSection("action").setTitle("Make Infinite Paper copy now").setIcon("copy-plus").onClick(() => this.copyOnEdit()));
		} else {
			const orig = plugin.originalOf(file);
			if (orig) menu.addItem((i) => i.setSection("action").setTitle("Open the tldraw original").setIcon("pencil").onClick(() => plugin.openInTldraw(orig, this.app.workspace.getLeaf(true))));
		}
	}

	/** make the Ink copy (with whatever is on the canvas now) and switch this tab to it */
	private async copyOnEdit() {
		const t = this.tldraw, src = this.file;
		if (!t || t.copying || !src) return;
		t.copying = true;
		try {
			const file = await this.plugin().makeInkCopy(src, () => this.engine.serialize());
			if (!file) { t.copying = false; return; }
			const tool = this.engine.tool;
			// by view type: the new file's frontmatter may not be indexed yet
			await this.leaf.setViewState({ type: VIEW_TYPE, state: { file: file.path }, active: true });
			if (tool !== "pen") this.setTool(tool);
		} catch (e) {
			t.copying = false;
			new Notice(`Couldn't make the Infinite Paper copy: ${(e as Error)?.message ?? e}`, 0);
		}
	}

	clear(): void { this.engine?.clearAll(); }

	// ---------- links to notes ----------
	// A link box is a 🔗 rectangle on the canvas; each target also has a `- [[target]]` line in the header
	// (Obsidian indexes the header, so backlinks and the graph see it). Finger tap / Cmd-click opens a box;
	// a pencil tap (or a lasso tap) selects it: drag to move, corner handle to resize, the bar to open / change / delete.

	/** pick a note (or name a new one); null if cancelled */
	private async pickNote(placeholder: string): Promise<LinkInfo | null> {
		if (!this.file) return null;
		const picked = await new NotePicker(this.app, { createLabel: "Create note", placeholder }).pick();
		if (!picked || !this.file) return null;
		return picked.type === "file"
			? { target: this.app.metadataCache.fileToLinktext(picked.file, this.file.path), label: picked.file.basename }
			: { target: picked.target, label: picked.displayName };
	}

	private readOnlyNotice() {
		if (!this.tldraw) return false;
		new Notice("This tldraw note is read-only. Make a copy first.");
		return true;
	}

	/**
	 * "Insert link to Obsidian note": with ink selected, a box is drawn around it (the handwriting is the label);
	 * otherwise a 🔗 box goes where the pointer was.
	 */
	async insertLink() {
		if (this.readOnlyNotice() || !this.file) return;
		const sel = this.engine.selection.length > 0 && !this.engine.selectedLinkBox();
		const at = this.engine.insertionPoint(); // before the picker takes focus
		const link = await this.pickNote(sel ? "Link the selection to a note…" : "Link to a note…");
		if (!link) return;
		if (sel && this.engine.selection.length) this.engine.linkSelection(link);
		else this.engine.insertLink(link, at);
		this.addBacklinks([`[[${link.target}]]`]);
	}

	/** selection bar "Change": point the selected box at another note */
	private async changeSelectedLink() {
		const box = this.engine.selectedLinkBox();
		if (!box || this.readOnlyNotice()) return;
		const link = await this.pickNote("Change link to…");
		if (!link || link.target === box.link!.target) return;
		const cur = this.engine.selectedLinkBox() === box ? box : null;
		if (!cur) return;
		this.engine.relink([box], link); // the old note's line goes with its last box (syncLinkLines)
	}

	/** delete the selection; a note whose last box went also loses its header line */
	deleteSelection() { this.engine.deleteSelection(); }

	/** add `- [[x]]` lines to this drawing's header (markdown drawings only); saved with the next save */
	addBacklinks(links: string[]) {
		if (!this.isMarkdown() || this.tldraw) return;
		const next = addBacklinks(this.mdHeader, links);
		if (next === this.mdHeader) return;
		this.mdHeader = next;
		this.setDirty(true); this.requestSave();
		this.renderLinks();
	}

	/**
	 * Header lines follow the boxes: every box has its line, and when a box goes (delete, eraser, undo of a create,
	 * change of note) its note's line goes too unless another box still points there. Lines with no box that
	 * were never touched (e.g. imported from tldraw) stay. Removals are checked after the current edit finishes:
	 * a recolour removes and re-adds the same box, and must not reorder the list.
	 */
	private pendingGone = new Set<string>();
	private syncLinkLines(removed: string[]) {
		if (this.loading || this.tldraw) return;
		this.syncImageLines();
		this.addBacklinks([...new Set(this.engine.linkBoxes().map((b) => `[[${b.link!.target}]]`))]);
		if (removed.length) {
			const first = this.pendingGone.size === 0;
			for (const t of removed) this.pendingGone.add(t);
			if (first) window.setTimeout(() => {
				const gone = [...this.pendingGone];
				this.pendingGone.clear();
				this.pruneLinkLines(gone);
			}, 0);
		}
		this.renderLinks();
	}

	/** the header's picture lines follow the pictures in the drawing */
	private syncImageLines() {
		if (this.loading || this.tldraw || this.unreadable !== null || !this.isMarkdown()) return;
		const next = setImageLinks(this.mdHeader, this.engine.imageBoxes().map((b) => b.link!.target));
		if (next === this.mdHeader) return;
		this.mdHeader = next;
		this.setDirty(true); this.requestSave();
	}

	/** drop the header lines of these targets when no box points at them any more */
	private pruneLinkLines(targets: string[]) {
		if (!targets.length || !this.isMarkdown() || this.tldraw) return;
		const still = new Set(this.engine.linkBoxes().map((b) => b.link!.target));
		const drop = new Set(targets.filter((t) => !still.has(t)));
		if (!drop.size) return;
		const cur = parseBacklinks(this.mdHeader);
		const next = cur.filter((l) => !drop.has(lineTarget(l)));
		if (next.length !== cur.length) this.commitLinks(next);
	}

	private commitLinks(next: string[]) {
		this.mdHeader = setBacklinks(this.mdHeader, next);
		this.setDirty(true); this.requestSave();
		this.renderLinks();
	}

	// ---------- Links panel: a 🔗 button in the view header opens it ----------
	private linksAction?: HTMLElement;
	private linksPop!: HTMLElement;
	private linksPopOpen = false;
	/** which box "show on page" jumps to next, per target */
	private locateIdx = new Map<string, number>();

	private toggleLinksPop(open = !this.linksPopOpen) {
		this.linksPopOpen = open;
		this.renderLinks();
	}

	private renderLinks() {
		const show = this.isMarkdown() && !this.tldraw;
		const lines = show ? parseBacklinks(this.mdHeader) : [];
		if (this.linksAction) {
			this.linksAction.toggleClass("is-hidden", !show);
			this.linksAction.querySelector(".ink-action-badge")?.remove();
			if (lines.length) this.linksAction.createSpan({ cls: "ink-action-badge", text: String(lines.length) });
			this.linksAction.toggleClass("is-active", this.linksPopOpen && show);
		}
		const el = this.linksPop;
		if (!el) return;
		el.empty();
		el.toggleClass("is-hidden", !show || !this.linksPopOpen);
		if (!show || !this.linksPopOpen) return;

		const boxes = new Map<string, Stroke[]>();
		for (const b of this.engine.linkBoxes()) {
			const k = b.link!.target, a = boxes.get(k);
			if (a) a.push(b); else boxes.set(k, [b]);
		}
		const iconBtn = (parent: HTMLElement, icon: string, label: string, fn: (b: HTMLElement) => void) => {
			const b = parent.createEl("button", { cls: "ink-btn", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); fn(b); });
			return b;
		};

		const head = el.createDiv({ cls: "ink-linkpop-head" });
		head.createSpan({ cls: "ink-linkpop-title", text: lines.length ? `Links (${lines.length})` : "Links" });
		iconBtn(head, "plus", "Add a link box", () => {
			if (this.readOnlyNotice()) return;
			const [w, h] = this.engine.viewSize();
			const at = this.engine.toWorld(w / 2, h / 2);
			void this.pickNote("Link to a note…").then((link) => {
				if (!link) return;
				this.engine.insertLink(link, at);
				this.addBacklinks([`[[${link.target}]]`]);
			});
		});
		iconBtn(head, "x", "Close", () => this.toggleLinksPop(false));

		if (!lines.length) {
			el.createDiv({ cls: "ink-linkpop-empty", text: "No links yet. Lasso some writing and tap 🔗 Link, or use + to drop a box." });
			return;
		}
		const list = el.createDiv({ cls: "ink-linkpop-list" });
		lines.forEach((raw, i) => {
			const target = lineTarget(raw);
			const inner = raw.replace(/^\[\[|\]\]$/g, "");
			const alias = inner.includes("|") ? inner.split("|").slice(1).join("|") : "";
			const slash = target.lastIndexOf("/");
			const name = alias || target.slice(slash + 1);
			const mine = boxes.get(target) ?? [];

			const row = list.createDiv({ cls: "ink-linkpop-row" });
			const open = row.createEl("button", { cls: "ink-linkpop-open", attr: { "aria-label": `Open ${target}` } });
			open.createDiv({ cls: "ink-linkpop-name", text: name });
			const sub = [slash > 0 ? target.slice(0, slash) : "", mine.length ? `${mine.length} box${mine.length === 1 ? "" : "es"} on the page` : "no box on the page"].filter(Boolean).join(" · ");
			open.createDiv({ cls: "ink-linkpop-sub", text: sub });
			open.addEventListener("click", (e) => {
				e.preventDefault();
				if (target && this.file) void this.app.workspace.openLinkText(target, this.file.path, true);
			});
			if (mine.length) iconBtn(row, "locate", "Show on page", () => {
				const k = (this.locateIdx.get(target) ?? -1) + 1;
				this.locateIdx.set(target, k);
				this.engine.focusLink(mine[k % mine.length]);
			});
			iconBtn(row, "more-vertical", "More", (b) => {
				const r = b.getBoundingClientRect();
				this.toggleMenu("link-row", (m) => {
					m.addItem((it) => it.setTitle("Change note…").setIcon("pencil").onClick(async () => {
						const link = await this.pickNote("Change link to…");
						if (!link || link.target === target) return;
						const cur = parseBacklinks(this.mdHeader);
						const next = `[[${link.target}]]`;
						const k = cur.indexOf(raw); if (k < 0) return;
						if (cur.includes(next)) cur.splice(k, 1); else cur[k] = next;
						this.commitLinks(cur);
						const bx = this.engine.linkBoxes().filter((s) => s.link!.target === target);
						if (bx.length) this.engine.relink(bx, link);
					}));
					m.addItem((it) => it.setTitle(mine.length ? `Remove link and its ${mine.length} box${mine.length === 1 ? "" : "es"}` : "Remove link").setIcon("trash-2").onClick(() => {
						const bx = this.engine.linkBoxes().filter((s) => s.link!.target === target);
						if (bx.length) this.engine.removeStrokesUndoable(bx);
						this.commitLinks(parseBacklinks(this.mdHeader).filter((l) => lineTarget(l) !== target));
					}));
				}, { x: r.right, y: r.bottom + 4, left: true });
			});
		});
	}

	async openAsMarkdown() {
		if (!this.file || !this.isMarkdown()) { new Notice("Only markdown drawings can be opened as markdown."); return; }
		await this.save();
		const leaf = this.leaf as WorkspaceLeaf & { __inkRaw?: boolean };
		leaf.__inkRaw = true;
		try { await leaf.setViewState({ type: "markdown", state: { file: this.file.path } }); }
		finally { leaf.__inkRaw = false; }
	}

	// ---------- menus: our canvas swallows taps, so close menus ourselves ----------
	private openMenu: { key: string; menu: Menu } | null = null;
	private lastMenuHide = { key: "", at: 0 };

	private toggleMenu(key: string, build: (m: Menu) => void, pos: MenuPositionDef) {
		if (this.openMenu?.key === key) { this.openMenu.menu.hide(); return; }
		// Obsidian may already have hidden it on pointerdown of this same button: don't reopen
		if (this.lastMenuHide.key === key && performance.now() - this.lastMenuHide.at < 350) return;
		this.openMenu?.menu.hide();
		const m = new Menu();
		build(m);
		m.onHide(() => {
			activeDocument.body.removeClass("infinite-paper-menu-open");
			if (this.openMenu?.menu === m) this.openMenu = null;
			this.lastMenuHide = { key, at: performance.now() };
		});
		this.openMenu = { key, menu: m };
		activeDocument.body.addClass("infinite-paper-menu-open"); // compact menu styling, see styles.css
		m.showAtPosition(pos);
	}

	closeMenus() { this.openMenu?.menu.hide(); }

	private btn(parent: HTMLElement, key: string, label: string, icon: string | null, onClick: () => void) {
		const b = parent.createEl("button", { cls: "ink-btn", attr: { "aria-label": label } });
		if (icon) setIcon(b, icon); else b.setText(label);
		b.addEventListener("click", (e) => {
			e.preventDefault();
			if (this.editOn) return; // arranging the menu: buttons are dragged, not used
			if (this.pinEdit && this.pinKeys.includes(key)) { this.togglePin(key); return; } // choosing pins, not using the button
			onClick();
		});
		this.buttons.set(key, b);
		return b;
	}

	/** "Pen mode ×" at the top while pen mode is on; a tap leaves it (tldraw's "Exit pen mode") */
	private penChip!: HTMLElement;
	private buildPenModeChip() {
		this.penChip = this.contentEl.createDiv({ cls: "ink-penmode is-hidden" });
		const b = this.penChip.createEl("button", { cls: "ink-btn has-text", attr: { "aria-label": "Leave pen mode: one finger pans again until you next use the pen" } });
		setIcon(b, "pen-line");
		b.createSpan({ text: "Pen mode" });
		const x = b.createSpan({ cls: "ink-penmode-x" });
		setIcon(x, "x");
		b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); this.engine.exitPenMode(); });
		this.engine.penOnly = () => live.settings.penMode;
		this.engine.onPenModeChange = (on) => this.penChip.toggleClass("is-hidden", !on);
	}

	private touchAction!: HTMLElement;
	/** developer mode: the pen log (raw pointer events around each dropped ghost sample) goes to a note, so it syncs off the tablet */
	private async savePenLog(snaps: PenLogSnap[]) {
		// how often the screen redraws right now (ms between frames, median of 12)
		const gaps: number[] = [];
		await new Promise<void>((done) => {
			let last = 0;
			const tick = (now: number) => { if (last) gaps.push(Math.round((now - last) * 10) / 10); last = now; if (gaps.length < 12) window.requestAnimationFrame(tick); else done(); };
			window.requestAnimationFrame(tick);
		});
		gaps.sort((a, b) => a - b);
		const st = this.engine.penStats;
		const head = { plugin: this.plugin().manifest.version, switches: expLabel(), frameMs: gaps[6], penMoves: st.moves, penMovesTwice: st.dupMoves, ghostsDropped: st.dropped, strokes: this.engine.store.strokes.size, dpr: window.devicePixelRatio, screen: [window.innerWidth, window.innerHeight], touchDraws: this.engine.touchDraws };
		const rows = snaps.map((s) => JSON.stringify(s));
		const text = "Raw pointer events around each ghost pen sample Infinite Paper dropped (developer mode). Safe to delete.\n\n```json\n" + JSON.stringify(head) + "\n" + rows.join("\n") + "\n```\n";
		try { await this.app.vault.adapter.write(PEN_LOG_PATH, text); } catch { /* the log is best effort */ }
	}

	private toggleTouch() {
		this.setTouch(!this.engine.touchDraws);
		this.app.saveLocalStorage(TOUCH_DRAWS_KEY, this.engine.touchDraws);
	}

	/** once per device, if no pen has ever touched it: a finger dragging the page may be someone trying to write */
	private maybeTouchHint() {
		if (this.engine.touchDraws) return;
		if (this.app.loadLocalStorage(PEN_SEEN_KEY) === true || this.app.loadLocalStorage(TOUCH_HINT_KEY) === true) return;
		this.app.saveLocalStorage(TOUCH_HINT_KEY, true);
		this.showTouchHint();
	}

	/** the "Writing with a finger?" notice (also a dev command, to check how it looks) */
	showTouchHint() {
		const frag = createFragment((f) => {
			const box = f.createDiv({ cls: "ink-hint" });
			box.createDiv({ cls: "ink-hint-title", text: "Writing with a finger?" });
			box.createDiv({ text: "Only a pen draws right now, so one finger moves the page. A rubber-tip stylus counts as a finger." });
			const row = box.createDiv({ cls: "ink-hint-row" });
			const btn = row.createEl("button", { text: "Let touch draw", cls: "mod-cta" });
			btn.addEventListener("click", (e) => { e.stopPropagation(); if (!this.engine.touchDraws) this.toggleTouch(); notice.hide(); });
			row.createSpan({ cls: "ink-hint-note", text: "or later with the hand button at the top" });
		});
		const notice = new Notice(frag, 15000);
	}

	private setTouch(on: boolean) {
		this.engine.touchDraws = on;
		if (on) this.engine.exitPenMode();
		this.touchAction.toggleClass("is-active", on);
		setIcon(this.touchAction, on ? "pointer" : "hand-metal");
		this.touchAction.setAttribute("aria-label", on ? "Touch draws: tap to turn the palm guard back on" : "Palm guard on: only the pen draws (tap to let touch draw)");
	}

	private setTool(t: Tool) {
		if (this.handOn) this.setHand(false);
		this.engine.tool = t;
		if (t !== "lasso") this.engine.clearSelection();
		if (t === "pen" || t === "eraser") this.penMode = t;
		this.engine.toolChanged();
		this.renderSplits();
	}

	// ---- hand: tap = stays on (pen/finger pan, zoom fixed); hold = pans only while held
	private handOn = false;
	/** the hand button was held (not tapped): the click that follows the release is not a toggle */
	private handHeld = false;
	private setHand(on: boolean) {
		this.handOn = on;
		this.engine.panMode = on;
		this.renderSplits();
	}
	private wireHand(b: HTMLElement) {
		let timer = 0;
		b.addEventListener("pointerdown", () => {
			if (this.editOn) return;
			this.handHeld = false;
			timer = window.setTimeout(() => { this.handHeld = true; this.engine.panMode = true; b.addClass("is-active"); }, 250);
		});
		const release = () => {
			window.clearTimeout(timer);
			if (this.handHeld) { this.engine.panMode = this.handOn; b.toggleClass("is-active", this.handOn); }
		};
		b.addEventListener("pointerup", release); b.addEventListener("pointercancel", release);
		b.addEventListener("contextmenu", (e) => e.preventDefault());
	}

	// ---- paired buttons: two modes per button; first tap selects it, tapping again while selected switches mode
	private penMode: "pen" | "eraser" = "pen";
	private splits: { b: HTMLElement; mode: () => 0 | 1; active: () => boolean }[] = [];
	/** single buttons that show a ring while their tool, colour or size is the one in use */
	private actives: { b: HTMLElement; on: () => boolean }[] = [];

	private splitBtn(parent: HTMLElement, key: string, label: string, halves: [Fill, Fill],
		mode: () => 0 | 1, active: () => boolean, onClick: () => void) {
		const b = this.btn(parent, key, label, null, onClick);
		b.empty(); b.addClass("ink-split");
		halves.forEach((fill, i) => fill(b.createSpan({ cls: "ink-half " + (i ? "is-b" : "is-a") }).createSpan({ cls: "ink-half-in" })));
		b.createSpan({ cls: "ink-split-line" });
		this.splits.push({ b, mode, active });
		return b;
	}

	private renderSplits() {
		// every pen icon carries its nib in the current ink colour
		this.contentEl.querySelectorAll(".ink-nib").forEach((n) => n.setAttribute("fill", this.engine.color));
		for (const { b, on } of this.actives) b.toggleClass("is-active", on());
		if (this.shapeHalf && this.shapeHalf.dataset.kind !== (this.engine.shapeKind === "line" ? "line" : "arrow")) {
			const line = this.engine.shapeKind === "line";
			this.shapeHalf.dataset.kind = line ? "line" : "arrow";
			setIcon(this.shapeHalf, line ? "minus" : "move-up-right");
		}
		for (const { b, mode, active } of this.splits) {
			const m = mode();
			b.toggleClass("is-idle", !active());
			b.querySelectorAll(".ink-half").forEach((h, i) => { h.toggleClass("is-on", i === m); h.toggleClass("is-off", i !== m); });
		}
	}

	private sizeLabel = "S";
	/** the paired shape button's second half: arrow or line, whichever the shape tool gives */
	private shapeHalf: HTMLElement | null = null;

	/** drop a page line (length from settings) and switch to lasso so it can be dragged into place */
	addPageLine() {
		this.engine.addPageLine(live.settings.pageLineLength);
		this.setTool("lasso");
	}

	private setSize(label: string) {
		const sz = SIZES.find(([l]) => l === label)![1];
		if (this.engine.restyleSelection({ size: sz })) { this.sizeLabel = label; this.renderSplits(); return; } // resize the selected ink instead
		this.engine.size = sz; this.sizeLabel = label; this.setTool(this.engine.tool === "shape" || this.engine.tool === "text" ? this.engine.tool : "pen");
	}

	private colorIdx = 0;
	private setColor(idx: number) {
		const c = COLORS[idx][0];
		this.colorIdx = idx;
		// with ink selected: recolour it and keep the selection; otherwise pick the pen colour
		if (this.engine.restyleSelection({ color: c })) { this.renderSplits(); return; }
		this.engine.color = c; this.setTool(this.engine.tool === "shape" || this.engine.tool === "text" ? this.engine.tool : "pen");
	}

	/** every button the menu can hold: what it shows and what it does. Where each one sits comes from the layout (toolbar.ts). */
	private toolItems(): Record<string, ToolItem> {
		const e = this.engine;
		const icon = (name: string): Fill => (el) => setIcon(el, name);
		const svg = (inner: string): Fill => (el) => setSvg(el, `<svg viewBox="0 0 24 24">${inner}</svg>`);
		// pen drawn with its nib in the current ink colour (see renderSplits)
		const pen = svg(`<path d="M17 3l4 4L8 20l-5 1 1-5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path class="ink-nib" d="M4 16l4 4-5 1z" stroke="none"/>`);
		const scribble = (c: string) => svg(`<path d="M3 15c3-7 6 3 9-3s6 4 9-2" fill="none" stroke="${c}" stroke-width="3.2" stroke-linecap="round"/>`);
		const weight = (w: number) => svg(`<path d="M4 16c4-8 8 4 16-6" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round"/>`);
		const isPen = () => !this.handOn && (e.tool === "pen" || e.tool === "eraser");
		const isLasso = () => !this.handOn && e.tool === "lasso";
		const isShape = () => !this.handOn && e.tool === "shape";
		// a paired colour or size button switches only while it applies to something; otherwise the tap just goes back to the pen
		const applies = () => e.tool === "pen" || e.tool === "shape" || e.tool === "text" || e.selection.length > 0;
		const KINDS: ShapeKind[] = ["rect", "arrow", "line"];
		const shape = (kind: ShapeKind, label: string, name: string): ToolItem => ({
			label, title: label, icon: name, run: () => { e.shapeKind = kind; this.setTool("shape"); }, on: () => isShape() && e.shapeKind === kind,
		});
		return {
			pen: {
				label: "Pen / eraser (tap again to switch)", title: "Pen / eraser", icon: "pencil",
				run: () => this.setTool(isPen() ? (this.penMode === "pen" ? "eraser" : "pen") : this.penMode),
				split: { halves: [pen, icon("eraser")], mode: () => (this.penMode === "pen" ? 0 : 1), active: isPen, tool: true },
			},
			"pen-solo": { label: "Pen", title: "Pen", icon: "pencil", draw: pen, run: () => this.setTool("pen"), on: () => !this.handOn && e.tool === "pen" },
			eraser: { label: "Eraser", title: "Eraser", icon: "eraser", run: () => this.setTool("eraser"), on: () => !this.handOn && e.tool === "eraser" },
			lasso: {
				label: "Lasso / box select (tap again to switch)", title: "Lasso / box select", icon: "lasso",
				run: () => { if (isLasso()) e.boxSelect = !e.boxSelect; this.setTool("lasso"); },
				split: { halves: [icon("lasso"), icon("square-dashed")], mode: () => (e.boxSelect ? 1 : 0), active: isLasso, tool: true },
			},
			"lasso-solo": { label: "Lasso: circle ink to select it", title: "Lasso", icon: "lasso", run: () => { e.boxSelect = false; this.setTool("lasso"); }, on: () => isLasso() && !e.boxSelect },
			box: { label: "Box select: drag a box around ink to select it", title: "Box select", icon: "square-dashed", run: () => { e.boxSelect = true; this.setTool("lasso"); }, on: () => isLasso() && e.boxSelect },
			color: {
				label: "Colour: black / red (tap again to switch)", title: "Colour: black / red", icon: "palette",
				run: () => this.setColor(applies() ? 1 - this.colorIdx : this.colorIdx),
				split: { halves: [scribble(COLORS[0][0]), scribble(COLORS[1][0])], mode: () => (this.colorIdx ? 1 : 0), active: () => true },
			},
			black: { label: "Black ink", title: "Black ink", icon: "palette", draw: scribble(COLORS[0][0]), run: () => this.setColor(0), on: () => this.colorIdx === 0 },
			red: { label: "Red ink", title: "Red ink", icon: "palette", draw: scribble(COLORS[1][0]), run: () => this.setColor(1), on: () => this.colorIdx === 1 },
			size: {
				label: "Size: S / M (tap again to switch)", title: "Size: fine / medium", icon: "minus",
				run: () => this.setSize(applies() ? (this.sizeLabel === "S" ? "M" : "S") : this.sizeLabel),
				split: { halves: [weight(1.6), weight(3.6)], mode: () => (this.sizeLabel === "S" ? 0 : 1), active: () => true },
			},
			"size-s": { label: "Fine line (S)", title: "Fine line", icon: "minus", draw: weight(1.6), run: () => this.setSize("S"), on: () => this.sizeLabel === "S" },
			"size-m": { label: "Medium line (M)", title: "Medium line", icon: "minus", draw: weight(3.6), run: () => this.setSize("M"), on: () => this.sizeLabel === "M" },
			// shapes: box, then arrow, then line; ends dropped in a box (or link box) attach to it
			shape: {
				label: "Shapes: box / arrow / line (tap again to switch)", title: "Shapes: box / arrow / line", icon: "square",
				run: () => { if (isShape()) e.shapeKind = KINDS[(KINDS.indexOf(e.shapeKind) + 1) % KINDS.length]; this.setTool("shape"); },
				split: {
					halves: [icon("square"), (el) => { this.shapeHalf = el; el.dataset.kind = "arrow"; setIcon(el, "move-up-right"); }],
					mode: () => (e.shapeKind === "rect" ? 0 : 1), active: isShape, tool: true,
				},
			},
			rect: shape("rect", "Box", "square"),
			arrow: shape("arrow", "Arrow", "move-up-right"),
			line: shape("line", "Line", "minus"),
			// text: tap anywhere to type, or tap a box or text to type in it
			text: { label: "Text: tap anywhere to type, or tap a box to type in it", title: "Text", icon: "type", run: () => this.setTool("text"), on: () => !this.handOn && e.tool === "text" },
			hand: {
				label: "Hand: move the page (tap to keep on, hold to move while held)", title: "Hand: move the page", icon: "hand",
				run: () => {
					if (this.handHeld) { this.handHeld = false; return; } // that was a hold, not a tap
					this.setHand(!this.handOn);
					if (this.handOn) e.clearSelection();
				},
				on: () => this.handOn, wire: (b) => this.wireHand(b),
			},
			undo: { label: "Undo", title: "Undo", icon: "undo-2", run: () => e.undo() },
			redo: { label: "Redo", title: "Redo", icon: "redo-2", run: () => e.redo() },
			paste: { label: "Paste: copied ink, or a picture or text copied anywhere", title: "Paste", icon: "clipboard-paste", run: () => { void this.paste(); } },
			pageline: { label: "Add page line", title: "Add page line", icon: "separator-vertical", run: () => this.addPageLine() },
			link: { label: "Insert link to note", title: "Insert link to note", icon: "link", run: () => { void this.insertLink(); } },
			picture: { label: "Insert picture", title: "Insert picture…", icon: "image-plus", run: () => this.pickImage() },
			touch: { label: "Touch draws (palm guard off)", title: "Touch draws (palm guard off)", icon: "hand-metal", run: () => this.toggleTouch(), on: () => e.touchDraws, check: true },
		};
	}

	private items: Record<string, ToolItem> = {};
	private bar!: HTMLElement;
	private acts!: HTMLElement;

	/** the layout in use: the chosen ready-made one, or the user's own */
	private layout(): ToolbarLayout {
		const s = live.settings;
		return normalizeLayout(s.toolbarLayout ?? PRESETS[isPreset(s.toolbarPreset) ? s.toolbarPreset : "paper"].layout);
	}
	private position(): ToolbarPosition {
		const p = live.settings.toolbarPosition;
		return POSITIONS.includes(p) ? p : "right";
	}

	private buildToolbar() {
		// Two clusters (Linea/Procreate-style): drawing tools as a block on one edge (2 columns on a side,
		// one row along the top or bottom), actions as a small row in a corner (thumb reach).
		this.scrim = this.contentEl.createDiv({ cls: "ink-scrim is-hidden" });
		this.bar = this.contentEl.createDiv({ cls: "ink-toolbar" });
		this.bar.dataset.zone = "tools";
		this.acts = this.contentEl.createDiv({ cls: "ink-actions" });
		this.acts.dataset.zone = "actions";
		this.editEl = this.contentEl.createDiv({ cls: "ink-edit is-hidden" });
		this.dropMark = this.contentEl.createDiv({ cls: "ink-drop-mark is-hidden" });
		this.edgeHint = this.contentEl.createDiv({ cls: "ink-edge-hint is-hidden" });
		this.refreshToolbar();
	}

	/** draw the menu again from the settings (layout, position, pins) */
	refreshToolbar() {
		const pos = this.position();
		for (const p of POSITIONS) this.contentEl.toggleClass("ink-pos-" + p, p === pos);
		this.renderToolbar();
	}

	private renderToolbar() {
		const layout = this.layout();
		this.items = this.toolItems();
		this.bar.empty(); this.acts.empty();
		this.buttons.clear(); this.splits = []; this.actives = []; this.shapeHalf = null;
		for (const zone of ["tools", "actions"] as const) {
			for (const id of layout[zone]) {
				const b = this.makeItem(zone === "tools" ? this.bar : this.acts, id);
				if (b) this.wireDrag(b, id);
			}
		}
		this.makeMore(layout);
		this.pinKeys = layout.tools;
		this.bar.toggleClass("is-empty", !layout.tools.length);
		this.pinBtn = this.btn(this.bar, "pins", "Choose what stays visible: tap buttons to pin or unpin them", "pin", () => this.setPinEdit(!this.pinEdit));
		this.pinBtn.addClass("ink-pinbtn");
		const grip = this.bar.createEl("button", { cls: "ink-btn ink-pinbtn ink-gripbtn", attr: { "aria-label": "Drag to an edge of the page to move the toolbar there" } });
		setIcon(grip, "move");
		this.wireGrip(grip);
		this.expandBtn = this.btn(this.bar, "expand", "Show all tools", "chevron-left", () => this.setExpanded(!this.expanded));
		this.expandBtn.addClass("ink-edge-tab");
		if (this.editOn) this.renderEditTray(layout);
		this.applyPins();
		this.renderSplits();
	}

	/** one button of the menu, built from its description */
	private makeItem(parent: HTMLElement, id: string): HTMLElement | null {
		const it = this.items[id];
		if (!it) return null;
		if (it.split) {
			const b = this.splitBtn(parent, id, it.label, it.split.halves, it.split.mode, it.split.active, it.run);
			if (it.split.tool) b.addClass("is-tool");
			return b;
		}
		const b = this.btn(parent, id, it.label, it.icon, it.run);
		if (it.draw) { b.empty(); it.draw(b); }
		const on = it.on;
		if (on) this.actives.push({ b, on });
		it.wire?.(b);
		return b;
	}

	/** the "…" button: always the last of the actions row. Its menu lists the buttons the layout puts there. */
	private makeMore(layout: ToolbarLayout) {
		const more = this.btn(this.acts, "more", "More", "more-horizontal", () => {
			const r = more.getBoundingClientRect(), v = this.contentEl.getBoundingClientRect();
			// open away from the corner the button is in
			const right = r.left + r.width / 2 > v.left + v.width / 2, low = r.top + r.height / 2 > v.top + v.height / 2;
			this.toggleMenu("more", (m) => {
				let group = "";
				for (const id of layout.more) {
					const it = this.items[id];
					if (!it) continue;
					// a line between kinds of buttons: tools you pick, things you do, switches
					const g = it.check ? "switch" : it.on ? "tool" : "action";
					if (group && g !== group) m.addSeparator();
					group = g;
					m.addItem((i) => {
						i.setTitle(it.title).setIcon(it.icon).onClick(() => it.run());
						if (it.on) i.setChecked(it.on());
					});
				}
				if (layout.more.length) m.addSeparator();
				m.addItem((i) => i.setTitle("Edit toolbar…").setIcon("settings-2").onClick(() => this.setEdit(true)));
				if (!live.settings.devMode) return;
				m.addSeparator();
				m.addItem((i) => i.setTitle("Performance overlay").setIcon("gauge").setChecked(!this.perfEl.hasClass("is-hidden")).onClick(() => this.togglePerf()));
				m.addSeparator();
				m.addItem((i) => i.setTitle("Smoothness tests (vs tldraw, developer mode)").setDisabled(true));
				const flag = (k: keyof Exp, title: string) => m.addItem((i) => i.setTitle(title).setChecked(!!exp[k]).onClick(() => this.setExp({ [k]: !exp[k] })));
				flag("crisp", "1 Sharp ink when still");
				flag("rafBatch", "2 Draw once per frame");
				flag("fps60", "2b Cap at 60 fps (tldraw)");
				flag("desync", "3 Low-latency canvas (ours)");
				flag("tlFilter", "4 tldraw point filter");
				flag("centerline", "5 Round-pen centerline (tldraw)");
				flag("noCoalesced", "7 Ignore extra pen samples (tldraw on iPad)");
				flag("tlPoints", "8 tldraw point smoothing (with 5)");
				flag("tlCurve", "9 tldraw curve shape (with 5)");
				m.addItem((i) => i.setTitle(`6 Smoothing ${exp.streamline} → ${this.nextStreamline()}`).onClick(() => this.setExp({ streamline: this.nextStreamline() })));
				m.addItem((i) => i.setTitle("All tldraw-like").setIcon("check-check").onClick(() => this.setExp(EXP_TLDRAW)));
				m.addItem((i) => i.setTitle("Reset to defaults").setIcon("rotate-ccw").onClick(() => this.setExp(EXP_DEFAULTS)));
			}, { x: right ? r.right : r.left, y: low ? r.top - 4 : r.bottom + 4, left: right });
		});
	}

	// ---- edge tab: the tool block folds into its edge, showing only the pinned buttons.
	// The tab opens all of them; touching the page folds it again. The pin button picks what stays.
	private pinKeys: string[] = [];
	private expanded = false;
	private pinEdit = false;
	private expandBtn!: HTMLElement;
	private pinBtn!: HTMLElement;

	private setExpanded(on: boolean) {
		this.expanded = on;
		if (!on) this.pinEdit = false;
		this.applyPins();
	}

	private setPinEdit(on: boolean) {
		this.pinEdit = on;
		if (on) this.expanded = true;
		this.applyPins();
	}

	private togglePin(key: string) {
		const s = live.settings;
		s.pinnedTools = s.pinnedTools.includes(key) ? s.pinnedTools.filter((k) => k !== key) : [...s.pinnedTools, key];
		void this.plugin().saveSettings();
		this.applyPins();
	}

	private applyPins() {
		const pins = new Set(live.settings.pinnedTools);
		const open = this.expanded || this.editOn; // arranging the menu needs every button on screen
		this.contentEl.toggleClass("ink-tools-collapsed", !open);
		this.contentEl.toggleClass("ink-pin-edit", this.pinEdit);
		for (const k of this.pinKeys) this.buttons.get(k)?.toggleClass("is-pinned", pins.has(k));
		// the tab's arrow shows where the block goes: out of its edge to open, back into it to fold
		const out = { right: "chevron-left", left: "chevron-right", top: "chevron-down", bottom: "chevron-up" };
		const back = { right: "chevron-right", left: "chevron-left", top: "chevron-up", bottom: "chevron-down" };
		setIcon(this.expandBtn, (open ? back : out)[this.position()]);
		this.expandBtn.setAttribute("aria-label", open ? "Fold the toolbar into the edge" : "Show all tools");
		setIcon(this.pinBtn, this.pinEdit ? "check" : "pin");
		this.pinBtn.setAttribute("aria-label", this.pinEdit ? "Done choosing pins" : "Choose what stays visible: tap buttons to pin or unpin them");
	}

	// ---- arranging the menu (More → Edit toolbar): drag buttons between the tool block, the actions row,
	// the More menu and "hidden"; tap a paired button to split it; drag the grip to move the block to another edge.
	private editOn = false;
	private editSel: string | null = null;
	private scrim!: HTMLElement;
	private editEl!: HTMLElement;
	private dropMark!: HTMLElement;
	private edgeHint!: HTMLElement;

	setEdit(on: boolean) {
		this.editOn = on;
		this.editSel = null;
		this.pinEdit = false;
		this.closeMenus();
		if (on && this.handOn) this.setHand(false);
		this.contentEl.toggleClass("ink-editing", on);
		this.scrim.toggleClass("is-hidden", !on);
		this.editEl.toggleClass("is-hidden", !on);
		this.renderToolbar();
	}

	/** keep the user's own layout (from now on it is "Custom") and redraw every open drawing */
	private saveLayout(l: ToolbarLayout, pins?: string[]) {
		const s = live.settings;
		s.toolbarLayout = l;
		s.toolbarPreset = "custom";
		if (pins) s.pinnedTools = pins;
		void this.plugin().saveSettings();
		this.plugin().refreshToolbars();
	}

	private renderEditTray(layout: ToolbarLayout) {
		const el = this.editEl, s = live.settings;
		el.empty();
		const head = el.createDiv({ cls: "ink-edit-head" });
		head.createDiv({ cls: "ink-edit-title", text: "Edit toolbar" });
		head.createEl("button", { cls: "mod-cta", text: "Done" }).addEventListener("click", () => this.setEdit(false));
		el.createDiv({ cls: "ink-edit-help", text: "Drag a button to move it: inside the toolbar, to the row of actions, or into the lists below." });

		const list = (zone: "more" | "hidden", title: string, ids: string[], empty: string) => {
			el.createDiv({ cls: "ink-edit-label", text: title });
			const box = el.createDiv({ cls: "ink-edit-list" });
			box.dataset.zone = zone;
			if (!ids.length) box.createDiv({ cls: "ink-edit-empty", text: empty });
			for (const id of ids) {
				const it = this.items[id];
				if (!it) continue;
				const chip = box.createDiv({ cls: "ink-chip" });
				this.makeItem(chip, id);
				chip.createSpan({ text: it.title });
				this.wireDrag(chip, id);
			}
		};
		list("more", "In the More (…) menu", layout.more, "Drag buttons here to keep them in the More menu.");
		list("hidden", "Hidden", hiddenItems(layout), "Drag buttons here to hide them.");

		// the tapped button: split a paired button in two, or put separate buttons back together
		const sel = this.editSel, it = sel ? this.items[sel] : null, zone = sel ? zoneOf(layout, sel) : null;
		const row = el.createDiv({ cls: "ink-edit-row" });
		const pins = s.pinnedTools;
		if (sel && it && PAIRS[sel] && zone) {
			row.createSpan({ text: it.title });
			row.createEl("button", { text: "Split into separate buttons" }).addEventListener("click", () => {
				this.editSel = null;
				this.saveLayout(splitPair(layout, sel), pins.includes(sel) ? [...pins, ...PAIRS[sel]] : undefined);
			});
		} else if (sel && it && pairOf(sel) && zone && zone !== "more") {
			const pair = pairOf(sel)!;
			row.createSpan({ text: it.title });
			row.createEl("button", { text: `Join into one button (${this.items[pair].title})` }).addEventListener("click", () => {
				this.editSel = null;
				this.saveLayout(joinPair(layout, sel), PAIRS[pair].some((x) => pins.includes(x)) ? [...pins, pair] : undefined);
			});
		} else {
			row.createSpan({ cls: "ink-edit-empty", text: "Tap a button that holds two tools to split it into separate buttons, or a separate one to join it back." });
		}

		const pos = el.createDiv({ cls: "ink-edit-row" });
		pos.createSpan({ text: "Toolbar on the" });
		for (const p of POSITIONS) {
			const b = pos.createEl("button", { text: p[0].toUpperCase() + p.slice(1) });
			b.toggleClass("mod-cta", p === this.position());
			b.addEventListener("click", () => this.setPosition(p));
		}
		const reset = el.createDiv({ cls: "ink-edit-row" });
		reset.createSpan({ text: "Start again from" });
		for (const [id, p] of Object.entries(PRESETS)) {
			const b = reset.createEl("button", { text: p.name, attr: { "aria-label": p.desc } });
			b.toggleClass("mod-cta", s.toolbarPreset === id);
			b.addEventListener("click", () => {
				this.editSel = null;
				applyPreset(s, id as PresetId);
				void this.plugin().saveSettings();
				this.plugin().refreshToolbars();
			});
		}
	}

	private setPosition(p: ToolbarPosition) {
		live.settings.toolbarPosition = p;
		void this.plugin().saveSettings();
		this.plugin().refreshToolbars();
	}

	/** while arranging: `el` (a button or a list chip) can be dragged to another place; a tap selects it */
	private wireDrag(el: HTMLElement, id: string) {
		el.dataset.item = id;
		if (!this.editOn) return;
		el.toggleClass("is-selected", this.editSel === id);
		el.addEventListener("pointerdown", (e) => {
			if (!this.editOn || e.button > 0) return;
			const r = el.getBoundingClientRect();
			let ghost: HTMLElement | null = null, drop: DropTarget | null = null;
			try { el.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone: the drag just ends early */ }
			const move = (ev: PointerEvent) => {
				if (ev.pointerId !== e.pointerId) return;
				if (!ghost) {
					if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 8) return; // still a tap
					ghost = el.cloneNode(true) as HTMLElement;
					ghost.addClass("ink-drag-ghost");
					ghost.removeClass("is-selected");
					ghost.removeAttribute("data-item");
					this.contentEl.appendChild(ghost);
					el.addClass("is-dragging");
				}
				const v = this.contentEl.getBoundingClientRect();
				ghost.setCssProps({
					"--ink-ghost-w": `${r.width}px`, "--ink-ghost-h": `${r.height}px`,
					"--ink-ghost-x": `${ev.clientX - v.left - r.width / 2}px`, "--ink-ghost-y": `${ev.clientY - v.top - r.height / 2}px`,
				});
				drop = this.dropTarget(ev.clientX, ev.clientY, id);
				this.showDrop(drop);
			};
			const end = (ev: PointerEvent) => {
				if (ev.pointerId !== e.pointerId) return;
				el.removeEventListener("pointermove", move);
				el.removeEventListener("pointerup", end);
				el.removeEventListener("pointercancel", end);
				this.showDrop(null);
				if (!ghost) { // a tap: select it (tap again to let go)
					if (ev.type === "pointerup") { this.editSel = this.editSel === id ? null : id; this.renderToolbar(); }
					return;
				}
				ghost.remove();
				el.removeClass("is-dragging");
				if (ev.type === "pointerup" && drop) this.saveLayout(moveItem(this.layout(), id, drop.zone, drop.before));
			};
			el.addEventListener("pointermove", move);
			el.addEventListener("pointerup", end);
			el.addEventListener("pointercancel", end);
		});
	}

	/** where a dragged button would land: the zone under (or near) the pointer and the button it goes in front of */
	private dropTarget(x: number, y: number, dragged: string): DropTarget | null {
		let zoneEl: HTMLElement | null = null, near = 28;
		this.contentEl.querySelectorAll<HTMLElement>("[data-zone]").forEach((z) => {
			const r = z.getBoundingClientRect();
			const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
			if (d < near) { near = d; zoneEl = z; }
		});
		const found = zoneEl as HTMLElement | null;
		if (!found) return null;
		const zone = found.dataset.zone as Zone | "hidden";
		if (zone === "hidden") return { zone, zoneEl: found, before: null, mark: null };
		const kids = Array.from(found.querySelectorAll<HTMLElement>("[data-item]")).filter((k) => k.dataset.item !== dragged);
		// reading order: the first button the pointer comes before (above its row, or left of its middle)
		for (const k of kids) {
			const r = k.getBoundingClientRect();
			if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) return { zone, zoneEl: found, before: k.dataset.item ?? null, mark: { x: r.left - 4, y: r.top, h: r.height } };
		}
		const last = kids[kids.length - 1]?.getBoundingClientRect();
		return { zone, zoneEl: found, before: null, mark: last ? { x: last.right + 1, y: last.top, h: last.height } : null };
	}

	private showDrop(t: DropTarget | null) {
		this.contentEl.querySelectorAll("[data-zone]").forEach((z) => z.toggleClass("is-drop-zone", z === t?.zoneEl));
		this.dropMark.toggleClass("is-hidden", !t?.mark);
		if (!t?.mark) return;
		const v = this.contentEl.getBoundingClientRect();
		this.dropMark.setCssProps({ "--ink-mark-x": `${t.mark.x - v.left}px`, "--ink-mark-y": `${t.mark.y - v.top}px`, "--ink-mark-h": `${t.mark.h}px` });
	}

	/** the grip on the tool block: drag it towards an edge of the page and the block moves there */
	private wireGrip(grip: HTMLElement) {
		grip.addEventListener("pointerdown", (e) => {
			if (!this.editOn || e.button > 0) return;
			let edge: ToolbarPosition | null = null;
			try { grip.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone: the drag just ends early */ }
			const show = (p: ToolbarPosition | null) => {
				this.edgeHint.toggleClass("is-hidden", !p);
				for (const q of POSITIONS) this.edgeHint.toggleClass("is-" + q, q === p);
			};
			const move = (ev: PointerEvent) => {
				if (ev.pointerId !== e.pointerId) return;
				if (!edge && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 8) return;
				// the closest edge of the drawing
				const v = this.contentEl.getBoundingClientRect();
				const d: [ToolbarPosition, number][] = [["left", ev.clientX - v.left], ["right", v.right - ev.clientX], ["top", ev.clientY - v.top], ["bottom", v.bottom - ev.clientY]];
				edge = d.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
				show(edge);
			};
			const end = (ev: PointerEvent) => {
				if (ev.pointerId !== e.pointerId) return;
				grip.removeEventListener("pointermove", move);
				grip.removeEventListener("pointerup", end);
				grip.removeEventListener("pointercancel", end);
				show(null);
				if (edge && ev.type === "pointerup") this.setPosition(edge);
			};
			grip.addEventListener("pointermove", move);
			grip.addEventListener("pointerup", end);
			grip.addEventListener("pointercancel", end);
		});
	}

	/** zoom chip, bottom-left: [padlock] [split number]. Zooming itself is pinch / ctrl-scroll.
	 *  Split number: large = current zoom, small faded = where a tap takes you (preferred, or back). */
	private zoomLockBtn!: HTMLElement;
	private zoomBack = 1; // zoom to return to when tapping while at the preferred zoom
	private buildZoom() {
		const z = this.contentEl.createDiv({ cls: "ink-zoom" });
		const LOCK_OPEN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 017.5-2"/></svg>`;
		const LOCK_SHUT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/></svg>`;
		// padlock: always visible; open + faded = unlocked, closed on dark = zoom frozen (pinch only pans)
		this.zoomLockBtn = z.createEl("button", { cls: "ink-btn ink-zoom-lockbtn", attr: { "aria-label": "Freeze zoom" } });
		setSvg(this.zoomLockBtn, LOCK_OPEN);
		this.zoomLockBtn.addEventListener("click", () => {
			const on = this.engine.zoomLocked = !this.engine.zoomLocked;
			this.zoomLockBtn.toggleClass("is-locked", on);
			setSvg(this.zoomLockBtn, on ? LOCK_SHUT : LOCK_OPEN);
			this.zoomLockBtn.setAttribute("aria-label", on ? "Zoom frozen: tap to unfreeze" : "Freeze zoom");
		});
		// split number: tap = go to preferred; tap again while there = back to where you were
		this.zoomLabel = z.createEl("button", { cls: "ink-btn ink-zoom-split", attr: { "aria-label": "Go to preferred zoom (tap again to go back)" } });
		this.zoomLabel.createSpan({ cls: "ink-zoom-big" });
		this.zoomLabel.createSpan({ cls: "ink-zoom-small" });
		this.zoomLabel.createSpan({ cls: "ink-zoom-diag" });
		this.zoomPreset = this.zoomLabel;
		this.zoomLabel.addEventListener("click", () => {
			if (this.longPressed) { this.longPressed = false; return; }
			const pref = live.settings.preferredZoom / 100;
			if (Math.round(this.engine.cam.z * 100) === live.settings.preferredZoom) this.engine.setZoom(this.zoomBack);
			else { this.zoomBack = this.engine.cam.z; this.engine.setZoom(pref); }
		});
		this.onLongPress(this.zoomLabel, () => {
			const r = this.zoomLabel.getBoundingClientRect();
			this.toggleMenu("zoom", (m) => {
				m.addItem((i) => i.setTitle("Fit page").setIcon("maximize").onClick(() => this.engine.zoomToFit()));
				for (const p of [50, 100]) m.addItem((i) => i.setTitle(`${p}%`).onClick(() => this.engine.setZoom(p / 100)));
				m.addSeparator();
				m.addItem((i) => i.setTitle(`Set ${Math.round(this.engine.cam.z * 100)}% as preferred`).setIcon("home").onClick(async () => {
					live.settings.preferredZoom = Math.round(this.engine.cam.z * 100);
					await this.plugin().saveSettings();
					this.lastZoomText = ""; this.updateOverlays();
				}));
			}, { x: r.left, y: r.top - 4 });
		});
	}

	private longPressed = false;
	/** ~450 ms press opens a menu; the click that follows is swallowed */
	private onLongPress(el: HTMLElement, fn: () => void) {
		let t = 0;
		const cancel = () => window.clearTimeout(t);
		el.addEventListener("pointerdown", () => { cancel(); this.longPressed = false; t = window.setTimeout(() => { this.longPressed = true; fn(); }, 450); });
		el.addEventListener("pointerup", cancel); el.addEventListener("pointerleave", cancel); el.addEventListener("pointercancel", cancel);
		el.addEventListener("contextmenu", (e) => e.preventDefault());
	}

	isReadOnlyTldraw() { return !!this.tldraw; }

	private buildSelectionBar() {
		this.selBar = this.contentEl.createDiv({ cls: "ink-selbar is-hidden" });
		this.renderSelBar();
	}

	/**
	 * Selection bar, above the selection:
	 * - a link box (pencil tap): Open · Change · Delete
	 * - ink (lasso): Link · Move… · Copy · Duplicate · Copy to… · Delete
	 */
	private renderSelBar() {
		const bar = this.selBar;
		if (!bar) return;
		bar.empty();
		const btn = (icon: string, text: string | null, label: string, fn: (b: HTMLElement) => void) => {
			const b = bar.createEl("button", { cls: "ink-btn" + (text ? " has-text" : ""), attr: { "aria-label": label } });
			setIcon(b, icon);
			if (text) b.createSpan({ text });
			b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); fn(b); });
			return b;
		};
		const box = this.engine.selectedLinkBox();
		if (box?.link?.image) {
			btn("external-link", "Open", `Open ${box.link.label}`, () => this.engine.onLinkOpen(box.link!.target));
			btn("clipboard-copy", "Copy", "Copy the picture and the ink on it: paste it here or in another drawing", () => this.copySelection());
			btn("copy-plus", "Duplicate", "Duplicate on this page", () => this.engine.duplicateSelection());
		} else if (box) {
			btn("external-link", "Open", `Open ${box.link!.label}`, () => this.engine.onLinkOpen(box.link!.target));
			btn("pencil", "Change", "Point this box at another note", () => { void this.changeSelectedLink(); });
			btn("unlink", "Unlink", "Remove the link and keep the ink", () => this.engine.unlinkSelection());
		} else if (this.engine.selection.length) {
			const p = this.plugin();
			const frame = this.engine.selectedFrame();
			if (frame?.shape?.kind === "rect" || frame?.shape?.kind === "text") btn("type", "Text", "Edit the text (or tap it again)", () => this.editBoxText(frame));
			const ar = this.engine.selectedArrow();
			if (ar?.shape?.kind === "arrow" && ar.shape.heads) {
				const elbow = !!ar.shape.elbow;
				btn(elbow ? "spline" : "corner-down-right", elbow ? "Curve" : "Right angle", elbow ? "Make this arrow a curve" : "Make this arrow go at right angles", () => { this.engine.toggleElbow(); this.renderSelBar(); });
			}
			btn("link", "Link", "Link the selection to a note", () => { void this.insertLink(); });
			const transfer = (mode: "move" | "copy") => (b: HTMLElement) => {
				const r = b.getBoundingClientRect();
				this.toggleMenu(mode, (m) => {
					m.addItem((i) => i.setTitle("To a new drawing").setIcon("file-plus").onClick(() => p.transferSelection(this, mode, true)));
					m.addItem((i) => i.setTitle("To a drawing…").setIcon("folder-input").onClick(() => p.transferSelection(this, mode, false)));
				}, { x: r.left, y: r.bottom + 4 });
			};
			btn("folder-input", "Move…", "Move the selection to another drawing", transfer("move"));
			btn("clipboard-copy", "Copy", "Copy for Infinite Paper: paste it here or in another drawing", () => this.copySelection());
			btn("copy-plus", "Duplicate", "Duplicate the selection on this page", () => this.engine.duplicateSelection());
			btn("copy", "Copy to…", "Copy the selection to another drawing", transfer("copy"));
		}
		if (box || this.engine.selection.length) {
			// tap repeatedly to step the size: as if the ink had been written at another zoom
			btn("a-arrow-down", null, "Make smaller", () => { if (!this.engine.scaleSelection(1 / SCALE_STEP)) new Notice("A link box can't get any smaller"); });
			btn("a-arrow-up", null, "Make bigger", () => this.engine.scaleSelection(SCALE_STEP));
		}
		btn("trash-2", null, box?.link?.image ? "Delete the picture and the ink on it (the file stays in the vault)" : box ? "Delete the box and the ink inside it" : "Delete selection", () => this.deleteSelection());
		this.updateOverlays();
	}

	/** zoom label + selection bar position. A text update and one transform: no canvas work. */
	private lastZoomText = "";
	private updateOverlays() {
		this.placeLabelEditor();
		const t = Math.round(this.engine.cam.z * 100) + "%";
		const pref = live.settings.preferredZoom;
		const atPref = Math.round(this.engine.cam.z * 100) === pref;
		const small = (atPref ? Math.round(this.zoomBack * 100) : pref) + "";
		const key = t + "|" + small;
		if (key !== this.lastZoomText) {
			this.zoomLabel.querySelector(".ink-zoom-big")!.textContent = t.replace("%", "");
			this.zoomLabel.querySelector(".ink-zoom-small")!.textContent = small;
			this.zoomLabel.toggleClass("is-current", atPref);
			this.lastZoomText = key;
		}
		const b = this.engine.selectionScreenBox();
		const hide = !b || this.engine.isMovingSelection();
		this.selBar.toggleClass("is-hidden", hide);
		if (b && !hide) {
			const w = this.stage.clientWidth, bw = this.selBar.offsetWidth || 88;
			const x = Math.max(8, Math.min(w - bw - 8, (b.x0 + b.x1) / 2 - bw / 2));
			// above the box; below it if there's no room above (toolbar); inside the view when the box runs past both edges
			const h = this.stage.clientHeight;
			const y = b.y0 - 52 >= 8 ? b.y0 - 52 : b.y1 + 8 <= h - 52 ? b.y1 + 8 : 64;
			this.selBar.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
		}
	}

	// ---------- copy and paste ----------
	// Copied ink is kept by the plugin (so it pastes into any drawing) and the system clipboard gets its typed words.
	// Paste looks at the system clipboard first: text copied somewhere else since then becomes a text box.

	/** the event is for this drawing: it's the active view and the focus isn't in a text field */
	private ownsClipboardEvent(e: ClipboardEvent) {
		const n = e.target as Node | null, t = n?.instanceOf(HTMLElement) ? n : null;
		if (t && (t.isContentEditable || t.instanceOf(HTMLInputElement) || t.instanceOf(HTMLTextAreaElement))) return false;
		return this.app.workspace.getActiveViewOfType(InkView) === this;
	}

	private onClipboardEvent(e: ClipboardEvent, cut: boolean) {
		if (!this.ownsClipboardEvent(e) || !e.clipboardData) return;
		const clip = this.engine.copySelection();
		if (!clip) return;
		e.preventDefault();
		// always write something, so what was on the clipboard before can't be mistaken for newer than this copy
		e.clipboardData.setData("text/plain", clip.text);
		e.clipboardData.setData("text/html", clipHtml(clip.text));
		this.plugin().clip = { ...clip, synced: true };
		if (cut) this.deleteSelection();
	}

	/** selection bar "Copy" */
	copySelection() {
		const clip = this.engine.copySelection();
		if (!clip) return;
		const held: Clip & { synced: boolean } = { ...clip, synced: false };
		this.plugin().clip = held;
		// started inside the tap (Safari requires it); if it fails, paste prefers the copied ink
		const items: Record<string, Blob> = { "text/html": new Blob([clipHtml(clip.text)], { type: "text/html" }) };
		if (clip.text) items["text/plain"] = new Blob([clip.text], { type: "text/plain" });
		const done = () => { held.synced = true; };
		try { navigator.clipboard.write([new ClipboardItem(items)]).then(done, () => { if (clip.text) navigator.clipboard.writeText(clip.text).then(done, () => {}); }); }
		catch { /* no clipboard access: the copy still pastes inside the plugin */ }
		new Notice(`Copied ${clip.strokes.length === 1 ? "1 item" : `${clip.strokes.length} items`}. Paste it in this or another drawing.`, 2500);
	}

	/** everything on the page selected, with the lasso tool so it can be dragged */
	selectAll() {
		this.setTool("lasso");
		if (!this.engine.selectAll()) { new Notice("The page is empty."); return; }
		const n = this.engine.selection.length;
		new Notice(`Selected everything on the page (${n.toLocaleString()} ${n === 1 ? "item" : "items"}).`, 2500);
	}

	/** the selection as a PNG on the system clipboard (white background), to paste into other apps */
	copyAsPicture() {
		const c = this.engine.selectionCanvas();
		if (!c) { new Notice(this.engine.selection.length ? "Too much is selected to copy as one picture. Select a smaller part." : "Select something first."); return; }
		// the picture is handed over as a promise, inside the tap (Safari requires it)
		const png = new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("couldn't make the picture"))), "image/png"));
		try {
			navigator.clipboard.write([new ClipboardItem({ "image/png": png })]).then(
				() => new Notice("Copied as a picture. Paste it in any app.", 2500),
				(e) => new Notice(`Couldn't copy the picture: ${(e as Error)?.message ?? e}`, 0));
		} catch (e) { new Notice(`Couldn't copy the picture: ${(e as Error)?.message ?? e}`, 0); }
	}

	/** toolbar "Paste": read the system clipboard, then paste what's newest */
	async paste(at?: [number, number]) {
		let image: Blob | null = null, text = "", readOk = false;
		try {
			for (const it of await navigator.clipboard.read()) {
				const img = it.types.find((t) => t.startsWith("image/"));
				if (img && !image) image = await it.getType(img);
				if (it.types.includes("text/plain")) text = await (await it.getType("text/plain")).text();
			}
			readOk = true;
		} catch {
			// no access to pictures (or an older browser): plain text may still be readable
			try { text = await navigator.clipboard.readText(); readOk = true; } catch { /* handled below: copied ink still pastes */ }
		}
		this.pasteContent({ image, text, readOk, at });
	}

	/**
	 * Long press with a finger, or right-click: Cut · Copy · Duplicate · Delete for what's selected (the thing under the
	 * finger is selected first), then Paste and the inserts, which land where you pressed.
	 */
	private showContextMenu(sx: number, sy: number) {
		const at = this.engine.toWorld(sx, sy), r = this.stage.getBoundingClientRect();
		this.openMenu?.menu.hide();
		this.toggleMenu("context", (m) => {
			if (this.engine.selection.length) {
				m.addItem((i) => i.setTitle("Cut").setIcon("scissors").onClick(() => { this.copySelection(); this.deleteSelection(); }));
				m.addItem((i) => i.setTitle("Copy for Infinite Paper").setIcon("clipboard-copy").onClick(() => this.copySelection()));
				m.addItem((i) => i.setTitle("Copy for other apps").setIcon("image").onClick(() => this.copyAsPicture()));
				m.addItem((i) => i.setTitle("Duplicate").setIcon("copy-plus").onClick(() => this.engine.duplicateSelection()));
				m.addItem((i) => i.setTitle("Delete").setIcon("trash-2").onClick(() => this.deleteSelection()));
				m.addSeparator();
				const p = this.plugin();
				m.addItem((i) => i.setTitle("Move to drawing…").setIcon("folder-input").onClick(() => p.transferSelection(this, "move", false)));
				m.addItem((i) => i.setTitle("Copy to drawing…").setIcon("copy").onClick(() => p.transferSelection(this, "copy", false)));
				m.addSeparator();
			}
			m.addItem((i) => i.setTitle("Paste").setIcon("clipboard-paste").onClick(() => { void this.paste(at); }));
			m.addItem((i) => i.setTitle("Insert picture…").setIcon("image-plus").onClick(() => this.pickImage(at)));
			m.addItem((i) => i.setTitle("Insert link to note").setIcon("link").onClick(() => { void this.insertLinkAt(at); }));
			m.addSeparator();
			m.addItem((i) => i.setTitle("Select all").setIcon("box-select").onClick(() => this.selectAll()));
		}, { x: r.left + sx, y: r.top + sy });
	}

	private async insertLinkAt(at: [number, number]) {
		if (this.tldraw) { new Notice("This tldraw note is read-only. Make a copy first."); return; }
		const link = await this.pickNote("Link to a note…");
		if (link) this.engine.selectLink(this.engine.insertLink(link, at));
	}

	private pasteContent(c: { image: Blob | null; text: string; readOk: boolean; at?: [number, number] }) {
		if (this.tldraw) { new Notice("This tldraw note is read-only. Make a copy first."); return; }
		if (this.unreadable !== null) return;
		const clip = this.plugin().clip, text = c.text.trim();
		// our copied ink is the newest thing unless the clipboard now holds other text, or a picture and no text
		const ours = !!clip && (!clip.synced || !c.readOk || (text ? text === clip.text.trim() : !c.image));
		if (ours && clip) { this.engine.pasteClip(clip, c.at); return; }
		if (text) { this.pasteText(c.text, c.at); return; }
		if (c.image) { void this.pasteImage(c.image, c.at); return; }
		new Notice(c.readOk ? "Nothing to paste. Copy ink with the lasso, or text anywhere." : "Couldn't read the clipboard. Copied ink still pastes; for outside text, allow pasting when asked.");
	}

	/** a drop from another app */
	private pasteOutside(image: Blob | null, text: string, at?: [number, number]) {
		if (this.tldraw) { new Notice("This tldraw note is read-only. Make a copy first."); return; }
		if (this.unreadable !== null) return;
		if (image) void this.pasteImage(image, at); else if (text.trim()) this.pasteText(text, at);
	}

	/** More → Insert picture…: the system's file / photo picker */
	private pickImage(at?: [number, number]) {
		const input = this.contentEl.createEl("input", { cls: "ink-file-input", attr: { type: "file", accept: "image/*" } });
		input.addEventListener("change", () => { const f = input.files?.[0]; input.remove(); if (f) this.pasteOutside(f, "", at); });
		input.click();
	}

	/**
	 * A pasted or dropped picture: saved as a file where the vault keeps attachments (as a pasted image in a note would be),
	 * then placed in the middle of the view. The drawing only holds a link to the file.
	 */
	private async pasteImage(blob: Blob, at?: [number, number]) {
		const here = this.file;
		if (!here) return;
		try {
			const KEEP: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
			const bmp = await decodeImage(blob);
			let ext = KEEP[blob.type];
			const pw = bmp.width, ph = bmp.height;
			if (!ext) {
				// a format Obsidian may not show (TIFF, HEIC): keep a PNG instead
				const c = createEl("canvas"); c.width = pw; c.height = ph;
				c.getContext("2d")!.drawImage(bmp, 0, 0);
				const png = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
				if (!png) throw new Error("couldn't convert the picture");
				blob = png; ext = "png";
			}
			const name = blob instanceof File && blob.name && !/^image\.\w+$/i.test(blob.name) ? blob.name.replace(/\.\w+$/, "") : `Pasted image ${timestamp()}`;
			const path = await this.app.fileManager.getAvailablePathForAttachment(`${name}.${ext}`, here.path);
			const file = await this.app.vault.createBinary(path, await blob.arrayBuffer());
			if (this.file !== here) return;
			const target = this.app.metadataCache.fileToLinktext(file, here.path);
			const src = shrinkImage(bmp);
			this.engine.setImage(target, src);
			const [w, h] = this.engine.imageSize(pw, ph);
			this.engine.insertImage({ target, label: file.name, src }, w, h, at);
		} catch (e) {
			console.error("Infinite Paper: paste picture failed", e);
			new Notice(`Couldn't paste the picture: ${(e as Error)?.message ?? e}`, 0);
		}
	}

	/** read a picture's file for the drawing (asked by the engine, once per file) */
	private async loadImage(target: string) {
		const here = this.file;
		const file = here ? this.app.metadataCache.getFirstLinkpathDest(target, here.path) : null;
		let src: CanvasImageSource | null = null;
		try { if (file instanceof TFile) src = shrinkImage(await decodeImage(new Blob([await this.app.vault.readBinary(file)]))); }
		catch (e) { console.error("Infinite Paper: couldn't load picture", target, e); }
		if (this.file === here) this.engine.setImage(target, src);
	}

	/** outside text: `[[a note]]` becomes a link box, anything else a text box */
	private pasteText(raw: string, at?: [number, number]) {
		const m = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]$/.exec(raw.trim());
		const dest = m && this.file ? this.app.metadataCache.getFirstLinkpathDest(m[1].trim(), this.file.path) : null;
		if (dest && this.file) {
			this.engine.selectLink(this.engine.insertLink({ target: this.app.metadataCache.fileToLinktext(dest, this.file.path), label: dest.basename }, at));
			return;
		}
		const MAX = 20000;
		if (raw.length > MAX) new Notice(`Only the first ${MAX.toLocaleString()} characters were pasted.`);
		this.engine.insertText(raw.slice(0, MAX), at);
	}

	// ---------- typed labels: a text field over the box while typing ----------
	private labelEl: HTMLTextAreaElement | null = null;

	/** type a box's label: a text field sits over the box until it loses focus (Escape, or a tap elsewhere) */
	editBoxText(box: Stroke) {
		if (this.labelEl || !this.engine.beginTextEdit(box)) return;
		const ta = this.labelEl = this.contentEl.createEl("textarea", { cls: "ink-label-edit", attr: { "aria-label": "Box label", rows: "1" } });
		ta.value = box.shape?.kind === "rect" || box.shape?.kind === "text" ? box.shape.text ?? "" : "";
		ta.toggleClass("is-free", box.shape?.kind === "text");
		ta.toggleClass("is-wrap", box.shape?.kind === "text" && !!box.shape.wrap);
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			const text = ta.value;
			this.labelEl = null;
			ta.remove();
			this.engine.endTextEdit(text);
		};
		ta.addEventListener("input", () => this.placeLabelEditor());
		ta.addEventListener("blur", finish);
		ta.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); ta.blur(); } });
		this.placeLabelEditor();
		ta.focus();
		ta.setSelectionRange(ta.value.length, ta.value.length);
	}

	/** keep the text field on its box (camera moves, typing) */
	private placeLabelEditor() {
		const ta = this.labelEl, b = ta && this.engine.textEditScreen(ta.value);
		if (!ta || !b) return;
		const w = Math.max(b.fs, b.x1 - b.x0 - 2 * b.pad);
		// values go in as CSS variables; styles.css applies them (.ink-label-edit)
		ta.setCssProps({ "--ink-label-font": `${b.fs}px ${b.font}`, "--ink-label-line": String(b.line), "--ink-label-color": b.color, "--ink-label-width": `${w}px` });
		// measure the text's height with the field collapsed
		ta.addClass("is-measuring");
		const h = ta.scrollHeight;
		ta.removeClass("is-measuring");
		// a box's label is centred in the box; free text grows down from its top-left
		const top = b.free ? b.y0 : (b.y0 + b.y1) / 2 - h / 2;
		ta.setCssProps({ "--ink-label-height": `${h}px`, "--ink-label-x": `${Math.round(b.x0 + b.pad)}px`, "--ink-label-y": `${Math.round(top)}px` });
	}

	private nextStreamline() {
		const steps = [0.62, 0.64, 0.5, 0.4, 0.3, 0.75];
		return steps[(steps.indexOf(exp.streamline) + 1) % steps.length] ?? 0.62;
	}

	setExp(patch: Partial<Exp>) {
		Object.assign(exp, patch);
		saveExp(this.app);
		this.engine.applyExp();
		new Notice(`${expLabel()}`, 2000);
	}

	togglePerf(force?: boolean) {
		const show = force ?? this.perfEl.hasClass("is-hidden");
		this.perfEl.toggleClass("is-hidden", !show);
		window.clearInterval(this.perfTimer);
		if (!show) return;
		const fmt = (n: number) => n.toFixed(1);
		const render = () => {
			const s = this.engine.stats();
			this.perfEl.setText(
				`strokes ${s.strokes}  zoom ${s.zoom.toFixed(2)}  level ${s.level}\n` +
				`pen→pixels  avg ${fmt(s.inputAvg)} ms  max ${fmt(s.inputMax)} ms\n` +
				`compose     avg ${fmt(s.composeAvg)} ms  max ${fmt(s.composeMax)} ms\n` +
				`frame gap   avg ${fmt(s.gapAvg)} ms  max ${fmt(s.gapMax)} ms (pan/zoom)\n` +
				`tiles cached ${s.tilesCached}  queued ${s.tilesQueued}  rendered ${s.tilesRendered} (${fmt(s.tileMs)} ms, ${s.strokesDrawn} fills)\n` +
				`load ${fmt(s.loadMs)} ms  save ${fmt(s.saveMs)} ms  file ${(s.fileBytes / 1e6).toFixed(2)} MB\n` +
				`— writing [${expLabel()}]\n` +
				`pen events/s ${s.evtRate.toFixed(0)}  draws/s ${s.drawRate.toFixed(0)}\n` +
				`draw gap    avg ${fmt(s.drawGapAvg)} ms  max ${fmt(s.drawGapMax)} ms\n` +
				`event→drawn avg ${fmt(s.latAvg)} ms  max ${fmt(s.latMax)} ms\n` +
				`ink trails pen avg ${fmt(s.tailAvg)} px  max ${fmt(s.tailMax)} px\n` +
				`sharp redraw ${fmt(s.crispMs)} ms (${s.crispStrokes} strokes)`
			);
		};
		render();
		this.perfTimer = window.setInterval(render, 500);
		this.perfEl.onclick = () => this.engine.resetPerf();
	}
}

/** what the system clipboard gets as rich text for copied ink: its typed words (or a blank, so the clipboard is still replaced) */
function clipHtml(text: string): string {
	const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
	return `<span>${esc || "&nbsp;"}</span>`;
}

type Decoded = ImageBitmap | HTMLCanvasElement;
const decodeImage = (blob: Blob): Promise<ImageBitmap> => createImageBitmap(blob);

/** pictures are kept at most this many pixels on the long side in memory (the file keeps its full size) */
const IMAGE_MAX_PX = 2400;
function shrinkImage(bmp: ImageBitmap): Decoded {
	const k = IMAGE_MAX_PX / Math.max(bmp.width, bmp.height);
	if (k >= 1) return bmp;
	const c = createEl("canvas");
	c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
	c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
	bmp.close();
	return c;
}

/** now as YYYYMMDDHHmmss, local time (the name Obsidian gives a pasted image) */
function timestamp(): string {
	const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
