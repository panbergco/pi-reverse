/**
 * pi-reverse — reverse mode for pi: input pinned to the top, turns stacked downward newest first,
 * each Q&A pair still read normally. Named after Warp's reverse mode, which does this for command
 * blocks. Every choice is configurable and flips live; nothing needs a restart.
 *
 * Requires fullscreen TUI mode (`tuiMode: "fullscreen"`). In regular mode pi renders into the
 * terminal's own scrollback, which can only grow at the bottom — no extension can pin a top row.
 */

import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	isViewportTUI,
	ScrollView,
	Spacer,
	type TUI,
	type TuiMouseEvent,
	VStack,
} from "@earendil-works/pi-tui";
import { configFile, DEFAULTS, dockOrder, type ReverseConfig, readConfig, sanitize } from "./config.ts";
import { dividerLabel, ruleTo, windowEdgeLabels } from "./reverse-label.ts";
import { messageText, type QuestionRecord, QuestionTimes } from "./turn-time.ts";
import {
	expandAllTarget,
	groupTurns,
	isQuestion,
	isTurnStart,
	nextTurnOffset,
	opener,
	reverseTurns,
	targetWindow,
	wheelGoesTo,
} from "./turns.ts";

/** pi mounts exactly these regions, in this order (interactive-mode init). */
const REGIONS = ["document", "pending", "status", "widgetsAbove", "editor", "widgetsBelow", "footer"] as const;

/** Container mirroring another container's children, newest turn first. */
class Reversed extends Container {
	private readonly mirrors = new WeakMap<Component, Reversed>();
	/** The chat-log mirror nested inside this one (document level only). */
	inner: Reversed | undefined;
	/** Children before the first question (the startup banner) keep their order. */
	private pivot = 0;

	constructor(
		private readonly source: Container,
		/** Also reverse the last source child (the chat log inside the document). */
		private readonly deep: boolean,
		/** Optional rules, one per turn in newest-first display order. */
		private readonly divider?: (turnsNewestFirst: Component[][]) => Component[],
		/** Optional window around each answer; newest and older turns can differ. */
		private readonly window?: (answer: Component, newest: boolean) => Component,
		/** Optional cap on the question half, so a long paste cannot squeeze its answer out. */
		private readonly questionWindow?: (asked: Component, newest: boolean) => Component,
	) {
		super();
	}

	/** Windows survive re-syncs so their scroll position is not reset on every frame. */
	private readonly windows = new WeakMap<Component, Component>();
	private readonly questions = new WeakMap<Component, Component>();
	/** The newest turn's answer window — keyboard fallback when no Q or A has mouse focus. */
	newestWindow: Windowed | undefined;
	/** The Q or A window last touched by the mouse (hover, wheel, or click). */
	focusedWindow: Windowed | undefined;
	/** Line offset of that window inside the transcript content. */
	newestWindowTop = 0;
	/** Rows on screen, so off-screen turns can be reused instead of re-rendered every frame. */
	visible: (() => { top: number; height: number }) | undefined;
	/** Called when the nested chat mirror is created, so it inherits the viewport range. */
	onInner: ((inner: Reversed) => void) | undefined;
	private readonly cache = new WeakMap<Component, string[]>();
	private cacheWidth = -1;
	private heights: number[] = [];
	private lastChildren: Component[] | undefined;

	/** Rendered height of the newest turn — what "follow the tail" needs to scroll by. */
	newestTurnHeight = 0;
	/** Line offset of the top of every turn, newest first — what turn-to-turn jumping needs. */
	turnOffsets: number[] = [];
	private newestTurnCount = 0;
	private turnStarts = new Set<number>();

	private sync(): void {
		const src = this.source.children;
		// Everything before the first turn opener (question, delivery, or compaction checkpoint) is the
		// startup banner and stays at the far end. A session with none yet is *all* banner: no turns,
		// no rules, no reversal.
		const firstTurn = src.findIndex((child) => isTurnStart(child));
		this.pivot = this.deep ? 0 : firstTurn < 0 ? src.length : firstTurn;
		const body = src.slice(this.pivot).map((child, index, all) => {
			// The chat log is the document's last child: mirror it too, one level down.
			if (!this.deep || index !== all.length - 1 || !(child instanceof Container)) return child;
			let mirror = this.mirrors.get(child);
			if (!mirror) {
				mirror = new Reversed(child, false, this.divider, this.window, this.questionWindow);
				this.mirrors.set(child, mirror);
			}
			this.inner = mirror;
			this.onInner?.(mirror);
			return mirror as Component;
		});
		// The document's own regions have no turns in them, so they simply reverse.
		if (this.deep) {
			this.children = [...body.reverse(), ...src.slice(0, this.pivot)];
			return;
		}
		const stacked = (groupTurns(body) as Component[][]).reverse();
		const children: Component[] = [];
		const starts: number[] = [];
		const dividers = this.divider?.(stacked) ?? [];
		for (const [display, turn] of stacked.entries()) {
			// Every turn gets a seam above it, including the newest one under the prompt.
			if (dividers[display]) children.push(dividers[display]);
			starts.push(children.length);
			const parts = this.windowed(turn, starts.length === 1);
			// Count after windowing: a windowed answer is one child, however many components it holds.
			if (starts.length === 1) {
				this.newestTurnCount = parts.length;
				const last = parts[parts.length - 1];
				this.newestWindow = last instanceof Windowed ? last : undefined;
			}
			for (const child of parts) children.push(child);
		}
		this.turnStarts = new Set(starts);
		this.children = [...children, ...src.slice(0, this.pivot)];
	}

	/** The question gets its own window too, so a long one cannot squeeze its answer to nothing. */
	private windowed(turn: Component[], newest: boolean): Component[] {
		if (!this.window) return turn;
		// A turn opened by a delivery divides the same way: what arrived, then what was said back.
		const first = opener(turn);
		const split = first === undefined ? 0 : turn.indexOf(first) + 1;
		if (split <= 0 || split >= turn.length) return turn;
		const key = turn[split];
		let box = this.windows.get(key);
		if (!box) {
			const answer = new Container();
			answer.children = turn.slice(split);
			box = this.window(answer, newest);
			this.windows.set(key, box);
		} else if (box instanceof Windowed) {
			box.setAnswer(turn.slice(split));
		}
		return [...this.asked(turn.slice(0, split), newest), box];
	}

	/** The question half of the pair, capped when a factory is given and left whole when it is not. */
	private asked(head: Component[], newest: boolean): Component[] {
		if (!this.questionWindow || head.length === 0) return head;
		const key = head[0];
		let box = this.questions.get(key);
		if (!box) {
			const asked = new Container();
			asked.children = head;
			box = this.questionWindow(asked, newest);
			this.questions.set(key, box);
		} else if (box instanceof Windowed) {
			box.setAnswer(head);
		}
		return [box];
	}

	override render(width: number): string[] {
		this.sync();
		if (width !== this.cacheWidth) {
			this.cacheWidth = width;
			this.dropCache();
		}
		// A long transcript is thousands of lines; rendering all of it per frame is what made
		// scrolling crawl. Anything comfortably off screen keeps the lines it produced last time,
		// and is rendered again the moment it comes near the viewport, so nothing stale is shown.
		const view = this.visible?.();
		const margin = view ? view.height : 0;
		const lines: string[] = [];
		const offsets: number[] = [];
		const heights: number[] = [];
		let newest = 0;
		let turnTop = 0;
		for (let i = 0; i < this.children.length; i++) {
			if (this.turnStarts.has(i)) {
				offsets.push(lines.length);
				turnTop = lines.length;
			}
			const child = this.children[i];
			// +2 covers the window's own "N lines above/below" markers.
			if (child instanceof Windowed) {
				child.setReserve(lines.length - turnTop + 2);
				if (child === this.newestWindow) this.newestWindowTop = lines.length;
			}
			// A nested mirror and a window that has just moved must always render themselves.
			const live = child instanceof Reversed || (child instanceof Windowed && child.dirty);
			const cached = live ? undefined : this.cache.get(child);
			const offScreen =
				view !== undefined &&
				cached !== undefined &&
				i >= this.newestTurnCount &&
				(lines.length + cached.length < view.top - margin || lines.length > view.top + view.height + margin);
			const childLines = offScreen ? (cached as string[]) : child.render(width);
			if (!offScreen) this.cache.set(child, childLines);
			if (i < this.newestTurnCount) newest += childLines.length;
			heights.push(childLines.length);
			for (const line of childLines) lines.push(line);
		}
		this.newestTurnHeight = newest;
		this.turnOffsets = offsets;
		this.heights = heights;
		this.lastChildren = this.children;
		return lines;
	}

	/** The Q or A window targeted by keyboard actions: mouse-focused if mounted, else newest answer. */
	activeWindow(): Windowed | undefined {
		const windows = this.children.filter((child): child is Windowed => child instanceof Windowed);
		return targetWindow(this.focusedWindow, windows, this.newestWindow);
	}

	/** Expand every folded Q & A window, or collapse them all back when all are already expanded. */
	toggleAllExpanded(): boolean | undefined {
		const windows = this.children.filter((child): child is Windowed => child instanceof Windowed);
		const next = expandAllTarget(windows);
		if (next === undefined) return undefined;
		for (const box of windows) {
			if (box.isClipped || box.isExpanded) box.setExpanded(next);
		}
		return next;
	}

	override handleMouse(event: TuiMouseEvent) {
		// Container.handleMouse re-renders every child to find the target; use the layout from the
		// last render instead, which is the difference between a smooth wheel and a stuttering one.
		if (this.heights.length !== this.children.length) return super.handleMouse(event);
		let top = 0;
		for (let i = 0; i < this.children.length; i++) {
			const height = this.heights[i];
			if (event.y >= top && event.y < top + height) {
				const child = this.children[i];
				if (child instanceof Windowed) this.focusedWindow = child;
				return child.handleMouse?.({ ...event, y: event.y - top, height });
			}
			top += height;
		}
		return undefined;
	}

	private dropCache(): void {
		for (const child of this.children) this.cache.delete(child);
	}

	override invalidate(): void {
		this.sync();
		// Keep off-screen rows cached. Anything visible is rendered fresh, and a row is refreshed
		// before it enters the viewport; clearing all 1,000+ rows here made the spinner wait seconds.
		super.invalidate();
	}
}

/**
 * The prompt scrolls itself under the wheel, and never lets go of it.
 *
 * pi's editor answers `undefined` for a wheel event, so the transcript — registered as the primary
 * scroll view — caught every turn of the wheel made over the prompt, and the history under the
 * pointer slid away while the pointer sat still. The prompt is not the transcript, and a dock is
 * not a scroll surface.
 *
 * The editor already clips a long prompt to about a third of the screen and follows the cursor, so
 * the cursor IS its scroll position: `render()` drags the offset back to the cursor line on every
 * frame, and an offset set from outside would be undone before it was seen. Moving the cursor by
 * whole lines — through the editor's own key handling, never its internals — scrolls it in the one
 * way that survives the next frame.
 *
 * It stops at the first and last line instead of passing the rest of the gesture on, and it never
 * steps off the first line: up-arrow there is how pi recalls earlier prompts, and a wheel must not
 * start rewriting what somebody has typed.
 */
interface EditorLike {
	handleMouse?: (e: TuiMouseEvent) => unknown;
	getCursor?: () => { line: number };
	getLines?: () => string[];
	handleInput?: (data: string) => void;
	/** Lines the editor actually drew last frame. Fewer than it holds means it is clipped. */
	renderedVisibleLineCount?: number;
}

class PromptWheel implements Component {
	constructor(private readonly editor: Component) {}

	render(width: number): string[] {
		return this.editor.render(width);
	}

	invalidate(): void {
		(this.editor as { invalidate?: () => void }).invalidate?.();
	}

	/** The region is a container; the editor itself sits somewhere inside it. */
	private static find(node: unknown): EditorLike | undefined {
		const candidate = node as EditorLike & { children?: unknown[] };
		if (typeof candidate?.getCursor === "function" && typeof candidate?.handleInput === "function") return candidate;
		for (const child of candidate?.children ?? []) {
			const found = PromptWheel.find(child);
			if (found) return found;
		}
		return undefined;
	}

	handleMouse(event: TuiMouseEvent) {
		const editor = PromptWheel.find(this.editor) ?? ({} as EditorLike);
		if (event.type !== "wheel") return (this.editor as { handleMouse?: Function }).handleMouse?.(event) as never;
		const delta = event.wheelDelta ?? 0;
		const cursor = editor.getCursor?.();
		const lines = editor.getLines?.() ?? [];
		// The wheel owns the prompt whether or not there is anywhere to go: at either end it stops
		// there, and the transcript behind it stays where the reader left it.
		//
		// NOTHING IS SYNTHESISED UNLESS THE PROMPT IS ACTUALLY CLIPPED. Moving the cursor is how a
		// clipped prompt scrolls, but a cursor key is also how pi recalls an earlier prompt, and a
		// wheel that can reach that path can replace a draft the operator never touched — reported
		// live, on a prompt that was empty. A prompt showing everything it holds has nothing to
		// scroll, so there is no reason to send it anything, and now no way to.
		const visible = editor.renderedVisibleLineCount ?? 0;
		const clipped = visible > 0 && lines.length > visible;
		if (!delta || !clipped || cursor === undefined) return { handled: true };
		const up = delta < 0;
		const room = up ? cursor.line : lines.length - 1 - cursor.line;
		for (let i = 0; i < Math.min(Math.abs(delta), room); i++) {
			editor.handleInput?.(up ? "\x1b[A" : "\x1b[B");
		}
		return { handled: true };
	}
}
/** Gives a region fixed breathing room on both sides — and zero height when it is empty. */
class Padded implements Component {
	private lead = 0;

	constructor(
		private readonly inner: Component,
		private readonly pad: number,
	) {}

	render(width: number): string[] {
		this.dirty = false;
		const lines = this.inner.render(width);
		let start = 0;
		let end = lines.length;
		while (start < end && lines[start].trim() === "") start++;
		while (end > start && lines[end - 1].trim() === "") end--;
		this.lead = start;
		if (start === end) return [];
		// Normalise: strip whatever padding the component brought, add exactly `pad` each side.
		const blanks = Array.from({ length: this.pad }, () => "");
		return [...blanks, ...lines.slice(start, end), ...blanks];
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.y < this.pad || event.y >= event.height - this.pad) return undefined;
		const offset = this.pad - this.lead;
		return this.inner.handleMouse?.({ ...event, y: event.y - offset, height: event.height - 2 * this.pad + this.lead });
	}
}

const IMAGE_PREFIXES = ["\x1b_G", "\x1b]1337;File="];

/**
 * Caps an answer at one screenful, anchored at its END so the conclusion sits next to the question.
 * The hidden part is still reachable: the wheel scrolls inside the window.
 */
class Windowed implements Component {
	/** Absolute first visible line once the reader has scrolled; undefined means follow the end. */
	private anchor: number | undefined;
	private start = 0;
	private lead = 0;
	private clipped = false;
	private height = 0;
	/** Furthest the window can start; reaching it means "at the end", where following resumes. */
	private maxStart = 0;

	/** Lines this turn already spends above the window (question, markers, rules). */
	private reserve = 4;

	constructor(
		private readonly inner: Container,
		/** A question is read from its FIRST line; an answer from its last. */
		private readonly fromTop: boolean,
		/** Which half of the pane owns the wheel for this window. */
		private readonly zone: () => "left" | "right" | "full" | "off",
		/** Whether the far end of this window passes the wheel on to the transcript. */
		private readonly chain: () => boolean,
		/** Final window height; receives what this turn already spends above the window. */
		private readonly maxLines: (reserve: number) => number,
		private readonly style: (text: string) => string,
	) {}

	/** The mirror measures what sits above this window in the same turn, so the end stays on screen. */
	setReserve(lines: number): void {
		const next = Math.max(2, lines);
		if (next !== this.reserve) this.dirty = true;
		this.reserve = next;
	}

	/** Keep the same window (and its scroll position) as the turn grows. */
	setAnswer(children: Component[]): void {
		if (children.length !== this.inner.children.length) this.dirty = true;
		this.inner.children = children;
	}

	/** Set while this window's own state changed, so the mirror re-renders it even if off screen. */
	dirty = true;


	/** Move the window by whole lines; returns false at either end so the transcript can take over. */
	scrollByLines(delta: number): boolean {
		if (!this.clipped || delta === 0) return false;
		const current = this.anchor ?? (this.fromTop ? 0 : this.maxStart);
		const next = Math.min(this.maxStart, Math.max(0, current + delta));
		if (next === current) return false;
		// "Unanchored" means the window's resting end: the top for a question, the tail for an answer.
		this.anchor = this.fromTop ? (next <= 0 ? undefined : next) : next >= this.maxStart ? undefined : next;
		this.dirty = true;
		return true;
	}

	private wheelHint(): string {
		const zone = this.zone();
		if (zone === "off") return "alt+, / alt+.";
		if (zone === "full") return "wheel or alt+, / alt+.";
		return `wheel on the ${zone} half`;
	}

	private ownsWheel(x: number, width: number): boolean {
		const zone = this.zone();
		if (zone === "off") return false;
		if (zone === "full") return true;
		const middle = Math.floor(width / 2);
		return zone === "left" ? x < middle : x >= middle;
	}

	/** Height of the rendered window, markers included — needed to know what the pointer is over. */
	get windowHeight(): number {
		return this.height;
	}

	get isClipped(): boolean {
		return this.clipped;
	}

	get isExpanded(): boolean {
		return this.expanded;
	}

	/** Set expanded state, marking dirty only when it actually changes. */
	setExpanded(value: boolean): boolean {
		if (this.expanded !== value) {
			this.expanded = value;
			this.dirty = true;
		}
		return this.expanded;
	}

	/** Show this Q or A half at full height, or put its window back. */
	toggleExpanded(): boolean {
		return this.setExpanded(!this.expanded);
	}

	private expanded = false;

	render(width: number): string[] {
		this.dirty = false;
		const lines = this.inner.render(width);
		const max = Math.max(5, this.maxLines(this.reserve));
		// Hiding one or two lines costs a marker row to say so, which is the whole saving. Leave a
		// question that barely overruns alone rather than clipping it to no purpose.
		const slack = this.fromTop ? 2 : 0;
		// Images are drawn with escape sequences spanning rows; slicing them corrupts the screen.
		if (
			this.expanded ||
			lines.length <= max + slack ||
			lines.some((line) => IMAGE_PREFIXES.some((p) => line.includes(p)))
		) {
			this.start = 0;
			this.lead = 0;
			this.clipped = false;
			// The boundary is drawn whether or not anything is folded: it is what divides the pair.
			// It carries a blank line on each side, because a rule pressed against the text above and
			// the marker below reads as one more crowded row instead of as a division.
			const out = this.fromTop ? [...lines, "", this.style(ruleTo("RULE", width)), ""] : lines;
			this.height = out.length;
			return out;
		}
		this.clipped = true;
		const maxStart = lines.length - max;
		this.maxStart = maxStart;
		// Following the end unless the reader scrolled: then their line stays put while text arrives.
		// A question instead rests at its first line, which is where reading it starts.
		const start =
			this.anchor === undefined ? (this.fromTop ? 0 : maxStart) : Math.min(this.anchor, maxStart);
		this.start = start;
		const hiddenBelow = lines.length - start - max;
		const [above, belowLabel] = windowEdgeLabels(start, hiddenBelow, this.wheelHint(), this.fromTop);
		const below = this.fromTop ? ruleTo(belowLabel, width) : belowLabel;
		// Both rows stay present at every inner-scroll position. Before this, entering the middle added
		// a second marker row and pushed the next Q&A pair down one line; reaching an edge removed it.
		const head = above ? this.style(above) : "";
		const foot = below ? this.style(below) : "";
		this.lead = 1;
		// The question's boundary gets air on both sides; an answer's marker sits where it always did.
		const tail = this.fromTop ? ["", foot, ""] : [foot];
		const out = [head, ...lines.slice(start, start + max), ...tail];
		this.height = out.length;
		return out;
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	handleMouse(event: TuiMouseEvent) {
		// Wheel up (negative delta) walks back into the hidden part; wheel down returns to the end.
		// The wheel belongs to this window in its half of the pane. Reaching the end stops there:
		// the transcript does not take over mid-gesture unless chaining is switched on.
		if (event.type === "wheel") {
			if (!event.wheelDelta || !this.ownsWheel(event.x, event.width)) return undefined;
			// The end of an answer is the end: the transcript is not dragged along behind it. A
			// question hands the wheel back instead, and the other half of the pane always moves the
			// transcript, so a window that will not move is never the only thing under the pointer.
			return wheelGoesTo(this.scrollByLines(event.wheelDelta), this.clipped, this.chain()) === "window"
				? { handled: true }
				: undefined;
		}
		return this.inner.handleMouse?.({ ...event, y: event.y - this.lead + this.start });
	}
}

/**
 * The rule between turns, labelled with when the question below it was asked. A seam that carries a
 * time cannot be mistaken for a border inside an answer, which is the whole point of labelling it.
 */
class Divider implements Component {
	constructor(
		private readonly rule: (text: string) => string,
		private readonly label: (text: string) => string,
		private readonly text: string,
		private readonly heavy: boolean,
	) {}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const dash = this.heavy ? "━" : "─";
		const caption = ` ${this.text} `;
		if (caption.length + 8 > w) return ["", this.rule(dash.repeat(w)), ""];
		const left = 3;
		const right = Math.max(1, w - left - caption.length);
		return ["", `${this.rule(dash.repeat(left))}${this.label(caption)}${this.rule(dash.repeat(right))}`, ""];
	}

	invalidate(): void {}
}

/** The question of the turn being answered, kept on screen while its answer scrolls underneath. */
class StickyQuestion implements Component {
	text = "";
	visible = false;
	constructor(private readonly style: (text: string) => string) {}
	render(width: number): string[] {
		if (!this.visible || this.text === "") return [];
		const label = ` ▲ ${this.text.replace(/\s+/g, " ").trim()}`;
		return [this.style(label.length > width ? `${label.slice(0, Math.max(1, width - 1))}…` : label)];
	}
	invalidate(): void {}
}

/** What "follow the tail" needs: the scroll view and the mirror that knows the newest turn's height. */
interface TailTracker {
	transcript: ScrollView;
	mirror: Reversed;
	margin: number;
	/** Chase the streaming text (top-docked newest-first only; elsewhere the scroll view follows the end). */
	chase: boolean;
	/** Scroll position this extension set last, to tell our own scrolling from the reader's. */
	owned?: number;
	/** True while the reader has scrolled away from the tail. */
	released?: boolean;
	sticky?: StickyQuestion;
}

let tail: TailTracker | undefined;

/** Move between turns, or to the end of the answer being written. */
export function jump(where: "tail" | "question" | "next" | "prev"): boolean {
	if (!tail) return false;
	const mirror = tail.mirror.inner;
	if (where === "tail") {
		followTail();
		return true;
	}
	const to =
		where === "question"
			? 0
			: nextTurnOffset(mirror?.turnOffsets ?? [], tail.transcript.scrollTop, where === "next" ? 1 : -1);
	if (to === undefined) return false;
	tail.transcript.scrollTo(to);
	if (tail.sticky) tail.sticky.visible = false;
	return true;
}

/**
 * Follow the end of a streaming answer — but only while the reader is still there. Scrolling away
 * hands control back (native chat behaviour); returning to the end resumes following, as does the
 * next question.
 */
function followTail(): void {
	if (!tail?.chase) return;
	const height = tail.mirror.inner?.newestTurnHeight ?? 0;
	const target = Math.max(0, height - tail.transcript.viewportHeight + tail.margin);
	const at = tail.transcript.scrollTop;
	// Any position we did not put them in is the reader's own: stop following, in either direction.
	if (tail.owned !== undefined && Math.abs(at - tail.owned) >= 1) tail.released = true;
	// Coming back to where the stream is lands them at the live edge again, like every chat does.
	if (tail.released && Math.abs(at - target) <= 1) tail.released = false;
	if (tail.released) {
		tail.owned = at;
		return;
	}
	if (Math.abs(at - target) >= 1) tail.transcript.scrollTo(target);
	tail.owned = tail.transcript.scrollTop;
	// Once the question itself has scrolled out of the viewport, show it as a pinned line instead.
	if (tail.sticky) tail.sticky.visible = target > 0;
}


/** A new question starts a new turn: follow it again. */
function resumeFollowing(): void {
	if (!tail) return;
	tail.released = false;
	tail.owned = undefined;
}

function applyLayout(
	tui: TUI,
	config: ReverseConfig,
	dim: (text: string) => string,
	bright: (text: string) => string,
	white: (text: string) => string,
	sticky: StickyQuestion,
	questions: () => QuestionTimes,
): string | undefined {
	if (tui.mode !== "fullscreen") return "pi-reverse needs fullscreen mode — set tuiMode: fullscreen";
	if (!isViewportTUI(tui)) return "pi-reverse: this pi build has no layout root";
	if (tui.children.length !== REGIONS.length) {
		return `pi-reverse: unexpected layout (${tui.children.length} regions, expected ${REGIONS.length})`;
	}
	const region: Record<string, Component> = {};
	REGIONS.forEach((name, index) => {
		region[name] = tui.children[index];
	});
	const document = region.document;
	if (!(document instanceof Container)) return "pi-reverse: transcript container not found";

	const newestFirst = config.order === "newest-first";
	const divider =
		config.turnDivider === "on"
			? (turns: Component[][]) => {
					const texts = turns.map((turn) => {
						const question = turn.find(isQuestion) as (Component & { text?: unknown }) | undefined;
						return typeof question?.text === "string" ? question.text : "";
					});
					const matched = config.dividerTime === "on" ? questions().match(texts) : [];
					return turns.map((turn, index) => {
						const found = matched[index];
						// A turn opened by a delivery carries its own arrival time; it is nobody's question.
						const arrived = config.dividerTime !== "on" || turn.some(isQuestion)
							? undefined
							: (opener(turn) as { message?: { timestamp?: unknown } } | undefined)?.message?.timestamp;
						// An unmatched newest question is the one just submitted and not persisted yet.
						const stamp = found?.at ?? (typeof arrived === "number" ? arrived : index === 0 ? Date.now() : undefined);
						return new Divider(
							config.dividerStyle === "heavy" ? bright : dim,
							white,
							dividerLabel(stamp, found?.previous, Date.now()),
							config.dividerStyle === "heavy",
						);
					});
				}
			: undefined;
	// Measured live from the terminal, not the scroll view: a split pane resizes without the scroll
	// view being laid out again, and a stale viewport would freeze every answer window at the old size.
	let view: ScrollView | undefined;
	const dockRows = 8;
	const screenful = () => Math.max(4, tui.terminal.rows - dockRows);
	// The newest pair gets room to be read; older pairs shrink to a preview so one pair is easy to
	// focus on and the rest stay scannable.
	// How much of the pane one whole pair may take, before it is divided between question and answer.
	const pairBudget = (newest: boolean): number => {
		const setting = newest || config.olderLines === "same" ? config.answerLines : config.olderLines;
		if (typeof setting === "number") return setting;
		if (setting === "screen") return screenful();
		// A share of the viewport, so the next pair stays in sight below the one being read.
		return Math.round((screenful() * Number.parseInt(setting, 10)) / 100);
	};
	const height = (newest: boolean): ((reserve: number) => number) => (reserve) => pairBudget(newest) - reserve;
	// The question's ceiling is a share of the PAIR, not of the screen: whatever it does not use goes
	// to the answer, and whatever it would have overrun is what used to squeeze the answer to nothing.
	const askedHeight = (newest: boolean): ((reserve: number) => number) => {
		const setting = config.questionLines;
		if (setting === "full") return () => Number.MAX_SAFE_INTEGER;
		if (typeof setting === "number") return () => setting;
		const percent = Number.parseInt(setting, 10) / 100;
		return (reserve) => Math.round(pairBudget(newest) * percent) - reserve;
	};
	const boxed =
		(measure: (newest: boolean) => (reserve: number) => number, fromTop: boolean) =>
		(content: Component, newest: boolean) =>
			new Windowed(
				content as Container,
				fromTop,
				() => config.wheelZone,
				// BOTH HALVES OF A PAIR OBEY THE SAME RULE. A question that handed the wheel back while
				// the answer beside it stopped dead read as the question leaking: one end of the pair
				// held the gesture and the other did not. `wheel-chain` decides for both, and the
				// transcript is reached from the other half of the pane.
				() => config.wheelChain === "on",
				measure(newest),
				dim,
			);
	const window = config.answerWindow === "screen" ? boxed(height, false) : undefined;
	const asked =
		config.answerWindow === "screen" && config.questionLines !== "full" ? boxed(askedHeight, true) : undefined;
	const mirror = newestFirst ? new Reversed(document, true, divider, window, asked) : undefined;
	const transcript = new ScrollView(mirror ?? document, {
		follow: newestFirst && config.dock === "top" ? "none" : "end",
		primary: true,
		overscroll: "chain",
	});
	view = transcript;
	if (mirror) {
		const range = () => ({ top: transcript.scrollTop, height: transcript.viewportHeight });
		mirror.visible = range;
		mirror.onInner = (inner) => {
			inner.visible = range;
		};
	}
	// Only the top-docked, newest-first layout needs it: otherwise the scroll view follows the end itself.
	sticky.visible = false;
	tail = mirror
		? {
				transcript,
				mirror,
				margin: config.tailMargin,
				chase: config.followTail === "on" && config.dock === "top",
				...(config.stickyQuestion === "on" ? { sticky } : {}),
			}
		: undefined;

	const slot = (name: string) => {
		if (name === "pad") return { component: new Spacer(config.padOuter), shrink: 0 as const, minSize: config.padOuter };
		if (name === "sticky") return { component: sticky, shrink: 0 as const, minSize: 0 };
		if (name === "pending" || name === "status") {
			return { component: new Padded(region[name], config.padTransient), shrink: 1 as const, minSize: 0 };
		}
		if (name === "editor") return { component: new PromptWheel(region.editor as never), shrink: 1 as const, minSize: 3 };
		if (name === "footer") return { component: region.footer, shrink: 1 as const, minSize: 1 };
		return { component: region[name], shrink: 1 as const, minSize: 0 };
	};

	const dock = new VStack(dockOrder(config).map(slot));
	const transcriptSlot = { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 } as const;
	const dockSlot = { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 } as const;
	tui.setLayoutRoot(new VStack(config.dock === "top" ? [dockSlot, transcriptSlot] : [transcriptSlot, dockSlot]));
	tui.requestRender(true);
	return undefined;
}

const USAGE = [
	"/reverse                       show current settings",
	"/reverse next | prev           jump to the top of the next / previous Q&A pair  (alt+j / alt+k)",
	"/reverse tail                  jump to the end of the answer being written      (alt+l)",
	"/reverse question              jump back to the newest question",
	"/reverse flip                  swap dock between top and bottom",
	"/reverse dock top|bottom",
	"/reverse order newest-first|oldest-first",
	"/reverse status-bar above-prompt|below-prompt",
	"/reverse spinner below-prompt|above-prompt",
	"/reverse sticky-question on|off  keep the question on screen while its answer scrolls",
	"/reverse turn-divider on|off     rule between Q&A pairs",
	"/reverse divider-time on|off     stamp that rule with when the question was asked",
	"/reverse divider-style line|heavy  weight of that rule",
	"/reverse window                  toggle one-screen answer windows            (alt+w)",
	"/reverse expand                  expand / collapse focused Q or A            (alt+e)",
	"/reverse expand-all              expand / collapse all Q & A windows         (alt+a)",
	"                                 alt+, / alt+. scroll inside the focused Q or A",
	"/reverse answer-window screen|off",
	"/reverse answer-lines 70%|screen|3..200   height of the newest answer",
	"/reverse older-lines same|3..200      height of answers in older pairs",
	"/reverse wheel-zone left|right|full|off  which half of the pane scrolls inside an answer",
	"/reverse wheel-chain on|off           pass the wheel to the transcript at an answer's end",
	"/reverse follow-tail on|off      keep a streaming answer's last line in view",
	"/reverse tail-margin 0..5        slack kept below that line",
	"/reverse pad-outer 0..5          blank lines at the screen edge",
	"/reverse pad-transient 0..5      blank lines around the working spinner",
	"/reverse reset                   back to defaults",
].join("\n");

const KEYS: Record<string, keyof ReverseConfig> = {
	dock: "dock",
	order: "order",
	"status-bar": "statusBar",
	statusbar: "statusBar",
	spinner: "spinner",
	"sticky-question": "stickyQuestion",
	"turn-divider": "turnDivider",
	"divider-time": "dividerTime",
	"divider-style": "dividerStyle",
	"answer-window": "answerWindow",
	"answer-lines": "answerLines",
	"older-lines": "olderLines",
	"wheel-zone": "wheelZone",
	"wheel-chain": "wheelChain",
	"pad-outer": "padOuter",
	"pad-transient": "padTransient",
	"follow-tail": "followTail",
	"tail-margin": "tailMargin",
};

const JUMPS: Record<string, "tail" | "question" | "next" | "prev"> = {
	next: "next",
	prev: "prev",
	previous: "prev",
	tail: "tail",
	end: "tail",
	question: "question",
};

export default function (pi: ExtensionAPI) {
	let config = readConfig();
	let live: TUI | undefined;
	let applyPending = true;
	let dim: (text: string) => string = (text) => text;
	let bright: (text: string) => string = (text) => text;
	const white = (text: string) => `\x1b[0m\x1b[1m${text}\x1b[22m`;
	// Every question with its own identity and time, oldest first. A compacted transcript is only a
	// suffix of this list, so divider lookup matches the text rather than indexing by screen position.
	const times = new QuestionTimes();
	const questionTimes = () => times;
	const readTimes = (ctx: { sessionManager?: { getBranch?: () => unknown[] } }): void => {
		try {
			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			const records = branch.flatMap((entry) => {
				const e = entry as { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
				if (e.type !== "message" || e.message?.role !== "user") return [];
				const at = Date.parse(e.timestamp ?? "");
				const text = messageText(e.message.content);
				return Number.isFinite(at) && text ? [{ text, at }] : [];
			}) as QuestionRecord[];
			times.sync(records);
		} catch {
			/* a history that cannot be read leaves the index as it stands */
		}
	};
	const sticky = new StickyQuestion((text) => dim(text));


	const register = (ctx: { ui: { setWidget: Function; notify: Function } }): void => {
		// A widget factory is the only place an extension is handed the live TUI (and the theme).
		ctx.ui.setWidget("pi-reverse", (tui: TUI, theme: { fg(color: string, text: string): string }) => {
			live = tui;
			dim = (text) => theme.fg("dim", text);
			bright = (text) => theme.fg("accent", text);
			if (applyPending) {
				applyPending = false;
				// Defer: we are inside a render pass.
				setTimeout(() => {
					const problem = applyLayout(tui, config, dim, bright, white, sticky, questionTimes);
					if (problem) ctx.ui.notify(problem, "warning");
				}, 0);
			}
			return { invalidate() {}, render: () => [] };
		});
	};

	pi.on("session_start", async (_event, ctx) => {
		readTimes(ctx as never);
		if (ctx.mode === "tui") register(ctx as never);
	});
	// The session records the question before the turn starts, so read it then: waiting for the turn
	// to end would label the newest seam "time unknown" for as long as the answer takes.
	pi.on("turn_start", async (_event, ctx) => readTimes(ctx as never));
	pi.on("message_start", async (_event, ctx) => readTimes(ctx as never));
	pi.on("turn_end", async (_event, ctx) => readTimes(ctx as never));

	pi.on("input", async (event) => {
		sticky.text = String((event as { text?: string }).text ?? "");
		sticky.visible = false;
		resumeFollowing();
	});

	// Scroll after the frame that contains the new text, so the measured height is current.
	const chase = (): void => {
		if (tail?.chase) setTimeout(followTail, 0);
	};
	pi.on("message_update", async () => chase());
	pi.on("message_end", async () => chase());
	pi.on("tool_execution_update", async () => chase());
	pi.on("tool_execution_end", async () => chase());

	const move = (where: "tail" | "question" | "next" | "prev"): void => {
		if (jump(where)) live?.requestRender();
	};
	pi.registerShortcut("alt+j", { description: "pi-reverse: next Q&A pair", handler: () => move("next") });
	pi.registerShortcut("alt+k", { description: "pi-reverse: previous Q&A pair", handler: () => move("prev") });
	pi.registerShortcut("alt+l", { description: "pi-reverse: end of the current answer", handler: () => move("tail") });
	const scrollAnswer = (lines: number): void => {
		const box = tail?.mirror.inner?.activeWindow();
		if (box?.scrollByLines(lines)) live?.requestRender();
	};
	pi.registerShortcut("alt+,", { description: "pi-reverse: scroll up inside the focused Q or A", handler: () => scrollAnswer(-5) });
	pi.registerShortcut("alt+.", {
		description: "pi-reverse: scroll down inside the focused Q or A",
		handler: () => scrollAnswer(5),
	});
	const toggleFocused = (): boolean => {
		const box = tail?.mirror.inner?.activeWindow();
		if (!box || (!box.isClipped && !box.isExpanded)) return false;
		box.toggleExpanded();
		live?.requestRender();
		return true;
	};
	const toggleAll = (): boolean | undefined => {
		const next = tail?.mirror.inner?.toggleAllExpanded();
		if (next === undefined) return undefined;
		live?.requestRender();
		return next;
	};
	pi.registerShortcut("alt+e", {
		description: "pi-reverse: expand / collapse the focused Q or A",
		handler: () => {
			toggleFocused();
		},
	});
	pi.registerShortcut("alt+a", {
		description: "pi-reverse: expand / collapse all Q & A windows",
		handler: () => {
			toggleAll();
		},
	});
	pi.registerShortcut("alt+w", {
		description: "pi-reverse: toggle one-screen answer windows",
		handler: (ctx) => toggleWindow(ctx as never),
	});

	// Flip answer windowing without touching anything else, and keep the choice.
	const toggleWindow = (ctx: { ui: { notify: Function } }): void => {
		config = { ...config, answerWindow: config.answerWindow === "screen" ? "off" : "screen" };
		save(ctx);
		if (live) {
			const problem = applyLayout(live, config, dim, bright, white, sticky, questionTimes);
			ctx.ui.notify(problem ?? `pi-reverse: answer window ${config.answerWindow}`, problem ? "warning" : "info");
		}
	};

	const save = (ctx: { ui: { notify: Function } }): void => {
		try {
			writeFileSync(configFile(), `${JSON.stringify(config, null, 2)}\n`);
		} catch (error) {
			ctx.ui.notify(`pi-reverse: settings not saved (${(error as Error).message})`, "warning");
		}
	};

	pi.registerCommand("reverse", {
		description: "Reverse mode: prompt on top, newest Q&A pair first, jumping between pairs",
		handler: async (args, ctx) => {
			const [rawKey, rawValue] = String(args ?? "").trim().split(/\s+/);
			const describe = () =>
				`pi-reverse: dock ${config.dock} · order ${config.order} · status-bar ${config.statusBar} · spinner ${config.spinner} · sticky-question ${config.stickyQuestion} · turn-divider ${config.turnDivider} · divider-time ${config.dividerTime} · follow-tail ${config.followTail} · tail-margin ${config.tailMargin} · pad-outer ${config.padOuter} · pad-transient ${config.padTransient} · answer-window ${config.answerWindow} · answer-lines ${config.answerLines} · older-lines ${config.olderLines} · wheel-zone ${config.wheelZone} · wheel-chain ${config.wheelChain}`;

			if (!rawKey) {
				ctx.ui.notify(`${describe()}\n\n${USAGE}`, "info");
				return;
			}
			const where = JUMPS[rawKey.toLowerCase()];
			if (where) {
				if (!jump(where)) ctx.ui.notify("pi-reverse: nothing to jump to", "warning");
				else live?.requestRender();
				return;
			}
			if (rawKey === "expand") {
				if (!toggleFocused()) ctx.ui.notify("pi-reverse: nothing to expand", "warning");
				return;
			}
			if (rawKey === "expand-all") {
				if (toggleAll() === undefined) ctx.ui.notify("pi-reverse: nothing to expand", "warning");
				return;
			}
			if (rawKey === "window") {
				toggleWindow(ctx as never);
				return;
			}
			if (rawKey === "reset") config = { ...DEFAULTS };
			else if (rawKey === "flip") config = { ...config, dock: config.dock === "top" ? "bottom" : "top" };
			else {
				const key = KEYS[rawKey.toLowerCase()];
				if (!key) {
					ctx.ui.notify(`pi-reverse: unknown option "${rawKey}"\n\n${USAGE}`, "warning");
					return;
				}
				const numeric = key === "padOuter" || key === "padTransient" || key === "tailMargin";
				const counted = (key === "answerLines" || key === "olderLines") && /^\d+$/.test(rawValue ?? "");
				const value = numeric || counted ? Number(rawValue) : rawValue;
				const next = sanitize({ ...config, [key]: value });
				if (next[key] !== value) {
					ctx.ui.notify(`pi-reverse: invalid value "${rawValue}" for ${rawKey}\n\n${USAGE}`, "warning");
					return;
				}
				config = next;
			}

			save(ctx as never);
			if (!live) {
				applyPending = true;
				register(ctx as never);
				return;
			}
			const problem = applyLayout(live, config, dim, bright, white, sticky, questionTimes);
			ctx.ui.notify(problem ?? describe(), problem ? "warning" : "info");
		},
	});
}
