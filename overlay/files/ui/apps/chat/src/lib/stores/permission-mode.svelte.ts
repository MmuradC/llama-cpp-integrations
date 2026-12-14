/**
 * permissionModeStore: one global default plus per-chat overrides. Owns the mode the agentic loop's gates consult. The global value is persisted on the panel backend (GET/POST /api/permission-mode), shared across tabs, with a localStorage fallback when the backend is unreachable (or on SSR).
 * Per-chat overrides live with the panel (panel/frontend/chat-permission/): see the chatModes field below.
 */

import { browser } from '$app/env';
import {
	DEFAULT_PERMISSION_MODE,
	PERMISSION_MODE_API,
	PERMISSION_MODE_LOCALSTORAGE_KEY
} from '#lib/constants/agentic.constants.ts';
import type { PermissionMode } from '#lib/types/agentic.js';

class PermissionModeStore {
	private _mode = $state<PermissionMode>(DEFAULT_PERMISSION_MODE);

	/** Per-conversation modes, keyed by conversation id. Populated and persisted by the panel (panel/frontend/chat-permission/store.svelte.ts), so the app's conversation schema is left alone. The gate consults this with the conversation id of a tool call, so one chat can be Manual while another is Auto. A chat with no entry inherits the global mode: nothing shifts until a chat gets its own. */
	chatModes = $state<Record<string, PermissionMode>>({});

	/** Installed by the panel, which is what stores a per-chat change. */
	onChatModeChange: ((convId: string, mode: PermissionMode) => void) | null = null;

	get mode(): PermissionMode {
		return this._mode;
	}

	/** The mode for one conversation: its own if it has one, else the global one. */
	getModeFor(convId?: string | null): PermissionMode {
		return (convId && this.chatModes[convId]) || this._mode;
	}

	/** Set the mode for one conversation. With no conversation yet (the new-chat screen) it sets the global value, which a chat without an entry inherits. */
	setModeFor(convId: string | null | undefined, mode: PermissionMode): void {
		if (!convId) {
			this.setMode(mode);

			return;
		}

		if (this.chatModes[convId] === mode) return;

		this.chatModes = { ...this.chatModes, [convId]: mode };
		this.onChatModeChange?.(convId, mode);
	}

	/** Replace the whole per-chat map, e.g. right after the panel loads it. */
	replaceChatModes(modes: Record<string, PermissionMode>): void {
		this.chatModes = Object.fromEntries(
			Object.entries(modes).flatMap(([id, mode]) => {
				const normalized = this.normalize(mode);

				return normalized ? [[id, normalized]] : [];
			})
		);
	}

	/** Load the last used mode. Called by initStores() after migrations: prefers the panel backend value, then localStorage, then the default. */
	async initialize(): Promise<void> {
		// browser-only network init: SSR runs with the default
		if (!browser) return;

		const remote = await this.fetchRemote();

		if (remote) {
			this._mode = remote;

			return;
		}

		const local = this.loadLocal();

		if (local) this._mode = local;
	}

	setMode(mode: PermissionMode): void {
		this._mode = mode;

		if (browser) {
			try {
				localStorage.setItem(PERMISSION_MODE_LOCALSTORAGE_KEY, mode);
			} catch (err) {
				console.error(`Failed to persist permission mode to local storage:`, err);
			}

			void this.pushRemote(mode);
		}
	}

	private async fetchRemote(): Promise<PermissionMode | null> {
		try {
			const res = await fetch(PERMISSION_MODE_API, { signal: AbortSignal.timeout(6000) });

			if (!res.ok) throw new Error(`status ${res.status}`);

			const body = (await res.json()) as { mode: string };

			return this.normalize(body?.mode);
		} catch (err) {
			// Silent: server may be a plain llama-server without the panel backend.
			console.warn(`Failed to read permission mode from panel backend:`, err);

			return null;
		}
	}

	/** Plan mode was removed; a chat or file that still says "plan" asks every time, i.e. "manual". */
	private normalize(value: unknown): PermissionMode | null {
		if (value === 'plan') return 'manual';

		return value === 'manual' || value === 'accept-edits' || value === 'auto' ? value : null;
	}

	private loadLocal(): PermissionMode | null {
		try {
			const stored = localStorage.getItem(PERMISSION_MODE_LOCALSTORAGE_KEY);

			return this.normalize(stored);
		} catch (err) {
			console.error(`Failed to load permission mode from local storage:`, err);

			return null;
		}
	}

	private async pushRemote(mode: PermissionMode): Promise<void> {
		try {
			const res = await fetch(PERMISSION_MODE_API, {
				body: JSON.stringify({ mode }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST',
				signal: AbortSignal.timeout(6000)
			});

			if (!res.ok) throw new Error(`status ${res.status}`);
		} catch (err) {
			// Silent: the server may be a plain llama-server without the panel
			// backend. Local storage already persisted the mode.
			console.warn(`Failed to persist permission mode to panel backend:`, err);
		}
	}
}

export const permissionModeStore = new PermissionModeStore();
