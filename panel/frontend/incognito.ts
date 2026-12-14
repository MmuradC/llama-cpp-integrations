/**
 * Incognito chats, panel-side entry point.
 * The mechanism lives in the app tree (lib/stores/incognito-chat and the DatabaseService guards), where persistence happens. This is the one way to start such a chat, shared by `/incognito` and the panel button.
 */

import { conversationsStore } from '#lib/stores/index.ts';
import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';

export const INCOGNITO_SUMMARY =
	'Not saved to your history; a reload or closing the tab forgets it. The model provider still sees the messages, and commands and file changes stay.';

/** Ask for the next conversation to be incognito and open a fresh chat. The flag is consumed when a conversation is created (DatabaseService.createConversation). */
export async function startIncognitoChat(): Promise<void> {
	incognitoChatStore.requestNext();
	await conversationsStore.openNewChat();
}

/** Drop an armed request, before any message has created the chat. */
export function cancelIncognitoChat(): void {
	incognitoChatStore.cancelPending();
}

/** Leave the open incognito chat. Its id is dropped and the in-memory conversation removed; nothing is deleted from disk, as nothing was written. Also clears an armed request, so Cancel on the start screen leaves the next chat ordinary. */
export async function leaveIncognitoChat(): Promise<void> {
	const convId = conversationsStore.activeConversation?.id;

	incognitoChatStore.cancelPending();

	if (convId && incognitoChatStore.isActive(convId)) {
		// deleteConversation already closes the tab and lands on the previous chat or the start screen; navigating again would race it.
		await conversationsStore.deleteConversation(convId);
	}
}
