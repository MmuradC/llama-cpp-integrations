/**
 * Glance: a page opened as a floating peek over the current chat, like Zen Browser's Glance. The chat underneath is never navigated away from, unmounted or re-fetched, so a detour to Providers or MCP costs nothing.
 * Lives outside llama.cpp's tree (see ../README.md); the tree contributes the host in +layout.svelte and the call sites that open a peek.
 * One window, never a peek inside a peek: opening another entry swaps what it shows. The entries walked are remembered so every section has a way back.
 */

import { GLANCE_PARENTS, type GlanceKey } from './entries';

class GlanceStore {
	/** The entry currently peeked at, or null when the peek is closed. */
	current = $state<GlanceKey | null>(null);

	/** The page's own argument when the entry takes one (the provider id of an Other Models page). */
	param = $state<string | null>(null);

	private trail = $state<{ key: GlanceKey; param: string | null }[]>([]);

	/** Where the back button leads: the entry left behind, else the section this one belongs to. */
	get previous(): { key: GlanceKey; param: string | null } | null {
		const last = this.trail.at(-1);

		if (last) return last;

		const parent = this.current ? GLANCE_PARENTS[this.current] : undefined;

		return parent ? { key: parent, param: null } : null;
	}

	get isOpen(): boolean {
		return this.current !== null;
	}

	/** Show an entry; from inside the window this is a step that back() undoes. */
	open(key: GlanceKey, param: string | null = null): void {
		if (this.current && (this.current !== key || this.param !== param)) {
			this.trail = [...this.trail, { key: this.current, param: this.param }];
		}

		this.current = key;
		this.param = param;
	}

	back(): void {
		const target = this.previous;

		if (!target) return;

		this.trail = this.trail.slice(0, -1);
		this.current = target.key;
		this.param = target.param;
	}

	close(): void {
		this.current = null;
		this.param = null;
		this.trail = [];
	}

	/** Left/right bar rows call this: clicking the row you are already
	 *  peeking at closes the peek, the way the control that opened it would. */
	toggle(key: GlanceKey): void {
		const same = this.current === key;

		// a bar row starts over: it is not a step from whatever was open
		this.close();

		if (!same) this.open(key);
	}

	isCurrent(key: GlanceKey): boolean {
		return this.current === key;
	}
}

export const glance = new GlanceStore();
