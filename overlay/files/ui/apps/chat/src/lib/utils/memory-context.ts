/** Put the memory index into the system prompt of an outgoing request. Pure, so it can be tested; the chat service adds it to every request. */
import type { ApiChatMessageData } from '#lib/types/api.js';

export const MEMORY_HEADER = 'Persistent memory (notes saved across chats):';

export function formatMemoryBlock(indexText: string): string {
	return [
		MEMORY_HEADER,
		indexText.trim(),
		'Use memory_read for the full text of a note, memory_save to add or update one, memory_forget to remove one that is wrong. Save only durable facts, not what is visible in the files.'
	].join('\n');
}

export function injectMemoryContext(
	messages: ApiChatMessageData[],
	indexText: string
): ApiChatMessageData[] {
	if (!indexText.trim()) return messages;

	const block = formatMemoryBlock(indexText);
	const index = messages.findIndex((message) => message.role === 'system');

	if (index === -1) {
		return [{ content: block, role: 'system' } as ApiChatMessageData, ...messages];
	}

	const system = messages[index];

	if (typeof system.content !== 'string' || system.content.includes(MEMORY_HEADER)) return messages;

	const copy = messages.slice();

	copy[index] = { ...system, content: system.content ? `${system.content}\n\n${block}` : block };

	return copy;
}
