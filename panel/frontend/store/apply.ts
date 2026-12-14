/**
 * Apply what the shared store sends to this browser's IndexedDB, then make the app show it.
 * The sidebar renders the array loaded at startup, so a chat from another device stays invisible until the app re-reads. `refreshApp()` does that.
 */
import { hasUnsentMessage, rawDelete, rawPut, withRemoteWrites } from './writeThrough';

const DB_NAME = 'LlamaUi';
const TABLE_CONVERSATIONS = 'conversations';
const TABLE_MESSAGES = 'messages';

export type Snapshot = {
	conversations: ({ id: string } & Record<string, unknown>)[];
	deleted: Record<string, number>;
	locks?: Record<string, string | null>;
	messages: ({ id: string; convId: string } & Record<string, unknown>)[];
	/** messages the server removed explicitly, per conversation */
	removed_messages?: Record<string, string[]>;
	/** this page carried more than one batch; pull again */
	has_more?: boolean;
	/** resume point for the next page: the last chat this page carried */
	next_after?: string;
	rev: number;
	/** current store head, for detecting a revision that went backwards */
	server_rev?: number;
};

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME);

		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('cannot open LlamaUi'));
	});
}

/** Every message row of one conversation, for pruning the ones the server dropped. */
function getAllFrom(db: IDBDatabase, table: string, convId: string): Promise<{ id: string }[]> {
	return new Promise((resolve) => {
		const request = db
			.transaction(table, 'readonly')
			.objectStore(table)
			.index('convId')
			.getAll(IDBKeyRange.only(convId));

		request.onsuccess = () => resolve((request.result ?? []) as { id: string }[]);
		request.onerror = () => resolve([]);
	});
}

function countFor(db: IDBDatabase, table: string, convId: string): Promise<number> {
	return new Promise((resolve) => {
		const request = db
			.transaction(table, 'readonly')
			.objectStore(table)
			.index('convId')
			.count(IDBKeyRange.only(convId));

		request.onsuccess = () => resolve(request.result ?? 0);
		request.onerror = () => resolve(0);
	});
}

function deleteRow(db: IDBDatabase, table: string, id: string): Promise<void> {
	return new Promise((resolve) => {
		const tx = db.transaction(table, 'readwrite');

		tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
		rawDelete(tx.objectStore(table), id);
	});
}

async function applyInsideDb(snapshot: Snapshot): Promise<void> {
	const db = await openDb();

	try {
		for (const chat of Object.keys(snapshot.deleted ?? {})) {
			await new Promise<void>((resolve) => {
				const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readwrite');

				tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
				rawDelete(tx.objectStore(TABLE_CONVERSATIONS), chat);
				tx.objectStore(TABLE_MESSAGES).index('convId').openKeyCursor(IDBKeyRange.only(chat)).onsuccess = (event) => {
					const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;

					if (cursor) {
						rawDelete(tx.objectStore(TABLE_MESSAGES), cursor.primaryKey);
						cursor.continue();
					}
				};
			});
		}

		const byConv = new Map<string, Snapshot['messages']>();

		// Delete exactly the messages the server removed on purpose. Diffing the payload is wrong: a message written a moment ago is also "missing" there, and pruning it broke the parent chain.
		for (const ids of Object.values(snapshot.removed_messages ?? {})) {
			for (const messageId of ids) await deleteRow(db, TABLE_MESSAGES, messageId);
		}

		for (const message of snapshot.messages ?? []) {
			byConv.set(message.convId, [...(byConv.get(message.convId) ?? []), message]);
		}

		for (const conversation of snapshot.conversations ?? []) {
			await new Promise<void>((resolve) => {
				const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readwrite');
				const conversations = tx.objectStore(TABLE_CONVERSATIONS);
				const messages = tx.objectStore(TABLE_MESSAGES);

				tx.oncomplete = tx.onerror = tx.onabort = () => resolve();

				// Last write wins, not "server always wins": a device that typed two messages and reloaded got the server's older row, and its text vanished. The local row loses only if the server's copy is newer.
				const incoming = Number((conversation as { lastModified?: number }).lastModified ?? 0);
				const local = conversations.get(conversation.id);

				local.onsuccess = () => {
					const current = local.result as { lastModified?: number } | undefined;
					const localAt = Number(current?.lastModified ?? 0);

					if (!current || incoming >= localAt) rawPut(conversations, conversation);

					for (const message of byConv.get(conversation.id) ?? []) {
						// The server sends only rows changed since our cursor, so an existing row here is a newer version, not a duplicate. Skip only when this device holds an edit the store has not seen.
						if (hasUnsentMessage(message.id)) continue;

						rawPut(messages, message);
					}
				};
			});
		}
	} finally {
		db.close();
	}
}

/** Apply a snapshot, then tell the app to re-read what changed. */
export async function applySnapshot(snapshot: Snapshot): Promise<void> {
	const changed = new Set((snapshot.conversations ?? []).map((row) => row.id));

	await withRemoteWrites(() => applyInsideDb(snapshot));

	try {
		const module = await import('#lib/stores/conversations/index.svelte.ts');

		await module.conversationsStore.loadConversations();

		const activeId = module.conversationsStore.activeConversation?.id;

		if (!activeId || !changed.has(activeId)) return;

		// A reply being written here lives only in memory until finished; re-reading the chat now would hide it until the end.
		const { agenticStore, chatStore } = await import('#lib/stores/index.ts');

		if (chatStore.isChatLoading(activeId) || agenticStore.isRunning(activeId)) return;

		await module.conversationsStore.refreshActiveMessages();
	} catch (error) {
		console.warn('[store] could not refresh the app list:', error);
	}
}
