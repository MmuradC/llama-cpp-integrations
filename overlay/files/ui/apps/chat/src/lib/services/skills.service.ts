/**
 * SkillsService: client for the panel backend's skill directory (skills_store.py). A skill is a `SKILL.md` with a name and a one-line description; only that line reaches the system prompt, and the body arrives when the model calls `skill_read`, so a folder of long procedures costs a few dozen tokens per turn.
 * Same contract as MemoryService: a panel that is down must never break chatting; a failed read degrades to "no skills".
 */
import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';

const API = `${PANEL_ORIGIN}/api/skills`;
const TIMEOUT_MS = 4000;
const INDEX_TTL_MS = 20_000;

export interface SkillSummary {
	bytes: number;
	description: string;
	dir: string;
	name: string;
	path: string;
	root: string;
}

let cachedIndex: { at: number; text: string } | null = null;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		...init,
		headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };

	if (!response.ok) throw new Error(data.error ?? `skills request failed (HTTP ${response.status})`);

	return data;
}

export class SkillsService {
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

	static async list(): Promise<{ dirs: string[]; skills: SkillSummary[] }> {
		const data = await request<{ dirs?: string[]; skills?: SkillSummary[] }>('');

		return { dirs: data.dirs ?? [], skills: data.skills ?? [] };
	}

	static async read(name: string): Promise<{ body: string; description: string; dir: string }> {
		return request(`/${encodeURIComponent(name)}`);
	}
}
