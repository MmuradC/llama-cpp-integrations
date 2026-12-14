import { PANEL_ORIGIN } from '../panel-origin';
/**
 * chatPermissionStore: per-chat permission modes, panel-owned. It wires the panel's storage (./db.ts) into the app's permissionModeStore, which the agentic gate consults with the conversation id, so the app decides per chat while storage stays out of llama.cpp's tree.
 * One thing is global on purpose: the `files` MCP server gates writes by reading the panel's global mode file, and its calls carry no conversation id. So the panel keeps that file equal to the chat on screen (the most recent one when several run). The in-app gate is per chat regardless.
 */

import { conversationsStore } from '#lib/stores/index.ts';
import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
import { permissionModeStore } from '#lib/stores/permission-mode.svelte.ts';
import { chatPermissionDb, type ChatPermissionMode } from './db';

/** Same origin as the rest of the panel (see RightBar.svelte, upload-image). Use the ACTIVE endpoint, not /api/permission-mode: this mirror is a side effect of the chat on screen and the files MCP server is its only reader. Writing the global endpoint made opening a Plan chat the default for everything after the next reload. */
const PERMISSION_MODE_API = `${PANEL_ORIGIN}/api/permission-mode/active`;

export class ChatPermissionStore {
	loaded = $state(false);

	async initialize(): Promise<void> {
		if (this.loaded) return;

		try {
			const rows = await chatPermissionDb.getAll();
			const modes: Record<string, ChatPermissionMode> = {};

			for (const row of rows) modes[row.convId] = row.mode;

			permissionModeStore.replaceChatModes(modes);
		} catch (error) {
			console.error('[chat-permission] could not load per-chat modes:', error);
		}

		// The panel owns the storage, so the store hands every per-chat change
		// back here to be written.
		permissionModeStore.onChatModeChange = (convId, mode) => {
			// An incognito chat's mode lives in memory with the rest of it; writing
			// a row here would outlive the chat that is supposed to leave no trace.
			if (incognitoChatStore.isActive(convId)) return;

			void chatPermissionDb.put({ convId, mode, updatedAt: Date.now() });
		};

		this.loaded = true;
	}

	/** Keep the panel's global mode file equal to the active chat's mode, the only thing the files MCP server can consult. */
	async mirrorActiveChat(): Promise<void> {
		const convId = conversationsStore.activeConversation?.id ?? null;
		const mode = permissionModeStore.getModeFor(convId);

		try {
			const res = await fetch(PERMISSION_MODE_API, {
				body: JSON.stringify({ mode }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST',
				signal: AbortSignal.timeout(6000)
			});

			if (!res.ok) throw new Error(`status ${res.status}`);
		} catch (error) {
			// Silent on purpose: a best-effort mirror for the files server. A plain llama-server has no panel backend, and the in-app gate does not depend on this.
			console.warn('[chat-permission] could not mirror the mode to the panel:', error);
		}
	}
}

export const chatPermissionStore = new ChatPermissionStore();
