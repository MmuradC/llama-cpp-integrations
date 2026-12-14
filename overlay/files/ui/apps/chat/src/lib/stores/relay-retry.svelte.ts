/** Retry progress of a remote-model request. Nothing reaches the browser while the backend is still connecting to a provider, so progress comes over a side channel: the request carries a `panel_request_id` and, until its response arrives, the panel is asked how far it is. An absent panel or a local model reports nothing. */
import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';
import { SvelteMap } from 'svelte/reactivity';

const API = `${PANEL_ORIGIN}/api/relay`;
const POLL_MS = 1500;
const POLL_TIMEOUT_MS = 4000;

export interface RelayRetry {
	/** Which retry is under way, 1-based. */
	attempt: number;
	max: number;
	provider: string;
	/** Name of the failure that caused it, e.g. `ConnectTimeout`. */
	reason: string;
}

export interface RelayWatch {
	/** Put into the request body as `panel_request_id`. */
	requestId: string;
	/** The response (or a failure) arrived: stop asking. */
	stop: () => void;
}

class RelayRetryStore {
	private states = new SvelteMap<string, RelayRetry>();

	get(conversationId: string): RelayRetry | null {
		return this.states.get(conversationId) ?? null;
	}

	watch(conversationId: string, signal?: AbortSignal): RelayWatch {
		// not crypto.randomUUID: the UI is also served over plain HTTP, where it is absent
		const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let shown: RelayRetry | null = null;

		const clear = () => {
			// a newer request of this chat may own the entry by now
			if (shown && this.states.get(conversationId) === shown) {
				this.states.delete(conversationId);
			}

			shown = null;
		};

		const poll = async () => {
			try {
				const response = await fetch(`${API}/status?id=${requestId}`, {
					signal: AbortSignal.timeout(POLL_TIMEOUT_MS)
				});
				const data = (await response.json()) as RelayRetry & { retrying?: boolean };

				if (stopped) return;

				if (data.retrying) {
					const { attempt, max, provider, reason } = data;

					shown = { attempt, max, provider, reason };
					this.states.set(conversationId, shown);
					// the map hands back what it stores, so compare against that
					shown = this.states.get(conversationId) ?? null;
				} else {
					clear();
				}
			} catch {
				// no news is not an error: keep whatever is on screen
			}

			if (!stopped) timer = setTimeout(poll, POLL_MS);
		};

		// Stop in the UI aborts the browser's request, which the proxies in between
		// do not always pass on, so the panel is told directly.
		const onAbort = () => {
			void fetch(`${API}/cancel?id=${requestId}`, { method: 'POST' }).catch(() => {});
		};

		signal?.addEventListener('abort', onAbort, { once: true });
		timer = setTimeout(poll, POLL_MS);

		return {
			requestId,
			stop: () => {
				stopped = true;

				if (timer) clearTimeout(timer);

				signal?.removeEventListener('abort', onAbort);
				clear();
			}
		};
	}
}

export const relayRetryStore = new RelayRetryStore();
