/**
 * Tool profiles for `/tools`. A conversation can switch off groups of tools (a list of disabled tool keys plus disabled categories). This turns a profile name into that policy and describes what is left on, with a rough token cost: tool definitions ride in every request, and 181 of them (~186k characters) is most of a small context window.
 * Pure: plain entries in, plain data out, so the rules are testable without the stores.
 */

/** The subset of a tool entry this module needs. */
export interface ProfileEntry {
	/** `server`, `browser`, `mcp` or `custom` */
	source: string;
	key: string;
	name: string;
	serverId?: string;
	serverName?: string;
	/** characters of the JSON tool definition */
	chars: number;
}

export interface ToolPolicy {
	disabledTools: string[];
	disabledToolCategories: string[];
}

export const PROFILES = ['full', 'core', 'chat', 'off'] as const;
export type ProfileName = (typeof PROFILES)[number];

export const PROFILE_HELP: Record<ProfileName, string> = {
	chat: 'only the panel tools (memory, questions, undo) and the browser tools',
	core: 'built-in file and shell tools plus the panel tools; no MCP servers',
	full: 'everything the server and your MCP servers offer',
	off: 'no tools at all'
};

/** Cheap token estimate for JSON tool schemas (about 3.5 characters per token). */
export const CHARS_PER_TOKEN = 3.5;

export const tokensOf = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

/** The MCP group key used by the app to switch a whole server off. */
export const mcpServerKey = (serverId: string): string => `mcp:${serverId}`;

export function planProfile(profile: ProfileName): ToolPolicy {
	switch (profile) {
		case 'full':
			return { disabledToolCategories: [], disabledTools: [] };
		case 'core':
			return { disabledToolCategories: ['mcp', 'custom'], disabledTools: [] };
		case 'chat':
			return { disabledToolCategories: ['server', 'mcp', 'custom'], disabledTools: [] };
		case 'off':
			return { disabledToolCategories: ['server', 'browser', 'mcp', 'custom', 'panel'], disabledTools: [] };
	}
}

/** `core` plus only the named MCP servers (by id or display name, case-insensitive prefix). Returns an error naming what did not match. */
export function planServers(
	wanted: string[],
	servers: { id: string; name: string }[]
): ToolPolicy | { error: string } {
	const picked = new Set<string>();
	const unknown: string[] = [];

	for (const word of wanted.map((w) => w.trim().toLowerCase()).filter(Boolean)) {
		const hits = servers.filter(
			(server) => server.id.toLowerCase().startsWith(word) || server.name.toLowerCase().startsWith(word)
		);

		if (hits.length === 0) unknown.push(word);

		for (const hit of hits) picked.add(hit.id);
	}

	if (unknown.length > 0) {
		return { error: `No MCP server matches: ${unknown.join(', ')}` };
	}

	return {
		disabledToolCategories: ['custom'],
		disabledTools: servers.filter((server) => !picked.has(server.id)).map((server) => mcpServerKey(server.id))
	};
}

export function isProfileName(word: string): word is ProfileName {
	return (PROFILES as readonly string[]).includes(word);
}

/** Is this entry on under a policy? (own key, MCP server key and category all on) */
export function isEnabled(entry: ProfileEntry, policy: ToolPolicy): boolean {
	if (policy.disabledToolCategories.includes(entry.source)) return false;
	if (policy.disabledTools.includes(entry.key)) return false;

	return !(entry.serverId && policy.disabledTools.includes(mcpServerKey(entry.serverId)));
}

export interface ToolSummary {
	count: number;
	tokens: number;
	/** per source, e.g. `server 7 - browser 9 - mcp 112` */
	bySource: Record<string, number>;
	/** the biggest MCP servers by tool-definition size */
	heaviest: { name: string; count: number; tokens: number }[];
}

export function summarize(entries: ProfileEntry[], policy: ToolPolicy): ToolSummary {
	const bySource: Record<string, number> = {};
	const servers = new Map<string, { chars: number; count: number }>();
	let chars = 0;
	let count = 0;

	for (const entry of entries) {
		if (!isEnabled(entry, policy)) continue;

		count++;
		chars += entry.chars;
		bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;

		if (entry.source === 'mcp') {
			const label = entry.serverName ?? entry.serverId ?? 'mcp';
			const slot = servers.get(label) ?? { chars: 0, count: 0 };

			slot.chars += entry.chars;
			slot.count++;
			servers.set(label, slot);
		}
	}

	const heaviest = [...servers.entries()]
		.map(([name, slot]) => ({ count: slot.count, name, tokens: tokensOf(slot.chars) }))
		.sort((a, b) => b.tokens - a.tokens)
		.slice(0, 3);

	return { bySource, count, heaviest, tokens: tokensOf(chars) };
}

export function formatSummary(summary: ToolSummary): string {
	const parts = Object.entries(summary.bySource).map(([source, n]) => `${source} ${n}`);
	const head = `${summary.count} tools on (${parts.join(' - ') || 'none'}), about ${summary.tokens.toLocaleString('en-US')} tokens per request.`;

	if (summary.heaviest.length === 0) return head;

	return `${head} Heaviest MCP: ${summary.heaviest
		.map((h) => `${h.name} (${h.count} tools, ~${h.tokens.toLocaleString('en-US')} tokens)`)
		.join(', ')}.`;
}
