import { describe, expect, it } from 'vitest';
import {
	DETAIL_MAX_CHARS,
	deriveChatWork,
	findToolCallDetail,
	summarizeToolCall,
	toolResultStatus
} from '#lib/utils/chat-work.ts';

const call = (id: string, name: string, args: Record<string, unknown>) => ({
	function: { arguments: JSON.stringify(args), name },
	id,
	type: 'function'
});
const assistant = (id: string, timestamp: number, calls: unknown[]) =>
	({ content: '', id, role: 'assistant', timestamp, toolCalls: JSON.stringify(calls) }) as never;
const result = (id: string, toolCallId: string, timestamp: number, content: string) =>
	({ content, id, role: 'tool', timestamp, toolCallId }) as never;

const idle = { executingToolCallId: null };

describe('deriveChatWork', () => {
	it('is empty without tool calls', () => {
		expect(deriveChatWork([], idle)).toEqual([]);
		expect(deriveChatWork([{ content: 'hi', id: 'a', role: 'assistant', timestamp: 1 }], idle)).toEqual([]);
	});

	it('reads a finished call and a failed one', () => {
		const rows = deriveChatWork(
			[
				assistant('a1', 1, [call('c1', 'exec_shell_command', { command: 'ls -la\necho hi' })]),
				result('t1', 'c1', 2, 'total 0\n\n[exit code: 0]'),
				assistant('a2', 3, [call('c2', 'exec_shell_command', { command: 'false' })]),
				result('t2', 'c2', 4, '\n[exit code: 1]')
			],
			idle
		);

		expect(rows.map((row) => [row.id, row.status, row.summary])).toEqual([
			['c2', 'error', 'false'],
			['c1', 'done', 'ls -la']
		]);
		expect(rows[0].messageId).toBe('a2');
	});

	it('marks the executing call as running, with the end of its output', () => {
		const rows = deriveChatWork(
			[
				assistant('a1', 1, [call('c1', 'exec_shell_command', { command: 'make' })]),
				result('t1', 'c1', 2, 'one\ntwo\n\nthree\n')
			],
			{ executingToolCallId: 'c1' }
		);

		expect(rows[0]).toMatchObject({ status: 'running', tail: 'two\nthree' });
	});

	it('says waiting for a call that has no result and is not running', () => {
		const rows = deriveChatWork([assistant('a1', 1, [call('c1', 'edit_file', { path: '/x/y.dart' })])], idle);

		expect(rows[0]).toMatchObject({ status: 'waiting', summary: '/x/y.dart' });
	});

	it('tells interrupted, denied and error results apart', () => {
		const rows = deriveChatWork(
			[
				assistant('a1', 1, [call('c1', 'a', {}), call('c2', 'b', {}), call('c3', 'c', {})]),
				result('t1', 'c1', 2, 'Tool execution was interrupted by a new user message.'),
				result('t2', 'c2', 2, 'Tool execution was denied by the user.'),
				result('t3', 'c3', 2, 'Error: not found')
			],
			idle
		);

		expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
			c1: 'interrupted',
			c2: 'denied',
			c3: 'error'
		});
	});

	it('caps the list and survives broken call data', () => {
		const messages = [
			{ content: '', id: 'bad', role: 'assistant', timestamp: 0, toolCalls: '{not json' } as never,
			...Array.from({ length: 20 }, (_, i) => assistant(`a${i}`, i + 1, [call(`c${i}`, 'x', { query: `q${i}` })]))
		];
		const rows = deriveChatWork(messages, { ...idle, limit: 5 });

		expect(rows).toHaveLength(5);
		expect(rows[0].id).toBe('c19');
	});
});

describe('summarizeToolCall', () => {
	it('prefers the command, then a path or query, then any text', () => {
		expect(summarizeToolCall('exec_shell_command', { command: '\n  npm test  \nmore' })).toBe('npm test');
		expect(summarizeToolCall('read_file', { path: '/a/b.ts', limit: 5 })).toBe('/a/b.ts');
		expect(summarizeToolCall('x', { count: 3, thing: 'hello' })).toBe('hello');
		expect(summarizeToolCall('x', {})).toBe('');
	});

	it('shortens long text to one line', () => {
		const summary = summarizeToolCall('exec_shell_command', { command: 'a'.repeat(300) });

		expect(summary.length).toBeLessThanOrEqual(90);
		expect(summary.endsWith('...')).toBe(true);
	});
});

describe('toolResultStatus', () => {
	it('reads what a result says about its call', () => {
		expect(toolResultStatus('ok\n\n[exit code: 0]')).toBe('done');
		expect(toolResultStatus('[exit code: 2]')).toBe('error');
		expect(toolResultStatus('Error: boom')).toBe('error');
		expect(toolResultStatus('Tool execution was denied by the user.')).toBe('denied');
		expect(toolResultStatus('Tool execution was interrupted by a new user message.')).toBe('interrupted');
		expect(toolResultStatus('plain text')).toBe('done');
	});
});

describe('findToolCallDetail', () => {
	const history = [
		assistant('a1', 1, [call('c1', 'exec_shell_command', { command: 'cd /x && make\necho done' })]),
		result('t1', 'c1', 2, 'compiled\n\n[exit code: 0]'),
		assistant('a2', 3, [call('c2', 'edit_file', { path: '/x/y.dart', edits: [{ new_string: 'b', old_string: 'a' }] })])
	];

	it('gives a shell call its whole command and its output', () => {
		expect(findToolCallDetail(history, 'c1')).toEqual({
			input: 'cd /x && make\necho done',
			inputLabel: 'Command',
			output: 'compiled\n\n[exit code: 0]',
			truncated: false
		});
	});

	it('gives other calls their arguments as JSON, with no output until one arrives', () => {
		const detail = findToolCallDetail(history, 'c2');

		expect(detail?.inputLabel).toBe('Arguments');
		expect(JSON.parse(detail!.input)).toEqual({ edits: [{ new_string: 'b', old_string: 'a' }], path: '/x/y.dart' });
		expect(detail?.output).toBe('');
	});

	it('is null for a call the messages do not hold', () => {
		expect(findToolCallDetail(history, 'nope')).toBeNull();
		expect(findToolCallDetail([], 'c1')).toBeNull();
	});

	it('keeps the start of a long command and the end of a long output', () => {
		const long = [
			assistant('a1', 1, [call('c1', 'exec_shell_command', { command: 'x'.repeat(DETAIL_MAX_CHARS + 50) })]),
			result('t1', 'c1', 2, `${'y'.repeat(DETAIL_MAX_CHARS + 50)}END`)
		];
		const detail = findToolCallDetail(long, 'c1')!;

		expect(detail.truncated).toBe(true);
		expect(detail.input.endsWith('...')).toBe(true);
		expect(detail.output.startsWith('...')).toBe(true);
		expect(detail.output.endsWith('END')).toBe(true);
		expect(detail.input.length).toBeLessThanOrEqual(DETAIL_MAX_CHARS + 3);
	});
});

describe('calls without a saved result', () => {
	const turn = (id: string, callId: string) => ({
		content: '',
		id,
		role: 'assistant' as const,
		timestamp: 1,
		toolCalls: JSON.stringify([{ function: { arguments: '{}', name: 'read_file' }, id: callId }])
	});
	const messages = [turn('a', 'old'), turn('b', 'new')] as never;

	it('shows only the newest turn as waiting', () => {
		const rows = deriveChatWork(messages, { executingToolCallId: null });

		expect(rows.map((row) => row.status)).toEqual(['waiting', 'unknown']);
	});

	it('shows nothing as waiting once the loop has ended', () => {
		const rows = deriveChatWork(messages, { executingToolCallId: null, running: false });

		expect(rows.map((row) => row.status)).toEqual(['unknown', 'unknown']);
	});
});
