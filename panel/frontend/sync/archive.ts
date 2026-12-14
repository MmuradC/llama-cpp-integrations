/**
 * Conversation export / import: the manual half of "use the same history on two machines".
 * The panel touches IndexedDB directly, not an in-tree service: conversations live in `LlamaUi` (Dexie, see database.service.ts) in the same origin, so no llama.cpp line changes. Rows are opaque; only ids and `lastModified` are read, so an upstream field addition cannot break this. A field removal or rename would need a look.
 *   - export: everything on this device, one JSON file.
 *   - import: MERGE, never delete. A missing conversation is added; an existing one is replaced only if the archive's `lastModified` is newer; one absent from the archive is left alone, so an old archive cannot roll a machine back.
 * Incognito chats need no guard: they are never written to IndexedDB.
 */

import { incomingWins, reachableMessages } from './merge';

const DB_NAME = 'LlamaUi';
const TABLE_CONVERSATIONS = 'conversations';
const TABLE_MESSAGES = 'messages';

export const ARCHIVE_FORMAT = 'llama-cpp-integrations.conversations';
export const ARCHIVE_VERSION = 1;

export type ArchiveConversation = { id: string; lastModified?: number } & Record<string, unknown>;
export type ArchiveMessage = { id: string; convId: string } & Record<string, unknown>;

export interface ConversationsArchive {
	conversations: ArchiveConversation[];
	exportedAt: string;
	format: typeof ARCHIVE_FORMAT;
	messages: ArchiveMessage[];
	version: typeof ARCHIVE_VERSION;
}

export interface ImportResult {
	added: number;
	updated: number;
	unchanged: number;
	messages: number;
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		// No version argument: opens whatever the app already created. Passing a
		// version here would strand the panel the day llama.cpp bumps the schema.
		const request = indexedDB.open(DB_NAME);

		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('cannot open LlamaUi'));
	});
}

function getAll<T>(db: IDBDatabase, table: string): Promise<T[]> {
	return new Promise((resolve, reject) => {
		const request = db.transaction(table, 'readonly').objectStore(table).getAll();

		request.onsuccess = () => resolve(request.result as T[]);
		request.onerror = () => reject(request.error ?? new Error(`cannot read ${table}`));
	});
}

/** Read everything the app has stored. */
export async function collectArchive(): Promise<ConversationsArchive> {
	const db = await openDb();

	try {
		const conversations = await getAll<ArchiveConversation>(db, TABLE_CONVERSATIONS);
		const messages = await getAll<ArchiveMessage>(db, TABLE_MESSAGES);

		return {
			conversations,
			exportedAt: new Date().toISOString(),
			format: ARCHIVE_FORMAT,
			messages,
			version: ARCHIVE_VERSION
		};
	} finally {
		db.close();
	}
}

/** Download the whole history as one JSON file. Returns what it wrote. */
export async function exportConversations(): Promise<{ bytes: number; conversations: number; messages: number }> {
	const archive = await collectArchive();
	const json = JSON.stringify(archive);
	const blob = new Blob([json], { type: 'application/json' });
	const url = URL.createObjectURL(blob);
	const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
	const anchor = document.createElement('a');

	anchor.href = url;
	anchor.download = `llama-ui-conversations-${stamp}.json`;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();

	// Revoked late: Safari drops the download if the URL dies in the same tick.
	setTimeout(() => URL.revokeObjectURL(url), 30_000);

	return {
		bytes: blob.size,
		conversations: archive.conversations.length,
		messages: archive.messages.length
	};
}

function parseArchive(text: string): ConversationsArchive {
	const parsed = JSON.parse(text) as Partial<ConversationsArchive>;

	if (parsed?.format !== ARCHIVE_FORMAT) {
		throw new Error('not a llama.cpp integrations conversation archive');
	}

	if (!Array.isArray(parsed.conversations) || !Array.isArray(parsed.messages)) {
		throw new Error('archive is missing its conversation or message list');
	}

	return parsed as ConversationsArchive;
}

/**
 * Merge ONE conversation without destroying anything local. It used to delete the conversation's messages and re-insert the incoming set. That fails on a live app: messages are append-only, and a sync landing between "read the parent" and "add the child" deleted that parent ("Parent message <id> not found").
 * Now the conversation row is replaced only when the incoming copy is newer; messages are unioned by id (local rows win, missing ones added). Nothing is deleted here; deletions travel as tombstones in the sync store.
 */
export async function applyConversation(
	conversation: ArchiveConversation,
	messages: ArchiveMessage[]
): Promise<{ conversationUpdated: boolean; messagesAdded: number; messagesSkipped: number }> {
	const db = await openDb();

	try {
		// Which ids exist locally: a message may be inserted only when its parent will exist (see merge.ts; the rule whose absence caused "Parent message <id> not found").
		const existingIds = new Set<string>(
			await new Promise<string[]>((resolve, reject) => {
				const request = db
					.transaction(TABLE_MESSAGES, 'readonly')
					.objectStore(TABLE_MESSAGES)
					.index('convId')
					.getAllKeys(IDBKeyRange.only(conversation.id));

				request.onsuccess = () => resolve((request.result ?? []).map(String));
				request.onerror = () => reject(request.error ?? new Error('read failed'));
			})
		);
		const { insertable, skipped } = reachableMessages(messages, existingIds);

		return await new Promise((resolve, reject) => {
			const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readwrite');
			const conversations = tx.objectStore(TABLE_CONVERSATIONS);
			const messageStore = tx.objectStore(TABLE_MESSAGES);
			let conversationUpdated = false;
			let messagesAdded = 0;

			tx.oncomplete = () =>
				resolve({
					conversationUpdated,
					messagesAdded,
					messagesSkipped: skipped
				});
			tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('write failed'));

			const getRequest = conversations.get(conversation.id);

			getRequest.onsuccess = () => {
				const existing = getRequest.result as ArchiveConversation | undefined;

				if (incomingWins(existing?.lastModified as number | undefined, conversation.lastModified as number | undefined)) {
					conversations.put(conversation);
					conversationUpdated = true;
				}

				for (const message of insertable) {
					// add() keeps an existing local row: a local edit is never rolled
					// back by a stale remote copy.
					const request = messageStore.get(message.id);

					request.onsuccess = () => {
						if (request.result === undefined) {
							messageStore.add(message);
							messagesAdded += 1;
						}
					};
				}
			};
		});
	} finally {
		db.close();
	}
}

/** Remove a conversation and its messages (used when a tombstone arrives). */
export async function deleteConversation(convId: string): Promise<void> {
	const db = await openDb();

	try {
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readwrite');

			tx.oncomplete = () => resolve();
			tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('delete failed'));
			tx.objectStore(TABLE_CONVERSATIONS).delete(convId);

			const index = tx.objectStore(TABLE_MESSAGES).index('convId');

			index.openKeyCursor(IDBKeyRange.only(convId)).onsuccess = (event) => {
				const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;

				if (cursor) {
					tx.objectStore(TABLE_MESSAGES).delete(cursor.primaryKey);
					cursor.continue();
				}
			};
		});
	} finally {
		db.close();
	}
}

/** Every conversation's id, for the sync's deletion detection. */
export async function listConversationIds(): Promise<string[]> {
	const db = await openDb();

	try {
		const rows = await getAll<ArchiveConversation>(db, TABLE_CONVERSATIONS);

		return rows.map((row) => row.id).filter(Boolean);
	} finally {
		db.close();
	}
}

/** How much this browser holds, by count only. The re-seed guard needs it before the panel's store may be wiped: a device with fewer rows than the store cannot rebuild it, and wiping it anyway lost every other device's history. */
export async function countLocal(): Promise<{ conversations: number; messages: number }> {
	const db = await openDb();

	try {
		const rows = (table: string) =>
			new Promise<number>((resolve, reject) => {
				const request = db.transaction(table, 'readonly').objectStore(table).count();

				request.onsuccess = () => resolve(Number(request.result ?? 0));
				request.onerror = () => reject(request.error ?? new Error(`cannot count ${table}`));
			});

		return {
			conversations: await rows(TABLE_CONVERSATIONS),
			messages: await rows(TABLE_MESSAGES)
		};
	} finally {
		db.close();
	}
}

/** Only the conversations with these ids, plus their messages. Used by the
 *  repair path so it does not read the whole database to fetch a few rows. */
export async function collectByIds(ids: string[]): Promise<{
	conversations: ArchiveConversation[];
	messages: ArchiveMessage[];
}> {
	if (ids.length === 0) return { conversations: [], messages: [] };

	const wanted = new Set(ids);
	const db = await openDb();

	try {
		const conversations = (await getAll<ArchiveConversation>(db, TABLE_CONVERSATIONS)).filter((row) =>
			wanted.has(row.id)
		);
		const messages = (await getAll<ArchiveMessage>(db, TABLE_MESSAGES)).filter((row) =>
			wanted.has(row.convId)
		);

		return { conversations, messages };
	} finally {
		db.close();
	}
}

/** Conversations touched after `since`, with their messages, found through the `lastModified` index. The old version read all conversations and messages and filtered in memory: ~20k messages meant a full scan every 60 s. Two index reads now answer "anything to push?". */
export async function collectChanged(
	since: number
): Promise<{ conversations: ArchiveConversation[]; messages: ArchiveMessage[] }> {
	const db = await openDb();

	try {
		const conversations = await new Promise<ArchiveConversation[]>((resolve, reject) => {
			const request = db
				.transaction(TABLE_CONVERSATIONS, 'readonly')
				.objectStore(TABLE_CONVERSATIONS)
				.index('lastModified')
				.openCursor(IDBKeyRange.lowerBound(since, true));
			const rows: ArchiveConversation[] = [];

			request.onsuccess = () => {
				const cursor = request.result;

				if (!cursor) {
					resolve(rows);

					return;
				}

				rows.push(cursor.value as ArchiveConversation);
				cursor.continue();
			};
			request.onerror = () => reject(request.error ?? new Error('read failed'));
		});

		if (conversations.length === 0) return { conversations: [], messages: [] };

		const messages: ArchiveMessage[] = [];

		for (const conversation of conversations) {
			const rows = await new Promise<ArchiveMessage[]>((resolve, reject) => {
				const request = db
					.transaction(TABLE_MESSAGES, 'readonly')
					.objectStore(TABLE_MESSAGES)
					.index('convId')
					.getAll(IDBKeyRange.only(conversation.id));

				request.onsuccess = () => resolve((request.result ?? []) as ArchiveMessage[]);
				request.onerror = () => reject(request.error ?? new Error('read failed'));
			});

			messages.push(...rows);
		}

		return { conversations, messages };
	} finally {
		db.close();
	}
}

/** Merge an archive into this browser's history (rules in the module comment). One transaction per conversation, so a failure halfway cannot leave a conversation without its messages. */
export async function importArchive(text: string): Promise<ImportResult> {
	const archive = parseArchive(text);
	const byConv = new Map<string, ArchiveMessage[]>();

	for (const message of archive.messages) {
		if (!message?.convId) continue;

		const bucket = byConv.get(message.convId) ?? [];

		bucket.push(message);
		byConv.set(message.convId, bucket);
	}

	const db = await openDb();
	const result: ImportResult = { added: 0, messages: 0, unchanged: 0, updated: 0 };

	try {
		for (const conversation of archive.conversations) {
			if (!conversation?.id) continue;

			const existing = await new Promise<ArchiveConversation | undefined>((resolve, reject) => {
				const request = db
					.transaction(TABLE_CONVERSATIONS, 'readonly')
					.objectStore(TABLE_CONVERSATIONS)
					.get(conversation.id);

				request.onsuccess = () => resolve(request.result as ArchiveConversation | undefined);
				request.onerror = () => reject(request.error ?? new Error('read failed'));
			});

			const incomingAt = Number(conversation.lastModified ?? 0);
			const localAt = Number(existing?.lastModified ?? 0);
			const { messagesAdded } = await applyConversation(
				conversation,
				byConv.get(conversation.id) ?? []
			);

			result.messages += messagesAdded;

			if (!existing) result.added += 1;
			else if (incomingAt > localAt) result.updated += 1;
			else result.unchanged += 1;
		}
	} finally {
		db.close();
	}

	return result;
}
