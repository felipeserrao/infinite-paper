import { AbstractInputSuggest, App, PluginSettingTab, Setting, TFolder, moment, normalizePath } from "obsidian";
import type InfinitePaperPlugin from "./main";
import { PRESETS, PresetId, ToolbarLayout, ToolbarPosition, isPreset } from "./toolbar";

// Not in the public typings, but long-standing and widely used: the "Files and links" attachment setting.
declare module "obsidian" { interface Vault { getConfig?(key: string): unknown } }
/** set at build time: JSON details of a test build, "" for a release build */
declare const INFINITE_PAPER_BUILD: string;

interface TestBuild { n: number; date: string; parts: { goal: string; who: string }[]; branch: string; commit: string; dirty: boolean }

/** where new drawings (and drawings converted from tldraw) are created — same choices as the tldraw plugin */
export type DestinationMethod = "default-folder" | "colocate" | "attachments-folder";

export interface InkSettings {
	destinationMethod: DestinationMethod;
	/** used by "default-folder"; "" = vault root */
	defaultFolder: string;
	/** used by "colocate": subfolder of the active note's folder ("" = same folder) */
	colocationSubfolder: string;
	newFilePrefix: string;
	newFileTimeFormat: string;
	/** length of the vertical "page line" the toolbar button drops, in canvas units */
	pageLineLength: number;
	/** zoom (in %) the zoom chip's ⌂ button jumps to */
	preferredZoom: number;
	/** open tldraw notes in Ink (read-only; the first edit makes an Ink copy) instead of the tldraw plugin */
	openTldrawInInk: boolean;
	/** show the developer tools: smoothness tests, performance overlay, compare/stress-test commands */
	devMode: boolean;
	/** shape of each line in a drawing's link list; {{link}} is replaced by [[target]] */
	linkLineTemplate: string;
	/** save new strokes as their smoothed, simplified line: much smaller files, ink within about 1 px */
	compactInk: boolean;
	/** once the pen touches the page, one finger stops moving it (tldraw's pen mode); two fingers still pan and zoom */
	penMode: boolean;
	/** dashed guide lines while dragging a selection: horizontal when moving up/down, vertical when moving sideways */
	moveGuides: boolean;
	/** toolbar buttons that stay visible when the toolbar is folded into the edge (this device only) */
	pinnedTools: string[];
	/** the menu's layout: one of the ready-made ones, or "custom" (then `toolbarLayout` holds it) */
	toolbarPreset: PresetId | "custom";
	/** the user's own layout, made in "Edit toolbar"; null while a ready-made one is in use */
	toolbarLayout: ToolbarLayout | null;
	/** the edge of the drawing the tool block sits on */
	toolbarPosition: ToolbarPosition;
}

export const DEFAULT_SETTINGS: InkSettings = {
	destinationMethod: "default-folder",
	defaultFolder: "",
	colocationSubfolder: "",
	newFilePrefix: "iPaper ",
	newFileTimeFormat: "YYYY-MM-DD h.mmA",
	pageLineLength: 6500,
	preferredZoom: 70,
	openTldrawInInk: false,
	devMode: false,
	linkLineTemplate: "- {{link}}",
	compactInk: false,
	penMode: false,
	moveGuides: false,
	pinnedTools: ["pen", "lasso"],
	toolbarPreset: "paper",
	toolbarLayout: null,
	toolbarPosition: "right",
};

/** switch to a ready-made layout: its buttons, and the ones it keeps visible when the toolbar is folded */
export function applyPreset(s: InkSettings, id: PresetId) {
	s.toolbarPreset = id;
	s.toolbarLayout = null;
	s.pinnedTools = [...PRESETS[id].pins];
}

/** the plugin's current settings, for code (like the view) that has no handle on the plugin */
export const live: { settings: InkSettings } = { settings: { ...DEFAULT_SETTINGS } };

class FolderSuggest extends AbstractInputSuggest<TFolder> {
	constructor(app: App, private input: HTMLInputElement, private onPick: (v: string) => void) { super(app, input); }
	getSuggestions(q: string): TFolder[] {
		const lq = q.toLowerCase();
		return this.app.vault.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder && f.path.toLowerCase().includes(lq))
			.slice(0, 50);
	}
	renderSuggestion(f: TFolder, el: HTMLElement) { el.setText(f.path === "/" ? "/" : f.path); }
	selectSuggestion(f: TFolder) {
		const v = f.path === "/" ? "" : f.path;
		this.input.value = v; this.onPick(v); this.close();
	}
}

export class InkSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: InfinitePaperPlugin) { super(app, plugin); }

	display() {
		const { containerEl: el } = this;
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		el.empty();
		el.addClass("infinite-paper-settings");

		new Setting(el).setName("New files").setHeading();
		new Setting(el)
			.setName("Save new drawings in")
			.setDesc("Also used for drawings converted from tldraw.")
			.addDropdown((d) => d
				.addOption("default-folder", "A fixed folder")
				.addOption("colocate", "Same folder as the current note")
				.addOption("attachments-folder", "Obsidian's attachment folder (Files and links)")
				.setValue(s.destinationMethod)
				.onChange(async (v) => { s.destinationMethod = v as DestinationMethod; await save(); this.display(); }));

		if (s.destinationMethod === "default-folder") {
			new Setting(el)
				.setName("Folder")
				.setDesc("Leave empty for the vault root. Created if it doesn't exist.")
				.addText((t) => {
					t.setPlaceholder("e.g. Notes").setValue(s.defaultFolder)
						.onChange(async (v) => { s.defaultFolder = v.trim(); await save(); });
					new FolderSuggest(this.app, t.inputEl, (v) => { s.defaultFolder = v; void save(); });
				});
		}
		if (s.destinationMethod === "colocate") {
			new Setting(el)
				.setName("Subfolder")
				.setDesc("Optional subfolder inside the current note's folder. With no note open, the vault root is used.")
				.addText((t) => t.setPlaceholder("e.g. ink").setValue(s.colocationSubfolder)
					.onChange(async (v) => { s.colocationSubfolder = v.trim(); await save(); }));
		}

		new Setting(el)
			.setName("File name prefix")
			.addText((t) => t.setValue(s.newFilePrefix).onChange(async (v) => { s.newFilePrefix = v; await save(); }));
		const fmt = new Setting(el)
			.setName("Date format")
			.setDesc(`Moment.js format. Example: ${s.newFilePrefix}${moment().format(s.newFileTimeFormat)}`);
		fmt.addText((t) => t.setValue(s.newFileTimeFormat).onChange(async (v) => {
			s.newFileTimeFormat = v || DEFAULT_SETTINGS.newFileTimeFormat; await save();
			fmt.setDesc(`Moment.js format. Example: ${s.newFilePrefix}${moment().format(s.newFileTimeFormat)}`);
		}));

		new Setting(el).setName("tldraw notes").setHeading();
		new Setting(el)
			.setName("Open tldraw notes in Infinite Paper")
			.setDesc("tldraw notes open here read-only. The first time you write, erase or move ink in one, a new Infinite Paper note is made (named and placed as above) and you keep writing there. The tldraw note itself is never changed, and the banner at the top has \"Open in tldraw\" to use the tldraw plugin instead.")
			.addToggle((t) => t.setValue(s.openTldrawInInk).onChange(async (v) => { s.openTldrawInInk = v; await save(); }));

		new Setting(el).setName("Links").setHeading();
		new Setting(el)
			.setName("Link line")
			.setDesc("How each link is written in the drawing's link list (what backlinks and the graph see). {{link}} becomes [[note]]. Examples: - {{link}}, - [ ] {{link}}, - {{link}} #ref")
			.addText((t) => t.setPlaceholder("- {{link}}").setValue(s.linkLineTemplate).onChange(async (v) => {
				s.linkLineTemplate = v.includes("{{link}}") ? v : "- {{link}}"; await save();
			}));

		new Setting(el).setName("Page lines").setHeading();
		new Setting(el)
			.setName("Page line length")
			.setDesc("Length of the vertical line the toolbar's page-line button adds, in canvas units (at 100% zoom, 1 unit = 1 px).")
			.addText((t) => t.setValue(String(s.pageLineLength)).onChange(async (v) => {
				const n = Number(v);
				if (n > 0) { s.pageLineLength = n; await save(); }
			}));

		new Setting(el).setName("Toolbar").setHeading();
		const custom = !isPreset(s.toolbarPreset);
		new Setting(el)
			.setName("Layout")
			.setDesc(createFragment((f) => {
				for (const p of Object.values(PRESETS)) f.createDiv({ text: `${p.name}: ${p.desc}` });
				f.createDiv({ text: "To make your own, open a drawing and choose More (…) → Edit toolbar: drag buttons where you want them, into the More menu, or out of sight." });
			}))
			.addDropdown((d) => {
				for (const [id, p] of Object.entries(PRESETS)) d.addOption(id, p.name);
				if (custom) d.addOption("custom", "Custom (your own)");
				d.setValue(custom ? "custom" : s.toolbarPreset).onChange(async (v) => {
					if (!isPreset(v)) return;
					applyPreset(s, v);
					await save();
					this.plugin.refreshToolbars();
					this.display();
				});
			});
		new Setting(el)
			.setName("Position")
			.setDesc("The edge of the drawing the tools sit on. On the left, everything is mirrored for left-handed writing. Along the top or bottom, the tools form one row. The actions row and the zoom control move to the corners left free.")
			.addDropdown((d) => d
				.addOption("right", "Right")
				.addOption("left", "Left")
				.addOption("top", "Top")
				.addOption("bottom", "Bottom")
				.setValue(s.toolbarPosition)
				.onChange(async (v) => { s.toolbarPosition = v as ToolbarPosition; await save(); this.plugin.refreshToolbars(); }));

		new Setting(el).setName("Zoom").setHeading();
		new Setting(el)
			.setName("Preferred zoom (%)")
			.setDesc("The ⌂ button in the bottom-left zoom chip jumps to this zoom with one tap.")
			.addText((t) => t.setValue(String(s.preferredZoom)).onChange(async (v) => {
				const n = Number(v);
				if (n >= 5 && n <= 800) { s.preferredZoom = n; await save(); }
			}));

		new Setting(el).setName("Touch").setHeading();
		new Setting(el)
			.setName("Pen mode")
			.setDesc("Once the pen touches the page, one finger stops moving it, so a resting palm can't scroll the page. Pan and zoom with two fingers. Tap \"Pen mode ×\" at the top of the drawing to pan with one finger again, until you next use the pen. Off: one finger pans, but only after it really moves, and not right after the pen lifts.")
			.addToggle((t) => t.setValue(s.penMode).onChange(async (v) => { s.penMode = v; await save(); }));

		new Setting(el).setName("Selection").setHeading();
		new Setting(el)
			.setName("Alignment guides when moving")
			.setDesc("While you drag selected ink, dashed lines run across the page from its edges: horizontal ones when you move it up or down, vertical ones when you move it sideways, to line it up with the rest of your writing.")
			.addToggle((t) => t.setValue(s.moveGuides).onChange(async (v) => { s.moveGuides = v; await save(); }));

		new Setting(el).setName("File size").setHeading();
		new Setting(el)
			.setName("Compact ink")
			.setDesc("Saves each new stroke as the smooth line you see instead of every point the pen reported. Drawings take about 40–60% less space; the ink can differ by up to about 1 px when zoomed in. Strokes already drawn are not changed: use the command \"Compact all ink in this drawing\" for them.")
			.addToggle((t) => t.setValue(s.compactInk).onChange(async (v) => { s.compactInk = v; await save(); }));

		new Setting(el).setName("Advanced").setHeading();
		new Setting(el)
			.setName("Developer mode")
			.setDesc("Shows the smoothness tests and performance overlay in the toolbar's More menu, plus the Dev commands (compare with tldraw, synthetic stroke stress tests). Smoothness switches you change apply only while this is on; turning it off goes back to the defaults the next time Obsidian starts.")
			.addToggle((t) => t.setValue(s.devMode).onChange(async (v) => { s.devMode = v; await save(); }));

		const build = testBuild();
		if (build) {
			const parts = build.parts.map((p) => p.goal + (p.who ? ` (${p.who})` : "")).join(", ");
			new Setting(el)
				.setName(`Test build ${build.n}`)
				.setDesc(`${build.date} · ${parts} · ${build.branch}@${build.commit}${build.dirty ? " + uncommitted changes" : ""}`);
		}
	}
}

function testBuild(): TestBuild | null {
	try { return INFINITE_PAPER_BUILD ? JSON.parse(INFINITE_PAPER_BUILD) as TestBuild : null; } catch { return null; }
}

/** folder (no trailing slash, "" = root) that a new drawing should go in */
export function destinationFolder(app: App, s: InkSettings, activePath?: string): string {
	if (s.destinationMethod === "colocate") {
		const parent = activePath ? activePath.split("/").slice(0, -1).join("/") : "";
		return normalizePath([parent, s.colocationSubfolder].filter(Boolean).join("/")).replace(/^\/$/, "");
	}
	if (s.destinationMethod === "attachments-folder") {
		const cfg = (app.vault.getConfig?.("attachmentFolderPath") as string | undefined) || "/";
		const parent = activePath ? activePath.split("/").slice(0, -1).join("/") : "";
		if (cfg === "/" || cfg === "") return "";
		if (cfg === "./") return parent;
		if (cfg.startsWith("./")) return normalizePath([parent, cfg.slice(2)].filter(Boolean).join("/"));
		return normalizePath(cfg);
	}
	return s.defaultFolder ? normalizePath(s.defaultFolder).replace(/^\/$/, "") : "";
}
