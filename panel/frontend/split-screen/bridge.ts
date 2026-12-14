/**
 * The parent <-> pane channel. Two documents mean two sets of stores, so the header naming a pane's conversation, the draft dot, the swap button and "keep what was typed" need the pane to tell the parent what it is doing. An iframe removed from the DOM fires no reliable unload, so the draft is pulled before the column goes away.
 * Transport is window.postMessage, not BroadcastChannel (per origin, so a second window's panes would hear each other), with the pane id in every message so N panes are routable.
 * The child side installs itself at module load (store.svelte.ts), before ChatScreen mounts, so a restored draft reaches the composer (use-draft-messages.svelte.ts reads draftMessagesStore on mount).
 */

import { draftMessagesStore } from '#lib/stores/index.ts';
import { draftStorageKey } from './geometry';

export const SPLIT_MESSAGE_NS = 'llama-cpp-integrations.split';

/** How long a closing column waits for a pane to hand back its draft. Short on
 *  purpose: a pane that cannot answer must not make the close button hang. */
export const SPLIT_COLLECT_DRAFT_TIMEOUT_MS = 400;

export interface SplitPaneState {
	paneId: string;
	/** Conversation the pane is really showing - not the one the parent asked
	 *  for. The two drift the moment someone uses the pane's own UI. */
	conversationId: string | null;
	hasDraft: boolean;
}

type Message =
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'state'; state: SplitPaneState }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'ping'; paneId: string }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'collect-draft'; paneId: string }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'draft-saved'; paneId: string; conversationId: string | null }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'navigate'; paneId: string; chatId: string | null }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'focused'; paneId: string }
	| { ns: typeof SPLIT_MESSAGE_NS; type: 'focus'; paneId: string };

function isMessage(data: unknown): data is Message {
	return typeof data === 'object' && data !== null && (data as Message).ns === SPLIT_MESSAGE_NS;
}

/** `#/chat/<id>` -> id; the new-chat screen and every other route -> null. */
function chatIdFromHash(hash: string): string | null {
	const match = /^#\/chat\/([^?/]+)/.exec(hash);

	return match ? decodeURIComponent(match[1]) : null;
}

/** The composer's live text. The panel cannot see the composer's state, and the in-memory draft store gets a value only on navigation, which a closed pane never does. */
function composerText(): string {
	const input = document.querySelector('textarea');

	return input?.value ?? '';
}

function writeDraft(session: Storage, chatId: string | null, text: string): void {
	const key = draftStorageKey(chatId);

	try {
		if (text.trim() === '') {
			session.removeItem(key);
		} else {
			session.setItem(key, text);
		}
	} catch {
		/* storage disabled or over quota: losing a draft beats breaking the pane */
	}
}

function readDraft(session: Storage, chatId: string | null): string {
	try {
		return session.getItem(draftStorageKey(chatId)) ?? '';
	} catch {
		return '';
	}
}

let childInstalled = false;

/** Child side. Safe to call more than once; only the first call installs. `initialDraft` is returned for logging or asserts; the real work is putting the text into draftMessagesStore before the composer mounts, hence module load. */
export function installChildBridge(paneId: string): string {
	if (childInstalled || typeof window === 'undefined') {
		return '';
	}

	childInstalled = true;

	const session = window.sessionStorage;
	const restoreId = chatIdFromHash(window.location.hash);
	const restored = readDraft(session, restoreId);

	if (restored) {
		draftMessagesStore.saveDraftMessage(restoreId ?? undefined, restored, []);
	}

	const post = (message: Message) => window.parent.postMessage(message, window.location.origin);

	const state = (): SplitPaneState => ({
		paneId,
		conversationId: chatIdFromHash(window.location.hash),
		hasDraft: composerText().trim() !== ''
	});

	// Push on events that change what the parent shows instead of polling: navigation (hash) and typing (input, captured so it does not depend on the composer's handlers).
	window.addEventListener('hashchange', () => {
		post({ ns: SPLIT_MESSAGE_NS, state: state(), type: 'state' });
	});

	// "The user is working in this pane." The parent cannot see a click inside an iframe (Chrome does not reliably fire `focus` on it), so the pane reports its own focus. This aims the tab band at the right column.
	const announceFocus = () => post({ ns: SPLIT_MESSAGE_NS, paneId, type: 'focused' });

	document.addEventListener('pointerdown', announceFocus, true);
	window.addEventListener('focus', announceFocus);

	document.addEventListener(
		'input',
		() => {
			writeDraft(session, chatIdFromHash(window.location.hash), composerText());
			post({ ns: SPLIT_MESSAGE_NS, state: state(), type: 'state' });
		},
		true
	);

	// A reload or a tab close never gets a reply out; the session copy is the
	// fallback for exactly that case.
	window.addEventListener('pagehide', () => {
		writeDraft(session, chatIdFromHash(window.location.hash), composerText());
	});

	window.addEventListener('message', (event) => {
		if (event.source !== window.parent || event.origin !== window.location.origin) {
			return;
		}

		if (!isMessage(event.data)) {
			return;
		}

		if (event.data.type === 'ping' && event.data.paneId === paneId) {
			post({ ns: SPLIT_MESSAGE_NS, state: state(), type: 'state' });
		}

		if (event.data.type === 'collect-draft' && event.data.paneId === paneId) {
			const chatId = chatIdFromHash(window.location.hash);

			writeDraft(session, chatId, composerText());
			post({ ns: SPLIT_MESSAGE_NS, type: 'draft-saved', paneId, conversationId: chatId });
		}

		if (event.data.type === 'navigate' && event.data.paneId === paneId) {
			// The pane's hash router does the work, so stores, scroll and drafts survive; the app's beforeNavigate still saves the draft of the chat being left.
			window.location.hash = event.data.chatId
				? `#/chat/${encodeURIComponent(event.data.chatId)}`
				: '#/';
		}

		if (event.data.type === 'focus' && event.data.paneId === paneId) {
			document.querySelector('textarea')?.focus();
		}
	});

	// The app mounts after this module loads, so announce after it: twice, as the first frame can land before ChatScreen renders its composer.
	const announce = () => post({ ns: SPLIT_MESSAGE_NS, state: state(), type: 'state' });

	setTimeout(announce, 0);
	setTimeout(announce, 1200);

	return restored;
}

/** Parent side: hand a message to the document inside `frame`. */
export function postToFrame(frame: HTMLIFrameElement | null | undefined, message: Message): void {
	frame?.contentWindow?.postMessage(message, window.location.origin);
}

/** Ask a pane to flush its draft, resolving on confirmation or timeout: closing must not depend on a document that may be busy, crashed or replaying a stream. */
export function collectPaneDraft(frame: HTMLIFrameElement | null | undefined, paneId: string): Promise<boolean> {
	if (!frame?.contentWindow) {
		return Promise.resolve(false);
	}

	return new Promise((resolve) => {
		let settled = false;

		const finish = (ok: boolean) => {
			if (settled) {
				return;
			}

			settled = true;
			window.removeEventListener('message', onMessage);
			clearTimeout(timer);
			resolve(ok);
		};

		const onMessage = (event: MessageEvent) => {
			if (
				event.source === frame.contentWindow &&
				event.origin === window.location.origin &&
				isMessage(event.data) &&
				event.data.type === 'draft-saved' &&
				event.data.paneId === paneId
			) {
				finish(true);
			}
		};

		const timer = setTimeout(() => finish(false), SPLIT_COLLECT_DRAFT_TIMEOUT_MS);

		window.addEventListener('message', onMessage);
		postToFrame(frame, { ns: SPLIT_MESSAGE_NS, paneId, type: 'collect-draft' });
	});
}

/** Parent side: subscribe to pane focus reports. Returns an unsubscribe. */
export function onPaneFocus(handler: (paneId: string) => void): () => void {
	if (typeof window === 'undefined') {
		return () => {};
	}

	const listener = (event: MessageEvent) => {
		if (
			event.origin !== window.location.origin ||
			!isMessage(event.data) ||
			event.data.type !== 'focused'
		) {
			return;
		}

		handler(event.data.paneId);
	};

	window.addEventListener('message', listener);

	return () => window.removeEventListener('message', listener);
}

/** Parent side: subscribe to pane state messages. Returns an unsubscribe. */
export function onPaneState(handler: (state: SplitPaneState) => void): () => void {
	if (typeof window === 'undefined') {
		return () => {};
	}

	const listener = (event: MessageEvent) => {
		if (
			event.origin !== window.location.origin ||
			!isMessage(event.data) ||
			event.data.type !== 'state'
		) {
			return;
		}

		handler(event.data.state);
	};

	window.addEventListener('message', listener);

	return () => window.removeEventListener('message', listener);
}
