/**
 * The merge rules, as pure functions. Extracted from archive.ts because these decisions broke twice (a destructive replace, then dangling parents) and a pure function can be reasoned about and tested without a browser.
 *   1. a conversation row is replaced only when the incoming copy is newer (last write wins per conversation);
 *   2. a message is inserted only if it does not exist locally (messages are append-only; a local edit is never rolled back);
 *   3. a message is skipped when its parent chain does not resolve to something local or in the same batch (that caused "Parent message <id> not found").
 */
export type MergeMessage = { id: string; parent?: string | null } & Record<string, unknown>;

/** True when the incoming conversation should replace the local row. */
export function incomingWins(localLastModified: number | undefined, incomingLastModified: number | undefined): boolean {
	const incoming = Number(incomingLastModified ?? 0);

	if (localLastModified === undefined) return true;

	return incoming > Number(localLastModified ?? 0);
}

/** Split messages into insertable and not (parent missing). One pass builds the lookup table, one walks each chain: O(n*depth), not the O(n^2) of `messages.find()` per ancestor on a 1,600-message conversation. */
export function reachableMessages(
	messages: MergeMessage[],
	existingIds: ReadonlySet<string>
): { insertable: MergeMessage[]; skipped: number } {
	const byId = new Map(messages.map((message) => [message.id, message]));
	const settled = new Map<string, boolean>();
	const insertable: MergeMessage[] = [];

	const resolves = (message: MergeMessage): boolean => {
		const chain: MergeMessage[] = [];
		let current: MergeMessage | undefined = message;

		for (;;) {
			if (!current) break;

			const cached = settled.get(current.id);

			if (cached !== undefined) {
				for (const link of chain) settled.set(link.id, cached);

				return cached;
			}

			if (current !== message && existingIds.has(current.id)) {
				for (const link of chain) settled.set(link.id, true);

				return true;
			}

			chain.push(current);

			const parentId = current.parent ?? null;

			if (!parentId) {
				for (const link of chain) settled.set(link.id, true);

				return true;
			}

			if (existingIds.has(parentId)) {
				for (const link of chain) settled.set(link.id, true);

				return true;
			}

			const next = byId.get(parentId);

			if (!next || chain.some((link) => link.id === next.id)) {
				// unknown parent, or a cycle in a damaged copy
				for (const link of chain) settled.set(link.id, false);

				return false;
			}

			current = next;
		}

		return true;
	};

	for (const message of messages) {
		if (resolves(message)) insertable.push(message);
	}

	return { insertable, skipped: messages.length - insertable.length };
}

/** Group items into requests bounded by both a byte budget and an item count. One oversized item gets its own batch, so a 37 MB conversation travels instead of deadlocking. */
export function planBatches<T>(
	items: T[],
	estimate: (item: T) => number,
	maxBytes: number,
	maxCount: number
): T[][] {
	const batches: T[][] = [];
	let current: T[] = [];
	let used = 0;

	for (const item of items) {
		const size = estimate(item);

		if (current.length > 0 && (used + size > maxBytes || current.length >= maxCount)) {
			batches.push(current);
			current = [];
			used = 0;
		}

		current.push(item);
		used += size;
	}

	if (current.length > 0) batches.push(current);

	return batches;
}
