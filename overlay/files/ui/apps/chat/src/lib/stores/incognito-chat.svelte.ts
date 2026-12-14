/**
 * Incognito chats: the persistence interceptor. It lives in the app tree (this store plus guards in DatabaseService) because only there can persistence be intercepted where it happens. The panel's `/incognito` command and button share one entry point (panel/frontend/incognito.ts).
 *   - A flagged conversation is never written to IndexedDB: not the row, not its messages, not updates.
 *   - The active id list is in memory only, so leaving, closing the tab or reloading forgets everything with no deletion pass.
 *   - `requestNext` is a one-shot flag consumed by DatabaseService.createConversation when the next conversation is created.
 * Every guard returns early for normal chats, so a normal session pays one set-membership check per write.
 */
class IncognitoChatStore {
	#requestNextFlag = $state(false);
	#activeIds = $state<string[]>([]);

	/** Arms the flag: the next conversation created through DatabaseService.createConversation will be incognito. */
	requestNext(): void {
		this.#requestNextFlag = true;
	}

	/** Drops an armed request not yet used (the user changed their mind before sending). The app also calls it when another conversation is opened first, so a stale request cannot make that chat incognito. */
	cancelPending(): void {
		this.#requestNextFlag = false;
	}

	/** True while a request is armed and the next chat will be incognito. */
	get pending(): boolean {
		return this.#requestNextFlag;
	}

	/** Consumes the armed flag. Returns true once after a requestNext call; DatabaseService.createConversation uses it to decide whether to skip persistence. */
	consumePendingNext(): boolean {
		if (!this.#requestNextFlag) return false;

		this.#requestNextFlag = false;

		return true;
	}

	/** Marks a conversation id as incognito (in-memory only). */
	track(id: string): void {
		if (this.#activeIds.includes(id)) return;

		this.#activeIds.push(id);
	}

	/** Forgets a conversation id (after an explicit delete, optional). */
	untrack(id: string): void {
		this.#activeIds = this.#activeIds.filter((active) => active !== id);
	}

	/** True when the conversation id belongs to an incognito chat. */
	isActive(id: string | undefined | null): boolean {
		if (!id) return false;

		return this.#activeIds.includes(id);
	}

	/** Write guard for message/conversation bodies. True when the write must be skipped because its conversation is incognito. */
	skipConversation(convId: string | undefined | null): boolean {
		return this.isActive(convId);
	}

	/** Number of incognito chats currently open (RightBar badge). */
	get activeCount(): number {
		return this.#activeIds.length;
	}
}

export const incognitoChatStore = new IncognitoChatStore();
