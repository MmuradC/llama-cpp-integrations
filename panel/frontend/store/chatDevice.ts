/**
 * Which machine does this chat's paths belong to?
 * A working directory exists on one machine, so a chat remembers it. It is a plain field on the conversation row (`toolDevice`, ignored by the app, mirrored by the write-through layer).
 * It is a label: tools still run on the panel host. It makes the cwd message say where the path lives.
 */
import { getJson, postJson } from './net';

const DB_NAME = 'LlamaUi';
const TABLE_CONVERSATIONS = 'conversations';
const TABLE_MESSAGES = 'messages';
const CWD_PREFIX = 'Set working directory to ';

type ConversationRow = { id: string; cwd?: string | null; toolDevice?: string | null } & Record<string, unknown>;

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME);

		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('cannot open LlamaUi'));
	});
}

/** A device picked before the chat exists. The chip hands it to the chat once one is open, so picking a folder on another machine keeps the machine. */
let pendingDevice: string | null = null;
const pendingListeners = new Set<(device: string | null) => void>();

export function setPendingChatDevice(device: string | null): void {
	pendingDevice = device;
	for (const listener of pendingListeners) listener(device);
}

export function getPendingChatDevice(): string | null {
	return pendingDevice;
}

/** Be told when the pick for a not yet created chat changes; returns the way to stop. */
export function onPendingChatDevice(listener: (device: string | null) => void): () => void {
	pendingListeners.add(listener);

	return () => pendingListeners.delete(listener);
}

export function takePendingChatDevice(): string | null {
	const device = pendingDevice;

	pendingDevice = null;

	return device;
}

/** Which machine this chat's paths belong to. The panel's map is the authority, not the conversation row: the app rewrites that row whole on save and deleted `toolDevice` within a second. The row is still written for viewers. */
export async function getChatDevice(chatId: string): Promise<string | null> {
	const remote = await getJson<{ device?: string | null }>(`/chat-device?chat=${encodeURIComponent(chatId)}`);

	if (remote && 'device' in remote) return remote.device ?? null;

	const db = await openDb();

	try {
		return await new Promise<string | null>((resolve) => {
			const request = db.transaction(TABLE_CONVERSATIONS, 'readonly').objectStore(TABLE_CONVERSATIONS).get(chatId);

			request.onsuccess = () => resolve(((request.result as ConversationRow | undefined)?.toolDevice) ?? null);
			request.onerror = () => resolve(null);
		});
	} finally {
		db.close();
	}
}

/** Store the device for a chat and update the transcript: rewrite the suffix of the "Set working directory to ..." message, or add one if the chat has a cwd but no such line. */
export async function setChatDevice(chatId: string, device: string): Promise<void> {
	// Panel-owned map first: that one cannot be overwritten by the app.
	await postJson('/chat-device', { chat: chatId, device });

	const db = await openDb();

	try {
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction([TABLE_CONVERSATIONS, TABLE_MESSAGES], 'readwrite');
			const conversations = tx.objectStore(TABLE_CONVERSATIONS);
			const messages = tx.objectStore(TABLE_MESSAGES);

			tx.oncomplete = () => resolve();
			tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('write failed'));

			const getConversation = conversations.get(chatId);

			getConversation.onsuccess = () => {
				const row = getConversation.result as ConversationRow | undefined;

				if (!row) return;

				conversations.put({ ...row, toolDevice: device });

				const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : '';
				const list = messages.index('convId').getAll(IDBKeyRange.only(chatId));

				list.onsuccess = () => {
					const rows = (list.result ?? []) as ({ id: string; content?: string } & Record<string, unknown>)[];
					const existing = rows.find((message) => String(message.content ?? '').startsWith(CWD_PREFIX));

					if (existing) {
						const base = String(existing.content).replace(/\s*\(on .*\)$/, '');

						messages.put({ ...existing, content: `${base} (on ${device})` });

						return;
					}

					if (!cwd) return;

					// No cwd line yet but the chat has a directory: add one so the
					// device is visible where the user expects it.
					messages.put({
						children: [],
						content: `${CWD_PREFIX}${cwd} (on ${device})`,
						convId: chatId,
						id: `cwd-device-${chatId}-${Date.now()}`,
						parent: null,
						role: 'user',
						timestamp: Date.now(),
						type: 'text'
					});
				};
			};
		});
	} finally {
		db.close();
	}
}

/** The + menu asks the composer to open the device picker (the chip is hidden until a device is set). */
export const OPEN_DEVICE_PICKER_EVENT = 'panel-open-device-picker';

export function openDevicePicker(): void {
	window.dispatchEvent(new Event(OPEN_DEVICE_PICKER_EVENT));
}
