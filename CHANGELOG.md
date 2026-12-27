# Changelog

User-facing changes, newest first. Every change that reaches `main` adds a line under **Unreleased** (what changed and why, in a user's words). The session that publishes a release renames **Unreleased** to the version and uses it as the release notes. Older releases: see [GitHub releases](https://github.com/felipeserrao/infinite-paper/releases).

## Unreleased (next: 1.3.0)

- **Choose your toolbar layout.** Settings → Toolbar → Layout has three ready-made layouts: *Infinite Paper* (as before: few buttons, each holding two tools), *Classic* (one button per tool, as in most drawing apps, with redo next to undo) and *Minimal* (pen, eraser, lasso and undo; the rest in the More menu).
- **Put the toolbar on any edge.** Settings → Toolbar → Position: right (as before), left (everything mirrored, for left-handed writing), top or bottom (the tools form one row). The actions row and the zoom control move to the corners left free.
- **Arrange the buttons yourself.** More (…) → Edit toolbar: drag any button to reorder it, to the actions row, into the More menu, or to "Hidden". Tap a button that holds two tools to split it into separate buttons (or join them back). Drag the round grip on the toolbar towards an edge to move the toolbar there.
- **The pen starts on the fine line.** A new drawing used to start on the medium size (M); it now starts on the fine one (S).

- **Smoother writing by default.** New ink is drawn the way tldraw draws it: an even round-pen line with tldraw's smoothing and curves, updated once per screen refresh, and finished ink is redrawn sharp once the page stops moving. These were options in developer mode; they are now the standard, and the options stay in developer mode only.
- **Removed the L and XL pen sizes from the More menu.** They were two extra-thick pens with unclear names; the toolbar's S / M button covers handwriting. Ink already drawn thick stays as it is.

## 1.2.2 (2026-12-13)

- **A pasted picture no longer grabs the handwriting under it.** A picture pasted or inserted on top of writing came selected together with that writing, so dragging it into place dragged the writing too. Now only the new picture is selected.
- **Pictures and link boxes stay visible while you drag them.** They used to show only a blue outline until you let go.

## 1.2.1 (2026-12-13)

- Fixes for Obsidian's community directory review of 1.2.0: the field you type text into is now styled through CSS (no change in how it looks), and the compression library was updated to a version without a known advisory. Nothing changes in how the plugin works.

## 1.2.0 (2026-12-13)

- **Copy and paste.** Lasso some handwriting, tap **Copy** on the selection bar, and paste it in the same drawing or another one with the new clipboard button next to Undo. With a keyboard: Cmd/Ctrl+C, X, V, plus D to duplicate and A to select everything.
- **Pictures and screenshots.** Paste a picture from the clipboard, drag one in from another app (iPad Split View, Finder, a browser), or use ⋯ → **Insert picture…**. The picture is saved as a file where your vault keeps attachments, and the drawing links to it, so the drawing stays small and renaming the file keeps working. It sits under the ink: write on it, and what you wrote moves with it. Tap it with the lasso to select it; drag its corner to resize. The eraser never removes a picture.
- **Paste text from anywhere.** Text copied in another app becomes typed text on the page (long text is wrapped). A copied `[[note]]` becomes a link box.
- **Long-press menu.** Hold a finger still on the page (or right-click): Cut, Copy for Infinite Paper, Copy for other apps, Duplicate, Delete, Move to / Copy to another drawing, Paste, Insert picture, Insert link, Select all. Pressing on a box, text or picture selects it first, and what you paste or insert lands where you pressed.
- **Copy for other apps.** Puts the selection on the clipboard as a picture (white background), to paste into messages, flashcards or any other app.
- **Duplicate.** A button on the selection bar puts a copy right beside the selection. "Copy…" (to another drawing) is now "Copy to…".
- **Boxes, arrows and lines.** A new shape button draws them. An arrow end dropped on a box or a link box attaches to it and follows it when it moves; drag an arrow's middle to bend it, or switch it to right angles.
- **Typed text.** A text button: tap anywhere to type, or tap a box to type a label inside it. Text and boxes can be linked, moved, resized and recoloured like ink.
- **tldraw import brings shapes too.** Boxes (with their labels), arrows (attached, bent or right-angle), lines and text now come in as shapes instead of being left out.
- **Toolbar folds away.** The top toolbar folds into the edge and shows only the buttons you pin; the tab opens the rest.
- **Fewer accidental zooms from your palm.** Two fingers don't zoom right after the pen lifts, touches near where the pen just lifted are ignored, and a zoom starts only when both fingers move.
- **Select all is visible on a big page.** A very large selection gets a light blue wash, and the selection bar stays on screen when the selection is bigger than the view.
- Drawings that contain shapes, typed text or pictures need this version on every device that opens them: older versions refuse a drawing with shapes rather than show it wrongly, and show a picture as a link box.
- **Thin selections are easy to grab when zoomed out.** A selected line or dot used to be only a pixel or two wide on screen when zoomed out, so the pencil almost always missed it and started a new lasso instead. The selection's outline is now at least 24 px on screen, and you can grab it up to 16 px outside the outline, at any zoom.
- **See what the lasso will pick.** While you draw a lasso or a box, the ink it would select turns blue, and stays blue once selected (as in tldraw). Very large selections (over 4,000 strokes) show only the dashed box, so panning stays smooth.
- **Eraser shows where it is.** A circle at the pen tip shows how far the eraser reaches, with a short grey trail behind it; erased ink fades and disappears when you lift the pen. With a mouse the circle follows the pointer; with a pencil it shows only while the tip touches the screen, not while it hovers.
- **Alignment guides when moving (optional, Settings → Selection).** While you drag a selection, dashed lines run across the page from its edges: horizontal ones when you move it up or down, vertical ones when you move it sideways, to line it up with your other writing. The lines follow the direction you're moving and stay put while you pause to line up. Also a command: "Turn alignment guides when moving on/off".
- **Other styluses.** The eraser end of a pen (Surface Pen, Wacom), or holding its side button (S Pen, Surface), now erases for that stroke and then goes back to the pen.
- **Writing with a finger or a rubber-tip stylus.** These count as a finger, which moves the page. The first time a finger pans on a device where no pen has ever been used, a short hint offers **Let touch draw**. The hand button's choice (touch draws or not) is now remembered on each device instead of resetting every time you open a drawing.
- Repository: the README shows two short demos: writing on a page with 500,000 strokes, and moving, copying and linking handwriting.
- Repository: the README and the plugin's description now explain what it's for: smooth handwriting like tldraw, a whole notebook on one page (tested on iPad with 500,000 strokes), links and moving handwriting between pages, and why a drawing is a regular note.

## 1.1.0 (2026-11-10)

- **Rename a drawing from its title.** Clicking (or tapping) the drawing's name in the header now lets you rename the file, as it does for notes.
- **Menus close when you tap the page.** With a menu open (for example the header's ⋯ menu), a tap or click on the drawing now closes it, instead of the menu staying open until you tap its button again. That tap draws nothing.
- **A resting palm no longer scrolls the page.** One finger now has to really move (about 10 px) before the page pans, and a touch that lands right as the pen lifts (your wrist, between words) is ignored for as long as it stays down.
- **Pen mode (optional, Settings → Touch).** Once the pen touches the page, one finger stops moving it; pan and zoom with two fingers. A **Pen mode ×** chip at the top of the drawing turns it off until you next use the pen (like tldraw's "Exit pen mode").
- **Two-finger scrolling no longer zooms by accident.** A two-finger gesture now first decides whether it's a pan or a zoom (the same rule tldraw uses): moving your fingers together pans with the zoom held still, even if they drift apart a little; spreading or pinching them zooms. A clear pinch during a pan still switches to zooming, without a jump.
- **Make selected ink smaller or bigger.** The selection bar has two new buttons, Make smaller and Make bigger: each tap shrinks or grows the selection a step (0.8× / 1.25×), as if it had been written at another zoom: the pen width scales with it and the top-left corner stays put. Tap again to keep going; each tap is one Undo. On a link box they scale the box and the ink inside it (its corner handle still resizes just the box). There is no corner handle on selected ink, so dragging anywhere in a selection always moves it.
- **Much smaller drawing files.** Strokes are now saved compressed, in blocks of 2,000: about half the size or less (a 167 KB note became 66 KB, a 41.6 MB test notebook 25.9 MB). Nothing about the ink changes: every point is kept exactly. Saving stays quick on big notebooks because only the blocks you changed are compressed again. Older notes still open and switch to the new format the next time they are saved. Notes saved this way need this version or later to open.
- **Compact ink (optional, Settings → File size).** When on, each new stroke is saved as the smooth line you see instead of every point the pen reported: drawings take about 55–60% less space (a 66 KB note became 29 KB; a 500,000-stroke test notebook 25.9 MB → 10.7 MB). The ink stays within about 1 px of what you drew; edges can shift slightly when zoomed in. The command **Compact all ink in this drawing** converts strokes already drawn (Undo brings them back during the session). It's one-way: strokes saved compact stay compact if you turn the setting off; use Obsidian's version history or File recovery to go back.
- **A note that can't be read is never overwritten.** If a drawing fails to load (damaged, or saved by a newer version of the plugin), Infinite Paper shows the error and leaves the file untouched, instead of showing an empty page whose next save would erase it.
- **Unlink a box without losing the ink.** Selecting a link box now shows Open · Change · **Unlink** · Delete. Unlink removes only the box (and its link line in the note's header); the handwriting inside stays selected, so you can link it again, move or copy it. Undo brings the box back. Delete still removes the box and the ink inside it.
- Repository: issue forms, a discussions link and a Feedback section in the README; the release workflow attests build provenance.
