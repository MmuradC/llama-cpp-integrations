/** Which file `/undo` restores: the one the model edited last in this chat. Reads the assistant messages' stored tool calls (a JSON string) and returns the `path` of the newest write_file or edit_file call. Pure. */

export interface UndoMessage {
	role: string;
	toolCalls?: string | { function?: { arguments?: string; name?: string } }[] | null;
}

const EDIT_TOOLS = new Set(['write_file', 'edit_file']);

function callsOf(message: UndoMessage): { function?: { arguments?: string; name?: string } }[] {
	const raw = message.toolCalls;

	if (!raw) return [];

	if (Array.isArray(raw)) return raw;

	try {
		const parsed = JSON.parse(raw);

		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

/** All distinct edited paths, newest first. */
export function editedPaths(messages: readonly UndoMessage[]): string[] {
	const seen: string[] = [];

	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role !== 'assistant') continue;

		const calls = callsOf(messages[i]);

		for (let j = calls.length - 1; j >= 0; j--) {
			const fn = calls[j].function;

			if (!fn?.name || !EDIT_TOOLS.has(fn.name)) continue;

			try {
				const path = JSON.parse(fn.arguments ?? '{}').path;

				if (typeof path === 'string' && path && !seen.includes(path)) seen.push(path);
			} catch {
				/* a half-streamed call has no usable arguments */
			}
		}
	}

	return seen;
}

export function lastEditedPath(messages: readonly UndoMessage[]): string | null {
	return editedPaths(messages)[0] ?? null;
}
