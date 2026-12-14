/** MemoryService: client for the panel backend's persistent notes (memory_store.py). The index is fetched when a chat request is built and cached briefly, so a long conversation asks the panel once, not per turn. A panel that is down must never break chatting: reads degrade to "no memory" and writes report a clear error to the model. */
import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';

const API = `${PANEL_ORIGIN}/api/memory`;
const TIMEOUT_MS = 4000;
const INDEX_TTL_MS = 20_000;

export interface MemorySummary {
	description: string;
	name: string;
	type: string;
	updated: number;
}

let cachedIndex: { at: number; text: string } | null = null;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		...init,
		headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };

	if (!response.ok) throw new Error(data.error ?? `memory request failed (HTTP ${response.status})`);

	return data;
}

export class MemoryService {
	static invalidate(): void {
		cachedIndex = null;
	}

	/** The index text for the system prompt; empty when there is none or the panel is away. */
	static async getIndexText(now: number = Date.now()): Promise<string> {
		if (cachedIndex && now - cachedIndex.at < INDEX_TTL_MS) return cachedIndex.text;

		try {
			const data = await request<{ index: string }>('');

			cachedIndex = { at: now, text: data.index ?? '' };

			return cachedIndex.text;
		} catch {
			return cachedIndex?.text ?? '';
		}
	}

	static async list(): Promise<MemorySummary[]> {
		return (await request<{ memories: MemorySummary[] }>('')).memories;
	}

	static async read(name: string): Promise<{ body: string; description: string; type: string }> {
		return request(`/${encodeURIComponent(name)}`);
	}

	static async save(note: {
		body: string;
		description: string;
		name: string;
		type: string;
	}): Promise<{ created: boolean; name: string }> {
		const result = await request<{ created: boolean; name: string }>('', {
			body: JSON.stringify(note),
			method: 'POST'
		});

		MemoryService.invalidate();

		return result;
	}

	static async forget(name: string): Promise<{ name: string }> {
		const result = await request<{ name: string }>(`/${encodeURIComponent(name)}`, {
			method: 'DELETE'
		});

		MemoryService.invalidate();

		return result;
	}
}
