/**
 * The chat lock: one writer per conversation, everyone else reads.
 * The store is the truth and has no merge, so two devices typing into one chat would interleave a message tree. Taking the lock from another device is explicit ("Take over"), never a side effect of typing.
 */
import { deviceId } from './device';
import { postJson } from './net';

class LockStore {
	/** Chat this tab currently holds or is locked out of. */
	chatId = $state<string | null>(null);
	/** Device holding the lock, when it is not this one. */
	heldBy = $state<string | null>(null);
	/** True while this tab may write to `chatId`. */
	isMine = $state(true);

	get readOnly(): boolean {
		return !this.isMine;
	}

	/** Ask for the lock on the chat being opened; releases the previous one. */
	async enter(chatId: string | null): Promise<void> {
		if (this.chatId === chatId) return;

		const previous = this.chatId;

		this.chatId = chatId;

		if (previous) void this.release(previous);

		if (!chatId) {
			this.heldBy = null;
			this.isMine = true;

			return;
		}

		let data: { held_by?: string; locked?: boolean } | undefined;

		try {
			({ data } = await postJson<{ held_by?: string; locked?: boolean }>('/lock', {
				chat: chatId,
				device: deviceId()
			}));
		} catch (error) {
			// The panel is unreachable, so no other device can hold the lock through it: stay writable and forget the claim, so the next heartbeat asks again.
			console.warn('[store] lock request failed (will retry):', error);

			if (this.chatId === chatId) {
				this.chatId = null;
				this.heldBy = null;
				this.isMine = true;
			}

			return;
		}

		if (this.chatId !== chatId) return; // another chat was entered meanwhile

		this.heldBy = data?.locked ? (data.held_by ?? null) : null;
		this.isMine = !data?.locked;
	}

	/** Take the lock from whoever holds it, and tell them. */
	async steal(): Promise<void> {
		if (!this.chatId) return;

		try {
			await postJson('/lock', { chat: this.chatId, device: deviceId(), force: true });
		} catch (error) {
			// keep the read-only state: the other device was not told
			console.warn('[store] taking the lock failed:', error);

			return;
		}

		this.heldBy = null;
		this.isMine = true;
	}

	async release(chatId: string): Promise<void> {
		await postJson('/unlock', { chat: chatId, device: deviceId() }).catch(() => null);

		if (this.chatId === chatId) this.heldBy = null;
	}

	/** Another device took the lock: this tab goes read-only. */
	noteRemoteHolder(chatId: string, holder: string | null): void {
		if (chatId !== this.chatId) return;

		const mine = holder === null || holder === deviceId();

		this.isMine = mine;
		this.heldBy = mine ? null : holder;
	}
}

export const lockStore = new LockStore();
