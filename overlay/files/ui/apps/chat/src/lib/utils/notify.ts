/** What deserves a notification, worked out from two snapshots of one chat. Pure: the watcher in panel/frontend/notifications reads the stores and shows them. */

export type NotifyKind = 'finished' | 'question' | 'approval' | 'paused';

export interface ChatRunState {
	running: boolean;
	/** An `ask_user` question waiting for an answer. */
	question?: string;
	/** The tool waiting for approval. */
	approval?: string;
	/** The tool-turn limit was reached and the flow waits for a decision. */
	paused?: boolean;
}

export interface NotifyEvent {
	detail?: string;
	kind: NotifyKind;
}

const DETAIL_MAX_CHARS = 140;

export function isWaiting(state: ChatRunState): boolean {
	return Boolean(state.question || state.approval || state.paused);
}

/** What newly started waiting for the user between the two snapshots. */
export function waitingEvents(
	previous: ChatRunState | undefined,
	next: ChatRunState
): NotifyEvent[] {
	const events: NotifyEvent[] = [];

	if (next.question && next.question !== previous?.question) {
		events.push({ detail: next.question, kind: 'question' });
	}

	if (next.approval && next.approval !== previous?.approval) {
		events.push({ detail: next.approval, kind: 'approval' });
	}

	if (next.paused && !previous?.paused) events.push({ kind: 'paused' });

	return events;
}

/** True when a run that was going has stopped and is not waiting for anything. */
export function justFinished(previous: ChatRunState | undefined, next: ChatRunState): boolean {
	return Boolean(previous?.running) && !next.running && !isWaiting(next);
}

export function notifyText(event: NotifyEvent): string {
	const detail = (event.detail ?? '').replace(/\s+/g, ' ').trim();
	const short =
		detail.length > DETAIL_MAX_CHARS ? `${detail.slice(0, DETAIL_MAX_CHARS - 3)}...` : detail;

	switch (event.kind) {
		case 'question':
			return short ? `Question: ${short}` : 'A question is waiting for you.';
		case 'approval':
			return short ? `Approval needed: ${short}` : 'An approval is waiting for you.';
		case 'paused':
			return 'Paused at the turn limit. Continue?';
		default:
			return 'The reply is ready.';
	}
}

/** Nobody needs telling about the chat they are looking at. */
export function userIsAway(
	view: { activeChatId: string | null; focused: boolean; hidden: boolean },
	chatId: string
): boolean {
	return view.hidden || !view.focused || view.activeChatId !== chatId;
}
