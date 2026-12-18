/** Turn grouping — no TUI imports, so `node test.mjs` can exercise it directly. */

/** Anything the TUI can render; only the class name is inspected here. */
type Renderable = { constructor?: { name?: string } };

/** A turn starts at the user's question; everything after it (answer, tools) belongs to that turn. */
export function isQuestion(component: Renderable): boolean {
	return component?.constructor?.name === "UserMessageComponent";
}

/**
 * A message put into the session by something other than the person at the prompt: mail from a
 * loop, another agent, an extension's notice.
 */
export function isDelivery(component: Renderable): boolean {
	return component?.constructor?.name === "CustomMessageComponent";
}

/** A compaction checkpoint rendered into the transcript. */
export function isCompaction(component: Renderable): boolean {
	return component?.constructor?.name === "CompactionSummaryMessageComponent";
}

/** Anything that opens a real turn and separates the transcript from the startup banner. */
export function isTurnStart(component: Renderable): boolean {
	return isQuestion(component) || isDelivery(component) || isCompaction(component);
}

/** What a turn is opened by: the person's question, else a delivery, else a compaction checkpoint. */
export function opener<T extends Renderable>(turn: readonly T[]): T | undefined {
	return turn.find(isQuestion) ?? turn.find(isDelivery) ?? turn.find(isCompaction);
}

/**
 * Where the answer that ended the run so far sits, or -1 while the run is still going: a tool ran
 * last, the answer is still streaming, or nothing has been said since the turn was opened.
 */
function finishedAt(turn: readonly Renderable[]): number {
	for (let i = turn.length - 1; i >= 0; i--) {
		const name = turn[i]?.constructor?.name ?? "";
		if (name === "AssistantMessageComponent") return (turn[i] as { isStreaming?: unknown }).isStreaming === true ? -1 : i;
		if (isCompaction(turn[i])) return i;
		if (isQuestion(turn[i]) || isDelivery(turn[i]) || name.endsWith("ExecutionComponent")) return -1;
	}
	return -1;
}

/**
 * Newest turn first, each turn still read normally: question, then its answer.
 * Groups children into turns at each question and reverses the GROUPS, never their contents.
 */
export function reverseTurns(children: readonly Renderable[]): Renderable[] {
	return groupTurns(children).reverse().flat();
}

/** Turns in chronological order; the last one is the newest (the one being answered). */
export function groupTurns(children: readonly Renderable[]): Renderable[][] {
	// No turn opener yet (startup banner): one group, so nothing is reversed and no rule is drawn
	// between pieces of the banner.
	if (!children.some(isTurnStart)) return children.length > 0 ? [[...children]] : [];
	const turns: Renderable[][] = [];
	let current: Renderable[] = [];
	for (const child of children) {
		if ((isQuestion(child) || isCompaction(child)) && current.length > 0) {
			// A blank line before a question/compaction separates the turns, so it leads the new one.
			const trailing = current[current.length - 1];
			const lead = trailing?.constructor?.name === "Spacer" ? [current.pop() as Renderable] : [];
			if (current.length > 0) turns.push(current);
			current = [...lead];
		} else if (isDelivery(child)) {
			// A delivery that arrives after the answer has finished is not part of that answer. Filed
			// under the question, an hour of a loop's mail buried the person's answer 1,416 lines up
			// its own window. It opens a turn of its own, led by whatever was printed since that
			// answer (a blank line, an "inbox" notice), which announces it. One landing mid-run stays.
			const done = finishedAt(current);
			if (done >= 0) {
				const lead = current.splice(done + 1);
				turns.push(current);
				current = lead;
			}
		}
		current.push(child);
	}
	if (current.length > 0) turns.push(current);
	return turns;
}

/** Offset of the turn to land on when moving `step` turns from the current scroll position. */
export function nextTurnOffset(offsets: readonly number[], scrollTop: number, step: 1 | -1): number | undefined {
	if (offsets.length === 0) return undefined;
	// "Current" is the last turn whose top is at or above the viewport top.
	let current = 0;
	for (let i = 0; i < offsets.length; i++) {
		if (offsets[i] <= scrollTop + 1) current = i;
	}
	// Sitting mid-turn and going back means returning to this turn's own question first.
	if (step === -1 && scrollTop > offsets[current] + 1) return offsets[current];
	const target = current + step;
	return target >= 0 && target < offsets.length ? offsets[target] : undefined;
}


/**
 * Who acts on a wheel event: the window under the pointer, or the transcript behind it.
 *
 * `wheel-chain off` means the end of an answer is the END: the wheel stops there and the transcript
 * is not dragged along behind it. That is the whole point of the setting, and letting events
 * "eventually" pass through made the answer window feel like it leaked.
 *
 * The escape from a window that will not move is to scroll somewhere else — the other half of the
 * pane, a question (which always hands back), or the keys. `wheel-chain on` chains everywhere.
 */
export function wheelGoesTo(moved: boolean, clipped: boolean, chains: boolean): "window" | "transcript" {
	if (moved) return "window";
	return clipped && !chains ? "window" : "transcript";
}

/**
 * Which Q or A window a shortcut acts on: the one the mouse focused if it is still mounted, else
 * the fallback (newest answer) for keyboard-only navigation.
 */
export function targetWindow<T>(focused: T | undefined, mounted: readonly T[], fallback: T | undefined): T | undefined {
	if (focused !== undefined && mounted.includes(focused)) return focused;
	return fallback;
}

/**
 * Target state for expand-all across every bundled Q and A window: true to expand when any folded
 * window is still collapsed, false to collapse all back when every relevant window is expanded, or
 * undefined when nothing in the transcript is folded.
 */
export function expandAllTarget(windows: readonly { isClipped: boolean; isExpanded: boolean }[]): boolean | undefined {
	const relevant = windows.filter((w) => w.isClipped || w.isExpanded);
	if (relevant.length === 0) return undefined;
	return relevant.some((w) => !w.isExpanded);
}
