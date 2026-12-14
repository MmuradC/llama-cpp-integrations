/**
 * Write-through: every conversation or message the app saves is forwarded to the shared store, so the store is never behind.
 * The app writes through IndexedDB, so the object-store methods are wrapped once at startup. A wrapped write records its chat and schedules a short flush, which reads that chat's conversation and messages and posts one mutation. Batched: one reply touches a row several times.
 * Remote writes come through ./apply.ts with the raw writers below, so they are not mirrored back.
 */
import { postJson } from './net';
import { deviceId } from './device';

const FLUSH_MS = 40;
const DB_NAME = 'LlamaUi';
const TABLE_CONVERSATIONS = 'conversations';
const TABLE_MESSAGES = 'messages';

const touched = new Set<string>();
/** message rows written since the last flush, sent as-is instead of the whole chat */
const changedMessages = new Map<string, Map<string, unknown>>();
const deleted = new Set<string>();
/** message id -> the chat it belongs to, so a deleted row can still be routed */
const messageOwner = new Map<string, string>();
/** chat -> message ids that were deleted locally (candidates, not yet sent) */
const removedMessages = new Map<string, Set<string>>();
/** Ops that did not reach the panel yet. A delete issued while the panel restarts used to be dropped silently; these are retried on each flush until the panel takes them. */
let pending: StoreOp[] = [];

type StoreOp =
	| { chat: string; kind: 'conversation'; conversation?: Record<string, unknown>; messages?: unknown[] }
	| { chat: string; kind: 'messages-upsert'; conversation?: Record<string, unknown>; messages: unknown[] }
	| { chat: string; kind: 'messages-delete'; ids: string[] }
	| { chat: string; kind: 'delete' };

/** Client-side failures must land where the operator can read them. */
function reportStoreError(where: string, error: unknown): void {
	void postJson('/client-log', {
		device: deviceId(),
		message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
		where
	}).catch(() => null);
}
let timer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

/** The unwrapped IndexedDB writers. Remote rows must not pass the wrapper: a global "applying remote" flag made the app's own writes in that window (a streaming reply) look remote and never get sent. */
const originals: {
	add?: (...args: unknown[]) => IDBRequest;
	delete?: (...args: unknown[]) => IDBRequest;
	put?: (...args: unknown[]) => IDBRequest;
} = {};

export function rawPut(store: IDBObjectStore, value: unknown): IDBRequest {
	return (originals.put ?? (store.put as (...args: unknown[]) => IDBRequest)).call(store, value);
}

export function rawAdd(store: IDBObjectStore, value: unknown): IDBRequest {
	return (originals.add ?? (store.add as (...args: unknown[]) => IDBRequest)).call(store, value);
}

export function rawDelete(store: IDBObjectStore, key: unknown): IDBRequest {
	return (originals.delete ?? (store.delete as (...args: unknown[]) => IDBRequest)).call(store, key);
}

/** Kept for callers that still wrap their writes; the raw writers make it a no-op. */
export async function withRemoteWrites<T>(fn: () => Promise<T>): Promise<T> {
	return fn();
}

/** True while a local edit of this message has not reached the store. A remote copy must not overwrite it. */
export function hasUnsentMessage(id: string): boolean {
	for (const rows of changedMessages.values()) if (rows.has(id)) return true;

	for (const op of pending) {
		if (op.kind !== 'messages-upsert') continue;

		if (op.messages.some((row) => (row as { id?: string })?.id === id)) return true;
	}

	return false;
}

function scheduleFlush(): void {
	if (timer) clearTimeout(timer);

	timer = setTimeout(() => void flush(), FLUSH_MS);
}

function noteWrite(storeName: string, value: unknown): void {
	const row = value as { id?: string; convId?: string } | undefined;

	if (storeName === TABLE_CONVERSATIONS && row?.id) touched.add(row.id);
	else if (storeName === TABLE_MESSAGES && row?.convId) {
		touched.add(row.convId);

		const message = value as { id?: string };

		// Remember where each message lives: the delete call gets only the key, and the row is gone by flush time.
		if (message?.id) {
			messageOwner.set(String(message.id), row.convId);

			// Streaming updates one row dozens of times; re-uploading the whole conversation each time made long chats crawl. Ship just the changed row; the server unions.
			const bucket = changedMessages.get(row.convId) ?? new Map<string, unknown>();

			bucket.set(String(message.id), value);
			changedMessages.set(row.convId, bucket);
		}
	}
	else return;

	scheduleFlush();
}

function noteDelete(storeName: string, key: unknown): void {
	if (storeName === TABLE_CONVERSATIONS) {
		deleted.add(String(key));
		touched.delete(String(key));
		scheduleFlush();

		return;
	}

	// Deleting a single message (/delete) never reached the store because only the conversations table was watched.
	if (storeName === TABLE_MESSAGES) {
		const messageId = String(key);
		const owner = messageOwner.get(messageId);

		if (!owner) return;

		const set = removedMessages.get(owner) ?? new Set<string>();

		set.add(messageId);
		removedMessages.set(owner, set);
		// Do not call touched.delete(owner): the app deletes and recreates a row while streaming, and skipping the re-upload made that delete permanent on the server.
		scheduleFlush();
	}
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME);

		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('cannot open LlamaUi'));
	});
}

function getAllFor(store: IDBObjectStore | IDBIndex, query?: IDBValidKey | IDBKeyRange): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		const request = query ? store.getAll(query) : store.getAll();

		request.onsuccess = () => resolve(request.result as unknown[]);
		request.onerror = () => reject(request.error ?? new Error('read failed'));
	});
}

/** Push one conversation unconditionally. The write-through patch sees only IndexedDB calls it observes; a chat created before the patch loaded, a write that raced the read-back, or a dropped POST leaves the server with a chat row and no messages. Re-sending the open chat once per sync cycle closes that class. */
export async function pushConversation(chat: string): Promise<void> {
	const db = await openDb().catch(() => null);

	if (!db) return;

	try {
		const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readonly');
		const conversation = await new Promise<unknown>((resolve) => {
			const request = tx.objectStore(TABLE_CONVERSATIONS).get(chat);

			request.onsuccess = () => resolve(request.result);
			request.onerror = () => resolve(undefined);
		});

		if (!conversation) return;

		const messages = await getAllFor(
			tx.objectStore(TABLE_MESSAGES).index('convId'),
			IDBKeyRange.only(chat)
		);

		await postJson('/mutations', {
			device: deviceId(),
			ops: [{ chat, conversation, kind: 'conversation', messages }]
		});
	} finally {
		db.close();
	}
}

function takeBuffers(
	chats: Set<string>,
	rowsByChat: Map<string, Map<string, unknown>>
): void {
	for (const chat of touched) chats.add(chat);

	touched.clear();

	for (const [chat, rows] of changedMessages) {
		const bucket = rowsByChat.get(chat) ?? new Map<string, unknown>();

		for (const [id, row] of rows) bucket.set(id, row);

		rowsByChat.set(chat, bucket);
		chats.add(chat);
	}

	changedMessages.clear();
}

function rowExists(db: IDBDatabase, id: string): Promise<boolean> {
	return new Promise((resolve) => {
		const request = db.transaction(TABLE_MESSAGES, 'readonly').objectStore(TABLE_MESSAGES).count(id);

		request.onsuccess = () => resolve((request.result ?? 0) > 0);
		request.onerror = () => resolve(true);
	});
}

/** Push what changed since the last flush. */
async function flush(): Promise<void> {
	const chats = new Set<string>();
	const rowsByChat = new Map<string, Map<string, unknown>>();
	const gone = [...deleted];
	const removals = new Map(removedMessages);

	takeBuffers(chats, rowsByChat);
	deleted.clear();
	removedMessages.clear();

	if (chats.size === 0 && gone.length === 0 && removals.size === 0 && pending.length === 0) return;

	const ops: StoreOp[] = [];

	if (chats.size > 0 || removals.size > 0) {
		// The app deletes and recreates a row inside one turn; reading at once catches the gap between the transactions. Let the IndexedDB queue drain one beat, then take what was written meanwhile as part of this flush.
		await new Promise((resolve) => setTimeout(resolve, 25));
		takeBuffers(chats, rowsByChat);

		const db = await openDb().catch(() => null);

		try {
			for (const chat of chats) {
				if (!db) break;

				// The conversation record (title, currNode, lastModified) travels with the message rows. It used to be dropped when a message changed in the same flush, leaving a nameless shell and a stale currNode.
				const conversation = await new Promise<Record<string, unknown> | undefined>((resolve) => {
					const request = db
						.transaction(TABLE_CONVERSATIONS, 'readonly')
						.objectStore(TABLE_CONVERSATIONS)
						.get(chat);

					request.onsuccess = () => resolve(request.result as Record<string, unknown> | undefined);
					request.onerror = () => resolve(undefined);
				});
				const rows = rowsByChat.get(chat);

				if (rows && rows.size > 0) {
					ops.push({ chat, conversation, kind: 'messages-upsert', messages: [...rows.values()] });
				} else if (conversation) {
					ops.push({ chat, conversation, kind: 'conversation', messages: [] });
				}
			}

			for (const [chat, ids] of removals) {
				const confirmed: string[] = [];

				for (const id of ids) {
					// deleted and recreated within the turn is not a deletion: the row is
					// there again. A row that was edited and then deleted is not.
					if (db && (await rowExists(db, id))) continue;

					confirmed.push(id);
				}

				if (confirmed.length > 0) ops.push({ chat, ids: confirmed, kind: 'messages-delete' });
			}
		} finally {
			db?.close();
		}
	}

	for (const chat of gone) ops.push({ chat, kind: 'delete' });

	pending.push(...ops);

	if (pending.length === 0) return;

	const sending = [...pending];

	try {
		const response = await postJson<{ rev?: number; locked?: boolean; error?: string }>('/mutations', {
			device: deviceId(),
			ops: sending
		});

		if (response.ok) {
			// ops queued while the request was in flight stay queued
			pending = pending.filter((op) => !sending.includes(op));
		} else if (response.status === 409) {
			pending = pending.filter((op) => !sending.includes(op));
			console.warn('[store] write refused (locked elsewhere):', response.data?.error);
		} else {
			reportStoreError('write-through', `HTTP ${response.status}: ${response.data?.error ?? ''}`);
			retryLater();
		}
	} catch (error) {
		// Panel is restarting (every deploy): keep the ops and try again shortly
		// instead of losing the edit or the deletion.
		console.warn('[store] write-through failed, will retry:', error);
		reportStoreError('write-through', error);
		retryLater();
	}
}

let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** One retry chain at a time: the panel comes back in a few seconds. */
function retryLater(): void {
	if (retryTimer) return;

	retryTimer = setTimeout(() => {
		retryTimer = undefined;

		if (pending.length > 0) void flush();
	}, 4000);
}

/** Install the IndexedDB wrappers. Safe to call more than once. */
export function installWriteThrough(): void {
	if (installed) return;

	installed = true;

	const proto = IDBObjectStore.prototype as IDBObjectStore;

	for (const method of ['put', 'add'] as const) {
		const original = proto[method] as (...args: unknown[]) => IDBRequest;

		originals[method] = original;

		(proto as unknown as Record<string, unknown>)[method] = function (
			this: IDBObjectStore,
			...args: unknown[]
		) {
			noteWrite(this.name, args[0]);

			return original.apply(this, args);
		};
	}

	const originalDelete = proto.delete as (...args: unknown[]) => IDBRequest;

	originals.delete = originalDelete;

	/** A row this page never wrote has no known owner. Read it first, in the same transaction and before the delete, or the removal is never sent. */
	const learnOwner = (store: IDBObjectStore, key: unknown) => {
		if (store.name !== TABLE_MESSAGES || typeof key !== 'string' || messageOwner.has(key)) return false;

		const request = store.get(key);

		request.onsuccess = () => {
			const row = request.result as { convId?: string } | undefined;

			if (!row?.convId) return;

			messageOwner.set(key, row.convId);
			noteDelete(store.name, key);
		};

		return true;
	};

	(proto as unknown as Record<string, unknown>).delete = function (
		this: IDBObjectStore,
		...args: unknown[]
	) {
		if (!learnOwner(this, args[0])) noteDelete(this.name, args[0]);

		return originalDelete.apply(this, args);
	};
}
