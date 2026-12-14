/** What a conversation's tools are doing, for the work section: one row per tool call, newest first. Read from the saved messages alone (assistant messages carry the calls, tool messages the results), so the loop needs no extra bookkeeping. */
import type { DatabaseMessage } from '#lib/types/index.ts';

export type ChatWorkStatus = 'running' | 'waiting' | 'done' | 'error' | 'interrupted' | 'denied' | 'unknown';

export interface ChatWorkRow {
	/** The model's tool call id. */
	id: string;
	/** The assistant message that made the call (where the chat shows it). */
	messageId: string;
	name: string;
	/** One line: the command's first line, the path, or the main argument. */
	summary: string;
	status: ChatWorkStatus;
	/** Last lines of a running command's output. */
	tail?: string;
	/** When the call's result message appeared (a streamed command: when it started). */
	timestamp: number;
}

export interface ChatWorkOptions {
	/** The call whose output is streaming right now (`agenticStore.getExecutingToolCallId`). */
	executingToolCallId: string | null;
	/** Most rows to return; default 12. */
	limit?: number;
	/** The loop is running; when false no call can still be waiting. Default true. */
	running?: boolean;
}

type WorkMessage = Pick<DatabaseMessage, 'id' | 'role' | 'content' | 'timestamp'> & {
	toolCallId?: string;
	toolCalls?: string;
};

/** The texts the agentic loop writes for a call it did not run. */
const INTERRUPTED_PREFIX = 'Tool execution was interrupted';
const DENIED_PREFIX = 'Tool execution was denied';

const SUMMARY_MAX = 90;
const TAIL_LINES = 2;
const TAIL_LINE_MAX = 120;

type ParsedCall = { args: Record<string, unknown>; id: string; name: string };

function parseCalls(json: string | undefined): ParsedCall[] {
	if (!json) return [];

	let parsed: unknown;

	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}

	if (!Array.isArray(parsed)) return [];

	return parsed.flatMap((call: unknown, index) => {
		const entry = call as { function?: { arguments?: unknown; name?: unknown }; id?: unknown };
		const name = typeof entry?.function?.name === 'string' ? entry.function.name : '';

		if (!name) return [];

		let args: Record<string, unknown> = {};
		const raw = entry.function?.arguments;

		if (typeof raw === 'string' && raw.trim()) {
			try {
				const value = JSON.parse(raw);

				if (value && typeof value === 'object' && !Array.isArray(value)) args = value;
			} catch {
				// arguments cut off mid-way: the row just has no summary
			}
		} else if (raw && typeof raw === 'object') {
			args = raw as Record<string, unknown>;
		}

		return [{ args, id: typeof entry.id === 'string' ? entry.id : `call_${index}`, name }];
	});
}

function clip(text: string, max: number): string {
	const line = text.replace(/\s+/g, ' ').trim();

	return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

/** The one line that says what a call does. */
export function summarizeToolCall(name: string, args: Record<string, unknown>): string {
	const text = (value: unknown) => (typeof value === 'string' ? value : '');

	// the model's own one-liner wins: a task list is read to learn what a call is
	// for, not to read the command again (asked 2026-12-06)
	const described = text(args.description).trim();

	if (described) return clip(described, SUMMARY_MAX);

	if (name === 'exec_shell_command') {
		const command = text(args.command).split('\n').find((line) => line.trim()) ?? '';

		return clip(command, SUMMARY_MAX);
	}

	for (const key of ['path', 'file_path', 'pattern', 'query', 'url', 'name', 'question']) {
		if (text(args[key])) return clip(text(args[key]), SUMMARY_MAX);
	}

	const first = Object.values(args).find((value) => typeof value === 'string' && value.trim());

	return typeof first === 'string' ? clip(first, SUMMARY_MAX) : '';
}

function tailOf(content: string): string | undefined {
	const lines = content
		.split('\n')
		.map((line) => line.trimEnd())
		.filter((line) => line.trim());

	if (lines.length === 0) return undefined;

	return lines
		.slice(-TAIL_LINES)
		.map((line) => clip(line, TAIL_LINE_MAX))
		.join('\n');
}

/** What a tool result says about the call: done, failed, cut short or refused. */
export function toolResultStatus(content: string): ChatWorkStatus {
	if (content.startsWith(INTERRUPTED_PREFIX)) return 'interrupted';
	if (content.startsWith(DENIED_PREFIX)) return 'denied';

	const exit = /\[exit code: (-?\d+)\]\s*$/.exec(content);

	if (exit && Number(exit[1]) !== 0) return 'error';
	if (/^Error\b/.test(content)) return 'error';

	return 'done';
}

/** One row per tool call of the given messages (oldest first), newest first. */
export function deriveChatWork(
	messages: readonly WorkMessage[],
	options: ChatWorkOptions
): ChatWorkRow[] {
	const limit = options.limit ?? 12;
	const results = new Map<string, WorkMessage>();

	for (const message of messages) {
		if (message.role === 'tool' && message.toolCallId) results.set(message.toolCallId, message);
	}

	const rows: ChatWorkRow[] = [];
	// only the newest turn's calls can still be waiting: an older one without a
	// result lost it (summarized away, or the page closed mid-run)
	const newestTurn = messages.findLast((message) => message.role === 'assistant');

	for (let m = messages.length - 1; m >= 0 && rows.length < limit; m--) {
		const message = messages[m];

		if (message.role !== 'assistant' || !message.toolCalls) continue;

		const calls = parseCalls(message.toolCalls);

		// newest call of a turn first, like the turns themselves
		for (let c = calls.length - 1; c >= 0 && rows.length < limit; c--) {
			const call = calls[c];

			const result = results.get(call.id);
			const executing = options.executingToolCallId === call.id;
			const row: ChatWorkRow = {
				id: call.id,
				messageId: message.id,
				name: call.name,
				status: message === newestTurn && options.running !== false ? 'waiting' : 'unknown',
				summary: summarizeToolCall(call.name, call.args),
				timestamp: result?.timestamp ?? message.timestamp
			};

			if (executing) {
				row.status = 'running';
				row.tail = result ? tailOf(result.content) : undefined;
			} else if (result) {
				row.status = toolResultStatus(result.content);
			}

			rows.push(row);
		}
	}

	return rows;
}

/** A tool call in full: what it was asked to do and what it printed. */
export interface ChatWorkDetail {
	/** The command, or the arguments as JSON. */
	input: string;
	/** "Command" for a shell call, "Arguments" for the rest. */
	inputLabel: string;
	/** The result text (its end, when long); empty while nothing has come back. */
	output: string;
	/** The input or the output was cut to its limit. */
	truncated: boolean;
}

/** Longest input or output kept for display; a build log can run to megabytes. */
export const DETAIL_MAX_CHARS = 6000;

function limit(text: string, fromEnd: boolean): { cut: boolean; text: string } {
	if (text.length <= DETAIL_MAX_CHARS) return { cut: false, text };

	return {
		cut: true,
		text: fromEnd ? `...${text.slice(-DETAIL_MAX_CHARS)}` : `${text.slice(0, DETAIL_MAX_CHARS)}...`
	};
}

/** The full detail of one tool call, found by its id; null when the messages do not hold it. */
export function findToolCallDetail(
	messages: readonly WorkMessage[],
	toolCallId: string
): ChatWorkDetail | null {
	let call: ParsedCall | undefined;

	for (let m = messages.length - 1; m >= 0 && !call; m--) {
		const message = messages[m];

		if (message.role === 'assistant' && message.toolCalls) {
			call = parseCalls(message.toolCalls).find((candidate) => candidate.id === toolCallId);
		}
	}

	if (!call) return null;

	const result = messages.find((message) => message.role === 'tool' && message.toolCallId === toolCallId);
	const command = call.name === 'exec_shell_command' && typeof call.args.command === 'string';
	const input = limit(command ? (call.args.command as string) : JSON.stringify(call.args, null, 2), false);
	const output = limit(result?.content ?? '', true);

	return {
		input: input.text,
		inputLabel: command ? 'Command' : 'Arguments',
		output: output.text,
		truncated: input.cut || output.cut
	};
}
