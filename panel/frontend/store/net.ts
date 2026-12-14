/** HTTP + SSE client for the shared store. EventSource, not a poll: another device's write should appear at once, and the browser reconnects after a panel restart. */
import { PANEL_ORIGIN } from '../panel-origin';
import { withPanelToken } from '../panel-token';

export const STORE_API = `${PANEL_ORIGIN}/api/store`;

export type StoreEvent =
	| { type: 'mutation'; chats: string[]; rev: number }
	| { type: 'lock'; chat: string; holder: string | null }
	| { type: 'devices' };

export async function postJson<T>(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T }> {
	const res = await fetch(`${STORE_API}${path}`, {
		body: JSON.stringify(body),
		headers: { 'Content-Type': 'application/json' },
		method: 'POST',
		signal: AbortSignal.timeout(20_000)
	});
	const data = (await res.json().catch(() => ({}))) as T;

	return { data, ok: res.ok, status: res.status };
}

export async function getJson<T>(path: string): Promise<T> {
	// Failures must be visible. A snapshot that timed out (100 MB, 20 s) used to look like "no changes", so the device kept rev=0 and never synced, with no log line.
	const res = await fetch(`${STORE_API}${path}`, { signal: AbortSignal.timeout(60_000) });

	if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);

	return (await res.json()) as T;
}

/** Subscribe to the live feed; returns an unsubscribe function. EventSource retries after ~3 s; reconnecting after 0.8 s keeps the feed live without hammering a panel that is down. */
export function connectEvents(onEvent: (event: StoreEvent) => void): () => void {
	let source: EventSource | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let closed = false;

	const open = (): void => {
		source = new EventSource(withPanelToken(`${STORE_API}/events`));

		source.onmessage = (message) => {
			try {
				const event = JSON.parse(message.data) as StoreEvent;

				if (event && typeof event === 'object' && 'type' in event) onEvent(event);
			} catch {
				// a malformed frame is not worth tearing the stream down for
			}
		};

		source.onerror = () => {
			if (closed) return;

			source?.close();
			retry = setTimeout(open, 800);
		};
	};

	open();

	return () => {
		closed = true;
		if (retry) clearTimeout(retry);
		source?.close();
	};
}
