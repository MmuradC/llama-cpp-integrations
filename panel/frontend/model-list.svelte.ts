// Shared list-page plumbing: localStorage favourites, a query filter, a copied-id confirmation and an error surface, as in the provider pages (NimPage, OpenCodePage, OpenRouterPage).
// Not a component: the tables have different columns, and one markup shape for all made the local table read like a catalogue row.

import { copyText } from './clipboard';
import { PANEL_ORIGIN } from './panel-origin';

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** GET a panel endpoint and unwrap `{ok, ...}` into a discriminated result. */
export async function panelGet<T>(path: string, timeoutMs = 20000): Promise<ApiResult<T>> {
	try {
		const res = await fetch(`${PANEL_ORIGIN}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
		const body = await res.json().catch(() => null);
		if (!res.ok || !body || body.ok === false) {
			return { ok: false, error: (body && body.error) || `HTTP ${res.status}` };
		}
		return { ok: true, data: body as T };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** POST a JSON body to a panel endpoint, same unwrapping as panelGet. */
export async function panelPost<T>(path: string, payload: unknown, timeoutMs = 60000): Promise<ApiResult<T>> {
	try {
		const res = await fetch(`${PANEL_ORIGIN}${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(timeoutMs)
		});
		const body = await res.json().catch(() => null);
		if (!res.ok || !body || body.ok === false) {
			return { ok: false, error: (body && body.error) || `HTTP ${res.status}` };
		}
		return { ok: true, data: body as T };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Favourites backed by localStorage, keyed per page. */
export function favourites(key: string) {
	let ids = $state<Set<string>>(new Set());

	try {
		const raw = localStorage.getItem(key);
		ids = new Set(raw ? JSON.parse(raw) : []);
	} catch {
		ids = new Set();
	}

	return {
		get ids() {
			return ids;
		},
		has(id: string) {
			return ids.has(id);
		},
		toggle(id: string, e?: Event) {
			e?.stopPropagation();
			const next = new Set(ids);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			ids = next;
			localStorage.setItem(key, JSON.stringify([...next]));
		}
	};
}

/** Copy-to-clipboard with a transient "Copied!" id, as the provider pages do. */
export function copier() {
	let copiedId = $state('');
	let timer: ReturnType<typeof setTimeout> | undefined;

	return {
		get copiedId() {
			return copiedId;
		},
		async copy(id: string) {
			await copyText(id);
			copiedId = id;
			clearTimeout(timer);
			timer = setTimeout(() => (copiedId = ''), 1500);
		}
	};
}

/** "1.4 GB" / "812 MB" from a byte count. */
export function formatBytes(bytes: number | null | undefined): string {
	if (!bytes || bytes < 0) return '-';
	const gb = bytes / 1e9;
	if (gb >= 1) return `${gb.toFixed(1)} GB`;
	return `${Math.round(bytes / 1e6)} MB`;
}
