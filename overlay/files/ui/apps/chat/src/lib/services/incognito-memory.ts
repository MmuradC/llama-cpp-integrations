/** Where an incognito chat lives: the conversation and messages, in memory only. DatabaseService reads and writes here instead of IndexedDB, so switching, regenerating, editing and branching work as in any chat, and a reload or closed tab forgets all of it. */
import { filterByLeafNodeId, findDescendantMessages } from '#lib/utils/index.ts';

type Entry = { conv: DatabaseConversation; messages: Map<string, DatabaseMessage> };

const chats = new Map<string, Entry>();

// what the database hands out is a copy; so is what this does
const copy = (message: DatabaseMessage): DatabaseMessage => ({ ...message, children: [...message.children] });

function owner(messageId: string): Entry | undefined {
	for (const entry of chats.values()) if (entry.messages.has(messageId)) return entry;

	return undefined;
}

export const incognitoMemory = {
	has: (convId: string): boolean => chats.has(convId),

	hasMessage: (messageId: string): boolean => owner(messageId) !== undefined,

	create(conv: DatabaseConversation): void {
		chats.set(conv.id, { conv: { ...conv }, messages: new Map() });
	},

	remove(convId: string): void {
		chats.delete(convId);
	},

	conversation(convId: string): DatabaseConversation | undefined {
		const entry = chats.get(convId);

		return entry ? { ...entry.conv } : undefined;
	},

	conversations: (): DatabaseConversation[] => [...chats.values()].map((entry) => ({ ...entry.conv })),

	updateConversation(convId: string, updates: Partial<DatabaseConversation>): void {
		const entry = chats.get(convId);

		if (entry) entry.conv = { ...entry.conv, ...updates };
	},

	/** Oldest first, as the database returns them. */
	messages(convId: string): DatabaseMessage[] {
		return [...(chats.get(convId)?.messages.values() ?? [])].map(copy).sort((a, b) => a.timestamp - b.timestamp);
	},

	/** Adds a message and links it under its parent. */
	add(message: DatabaseMessage): void {
		const entry = chats.get(message.convId);

		if (!entry) return;

		entry.messages.set(message.id, copy(message));

		const parent = message.parent ? entry.messages.get(message.parent) : undefined;

		if (parent) parent.children = [...parent.children, message.id];
	},

	updateMessage(messageId: string, updates: Partial<DatabaseMessage>): void {
		const entry = owner(messageId);

		if (entry) entry.messages.set(messageId, { ...entry.messages.get(messageId)!, ...updates });
	},

	/** Removes one message; with `cascade`, the branch under it too. */
	removeMessage(messageId: string, cascade: boolean): string[] {
		const entry = owner(messageId);

		if (!entry) return [];

		const ids = cascade
			? [messageId, ...findDescendantMessages([...entry.messages.values()], messageId)]
			: [messageId];
		const parentId = entry.messages.get(messageId)!.parent;
		const parent = parentId ? entry.messages.get(parentId) : undefined;

		if (parent) parent.children = parent.children.filter((id: string) => id !== messageId);

		for (const id of ids) entry.messages.delete(id);

		return ids;
	},

	/** Drops one message whose links the caller has already moved. */
	forgetMessage(messageId: string): void {
		owner(messageId)?.messages.delete(messageId);
	},

	/** The messages from the root to `leafId`. */
	path(convId: string, leafId: string): DatabaseMessage[] {
		return filterByLeafNodeId(this.messages(convId), leafId, true) as DatabaseMessage[];
	}
};
