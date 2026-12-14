/**
 * Storage for group settings: its own IndexedDB database, separate from the app's `LlamaUi` (declared and migrated inside llama.cpp, so tables there would be an in-tree edit that an upstream bump could migrate or drop).
 * Plain promisified IndexedDB, no Dexie: the panel must not depend on a package the app happens to install (a bare specifier would not resolve, see RightBar.svelte), and three small stores need no ORM.
 */

import type { Assignment, MemoryProposal, Project } from './types';

export const PANEL_DB_NAME = 'LlamaPanelProjects';
export const PANEL_DB_VERSION = 1;

export const STORE_PROJECTS = 'projects';
export const STORE_ASSIGNMENTS = 'assignments';
export const STORE_PROPOSALS = 'proposals';

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(PANEL_DB_NAME, PANEL_DB_VERSION);

		request.onupgradeneeded = () => {
			const db = request.result;

			if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
				db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
			}

			if (!db.objectStoreNames.contains(STORE_ASSIGNMENTS)) {
				db.createObjectStore(STORE_ASSIGNMENTS, { keyPath: 'convId' });
			}

			if (!db.objectStoreNames.contains(STORE_PROPOSALS)) {
				db.createObjectStore(STORE_PROPOSALS, { keyPath: 'id' });
			}
		};

		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('Failed to open panel database'));
	});
}

function run<T>(
	store: string,
	mode: IDBTransactionMode,
	work: (objectStore: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				const tx = db.transaction(store, mode);
				const request = work(tx.objectStore(store));

				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));

				tx.oncomplete = () => db.close();
				tx.onabort = () => {
					db.close();
					reject(tx.error ?? new Error('IndexedDB transaction aborted'));
				};
			})
	);
}

type LocalWrite = (store: string, id: string, value: Record<string, unknown> | null) => void;

let localWrite: LocalWrite = () => {};

/** Be told about every write made on this device (see sync.ts). */
export function onLocalWrite(listener: LocalWrite): void {
	localWrite = listener;
}

const KEY_FIELD: Record<string, string> = {
	[STORE_ASSIGNMENTS]: 'convId',
	[STORE_PROJECTS]: 'id',
	[STORE_PROPOSALS]: 'id'
};

/** Writes that came from another device: stored, and not sent back. */
export const remoteDb = {
	/** Returns false for a store this version does not have. */
	async apply(store: string, id: string, value: Record<string, unknown> | null): Promise<boolean> {
		if (!(store in KEY_FIELD)) return false;

		await run(store, 'readwrite', (s) =>
			value ? (s.put(value) as IDBRequest<unknown>) : (s.delete(id) as IDBRequest<unknown>)
		);

		return true;
	}
};

export const panelDb = {
	getAll<T>(store: string): Promise<T[]> {
		return run<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
	},
	async put<T>(store: string, value: T): Promise<IDBValidKey> {
		// a plain copy: reactive proxies cannot be stored or serialised reliably
		const plain = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
		const key = await run<IDBValidKey>(store, 'readwrite', (s) => s.put(plain));

		localWrite(store, String(plain[KEY_FIELD[store]]), plain);

		return key;
	},
	async delete(store: string, key: string): Promise<undefined> {
		await run<undefined>(store, 'readwrite', (s) => s.delete(key) as IDBRequest<undefined>);
		localWrite(store, key, null);

		return undefined;
	},
	clear(store: string): Promise<undefined> {
		return run<undefined>(store, 'readwrite', (s) => s.clear() as IDBRequest<undefined>);
	}
};

/** Load everything the store needs in one go. */
export async function loadAll(): Promise<{
	assignments: Assignment[];
	projects: Project[];
	proposals: MemoryProposal[];
}> {
	const [projects, assignments, proposals] = await Promise.all([
		panelDb.getAll<Project>(STORE_PROJECTS),
		panelDb.getAll<Assignment>(STORE_ASSIGNMENTS),
		panelDb.getAll<MemoryProposal>(STORE_PROPOSALS)
	]);

	return { assignments, projects, proposals };
}
