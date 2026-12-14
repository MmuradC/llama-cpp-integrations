/**
 * Split screen: one or more extra chat panes beside the current one.
 * Why an iframe: the chat stack is a process-wide singleton (`chatStore` in lib/stores/chat/index.svelte.ts, imported by ~34 files), so two ChatScreens in one document would share a conversation and composer. An iframe is a separate JS realm with its own stores, and llama.cpp needs no refactor: the feature is this folder plus the package's +layout.svelte overlay.
 * Cost, accepted: each pane boots the UI again (memory and CPU scale with panes, hence SPLIT_MAX_PANES) and panes share no state except what bridge.ts bridges: the pane's conversation, draft and focus.
 * The row is the chat plus one column per pane. Widths are shares that sum to 1, so adding or removing a pane only renormalises.
 * Lives outside llama.cpp's tree (see ../README.md).
 */

import { browser } from '$app/env';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { conversationsStore } from '#lib/stores/index.ts';
import {
	SPLIT_KEYBOARD_STEP,
	SPLIT_LAYOUT_STORAGE_KEY,
	SPLIT_MAX_PANES,
	childPaneId,
	equalWidths,
	normalizeWidths,
	resizeAt,
	widthsAfterClose,
	widthsAfterOpen
} from './geometry';
import {
	installChildBridge,
	onPaneFocus,
	onPaneState,
	SPLIT_MESSAGE_NS,
	type SplitPaneState
} from './bridge';

/** Below this the columns stack instead of sitting side by side: two chats at
 *  450px each is worse than one after the other. */
const SPLIT_STACK_BREAKPOINT = 900;

export interface SplitPane {
	/** Stable for the life of the layout: it is in the iframe URL, so a reused
	 *  id would silently re-point a running document at another column. */
	id: string;
	chatId: string | null;
	/** Bumped to remount the iframe (reload, or re-point at another chat). */
	generation: number;
}

interface PersistedLayout {
	panes: { id: string; chatId: string | null }[];
	widths: number[];
	nextId: number;
}

function readLayout(): PersistedLayout | null {
	if (!browser) {
		return null;
	}

	try {
		const raw = window.localStorage.getItem(SPLIT_LAYOUT_STORAGE_KEY);

		if (!raw) {
			return null;
		}

		const parsed = JSON.parse(raw) as PersistedLayout;

		if (!Array.isArray(parsed?.panes)) {
			return null;
		}

		const panes = parsed.panes
			.filter((pane) => pane && typeof pane.id === 'string')
			.slice(0, SPLIT_MAX_PANES)
			.map((pane) => ({ id: pane.id, chatId: pane.chatId ?? null }));

		return {
			nextId: Number.isFinite(parsed.nextId) ? parsed.nextId : panes.length + 1,
			panes,
			widths: normalizeWidths(parsed.widths, panes.length + 1)
		};
	} catch {
		// Corrupt or foreign JSON: a layout that cannot be read is a layout
		// nobody had. Start clean rather than half-restored.
		return null;
	}
}

function persistLayout(layout: PersistedLayout): void {
	if (!browser) {
		return;
	}

	try {
		window.localStorage.setItem(SPLIT_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
	} catch {
		/* private mode: a divider that forgets is not worth a broken feature */
	}
}

/** Conversations already on screen (the main column's and every pane's). Auto-picking a free one keeps two independent copies of one chat out of the default path; the header selector can still pick one on purpose. */
function usedConversationIds(panes: SplitPane[], mainChatId: string | null): Set<string> {
	const used = new Set<string>();

	if (mainChatId) {
		used.add(mainChatId);
	}

	for (const pane of panes) {
		if (pane.chatId) {
			used.add(pane.chatId);
		}
	}

	return used;
}

class SplitScreenStore {
	/** True when this document *is* an embedded pane: no split inside a split,
	 *  and the shell drops its own chrome. Fixed for the document's lifetime. */
	readonly childPane: boolean = browser && childPaneId(window.location.search) !== null;

	readonly paneId: string | null = browser ? childPaneId(window.location.search) : null;

	panes = $state<SplitPane[]>([]);

	/** Shares of the row, one per column (panes + the chat column). */
	widths = $state<number[]>([1]);

	/** What each pane says it is actually showing, keyed by pane id. */
	reported = $state<Record<string, SplitPaneState>>({});

	/** Which column the tab band acts on: 'main' or a pane id. Focus-driven, like a browser tab strip over the column you last touched. */
	activeColumn = $state<'main' | string>('main');

	viewportWidth = $state(browser ? window.innerWidth : 1440);

	private nextId = 1;

	private unlisten: (() => void) | null = null;

	private unfocus: (() => void) | null = null;

	constructor() {
		if (!browser || this.childPane) {
			// A pane runs the app for real, but never hosts panes of its own.
			if (this.childPane && this.paneId) {
				installChildBridge(this.paneId);
			}

			return;
		}

		window.addEventListener('resize', () => {
			this.viewportWidth = window.innerWidth;
		});

		this.unlisten = onPaneState((state) => {
			this.reported = { ...this.reported, [state.paneId]: state };
		});

		this.unfocus = onPaneFocus((paneId) => {
			if (paneId !== this.activeColumn) {
				this.activeColumn = paneId;
			}
		});

		const layout = readLayout();

		if (layout && layout.panes.length > 0) {
			this.panes = layout.panes.map((pane) => ({ ...pane, generation: 0 }));
			this.widths = layout.widths;
			this.nextId = Math.max(layout.nextId, layout.panes.length + 1);

			// Panes restored from the last visit have no one to report to yet.
			for (const pane of this.panes) {
				this.ping(pane.id);
			}
		}
	}

	get canSplit(): boolean {
		return !this.childPane;
	}

	get visible(): boolean {
		return this.canSplit && this.panes.length > 0;
	}

	get atMax(): boolean {
		return this.panes.length >= SPLIT_MAX_PANES;
	}

	get maxPanes(): number {
		return SPLIT_MAX_PANES;
	}

	/** Columns stack under the chat when the window is too narrow to split. */
	get stacked(): boolean {
		return this.viewportWidth < SPLIT_STACK_BREAKPOINT;
	}

	/** The main column's conversation, as the router sees it. */
	private mainChatId(): string | null {
		const fromRoute = page.params?.id;

		return fromRoute ?? conversationsStore.activeConversation?.id ?? null;
	}

	/** Free conversation for a new pane: the most recent one nobody is showing. */
	private nextFreeChatId(): string | null {
		const used = usedConversationIds(this.panes, this.mainChatId());

		return conversationsStore.conversations.find((conversation) => !used.has(conversation.id))?.id ?? null;
	}

	private save(): void {
		persistLayout({ nextId: this.nextId, panes: this.panes.map(({ id, chatId }) => ({ id, chatId })), widths: this.widths });
	}

	private frameFor(id: string): HTMLIFrameElement | null {
		return document.querySelector<HTMLIFrameElement>(`iframe[data-pane-id="${id}"]`);
	}

	private ping(id: string): void {
		const frame = this.frameFor(id);

		if (frame) {
			frame.contentWindow?.postMessage(
				{ ns: SPLIT_MESSAGE_NS, paneId: id, type: 'ping' },
				window.location.origin
			);
		}
	}

	setActiveColumn(id: 'main' | string): void {
		this.activeColumn = id;
	}

	/** Navigate a pane in place with a message to its document, not a new src, so it keeps stores, scroll and drafts instead of a full reboot. `chatId` is still recorded so a later remount lands on the same conversation. */
	navigate(id: string, chatId: string | null): void {
		this.panes = this.panes.map((pane) =>
			pane.id === id ? { ...pane, chatId } : pane
		);
		this.activeColumn = id;
		this.save();

		this.frameFor(id)?.contentWindow?.postMessage(
			{ chatId, ns: SPLIT_MESSAGE_NS, paneId: id, type: 'navigate' },
			window.location.origin
		);
	}

	/** Close the column the band is aimed at. The main column is closable too, so every column is a peer: closing it adopts the last pane's conversation into the route and drops that pane, like closing a browser window. */
	async closeActiveColumn(): Promise<void> {
		if (this.activeColumn !== 'main') {
			this.close(this.activeColumn);

			return;
		}

		const last = this.panes[this.panes.length - 1];

		if (!last) {
			return;
		}

		// Adopt what that column was really showing before it goes away.
		const adopted = this.conversationOf(last);

		this.panes = this.panes.filter((pane) => pane.id !== last.id);
		this.save();

		await goto(adopted ? `#/chat/${encodeURIComponent(adopted)}` : '#/');
		this.activeColumn = 'main';
	}

	/** Adds a pane. Returns its id, or null when the cap is reached. */
	open(chatId?: string | null): string | null {
		if (!this.canSplit) {
			return null;
		}

		if (this.atMax) {
			// At the cap the command means "make room": recycle the first pane
			// instead of silently doing nothing.
			const first = this.panes[0];

			if (!first) {
				return null;
			}

			this.show(first.id, chatId === undefined ? this.nextFreeChatId() : chatId);

			return first.id;
		}

		const id = `pane-${this.nextId++}`;
		const pane: SplitPane = {
			chatId: chatId === undefined ? this.nextFreeChatId() : chatId,
			generation: 0,
			id
		};

		this.panes = [...this.panes, pane];
		this.widths = widthsAfterOpen(this.widths, this.panes.length + 1);
		this.save();
		this.ping(id);

		return id;
	}

	close(id: string): void {
		const index = this.panes.findIndex((pane) => pane.id === id);

		if (index === -1) {
			return;
		}

		this.widths = widthsAfterClose(this.widths, index + 1);
		this.panes = this.panes.filter((pane) => pane.id !== id);

		const rest = { ...this.reported };

		delete rest[id];
		this.reported = rest;
		this.save();
	}

	closeAll(): void {
		this.panes = [];
		this.widths = equalWidths(1);
		this.reported = {};
		this.save();
	}

	toggle(): void {
		if (this.panes.length > 0) {
			this.closeAll();
		} else {
			this.open();
		}
	}

	/** Point a pane at another conversation without closing it. */
	show(id: string, chatId: string | null): void {
		this.panes = this.panes.map((pane) =>
			pane.id === id ? { ...pane, chatId, generation: pane.generation + 1 } : pane
		);
		this.save();
	}

	reload(id: string): void {
		this.panes = this.panes.map((pane) =>
			pane.id === id ? { ...pane, generation: pane.generation + 1 } : pane
		);
	}

	/** Bring a pane's conversation to the main column, and the main column's
	 *  conversation into the pane. */
	async swap(id: string): Promise<void> {
		const pane = this.panes.find((candidate) => candidate.id === id);

		if (!pane) {
			return;
		}

		const mainChatId = this.mainChatId();

		this.show(id, mainChatId);

		await goto(mainChatId === pane.chatId || !pane.chatId ? '#/' : `#/chat/${pane.chatId}`);
	}

	/** Set the width of the column left of `index` (a share of the row). */
	setBoundary(index: number, leftWidth: number): void {
		if (!Number.isFinite(leftWidth)) {
			return;
		}

		const delta = leftWidth - this.widths[index];

		this.widths = resizeAt(this.widths, index, delta);
		this.save();
	}

	nudgeBoundary(index: number, direction: number): void {
		const delta = Math.sign(direction) * SPLIT_KEYBOARD_STEP;

		this.widths = resizeAt(this.widths, index, delta);
		this.save();
	}

	/** What the pane says it is showing, falling back to what was asked for. */
	conversationOf(pane: SplitPane): string | null {
		return this.reported[pane.id]?.conversationId ?? pane.chatId;
	}

	hasDraft(pane: SplitPane): boolean {
		return this.reported[pane.id]?.hasDraft ?? false;
	}

	dispose(): void {
		this.unlisten?.();
		this.unfocus?.();
	}
}

export const splitScreen = new SplitScreenStore();
