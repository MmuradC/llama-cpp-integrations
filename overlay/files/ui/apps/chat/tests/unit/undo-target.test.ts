import { describe, expect, it } from 'vitest';
import { editedPaths, lastEditedPath } from '../../../../../panel/frontend/chat-commands/undo-target';

const call = (name: string, args: unknown) => ({ function: { arguments: JSON.stringify(args), name } });
const assistant = (...calls: unknown[]) => ({ role: 'assistant', toolCalls: JSON.stringify(calls) });

describe('lastEditedPath', () => {
	it('finds the newest edited file', () => {
		const messages = [
			assistant(call('write_file', { content: 'x', path: 'a.txt' })),
			{ role: 'tool' },
			assistant(call('edit_file', { edits: [], path: 'b.txt' }))
		];

		expect(lastEditedPath(messages)).toBe('b.txt');
		expect(editedPaths(messages)).toEqual(['b.txt', 'a.txt']);
	});

	it('ignores reads and shell commands', () => {
		const messages = [
			assistant(call('read_file', { path: 'a.txt' })),
			assistant(call('exec_shell_command', { command: 'ls' }))
		];

		expect(lastEditedPath(messages)).toBeNull();
	});

	it('takes the last call inside one message and drops duplicates', () => {
		const messages = [
			assistant(call('write_file', { path: 'a.txt' }), call('write_file', { path: 'b.txt' })),
			assistant(call('write_file', { path: 'a.txt' }))
		];

		expect(editedPaths(messages)).toEqual(['a.txt', 'b.txt']);
	});

	it('tolerates broken or missing tool call data', () => {
		const messages = [
			{ role: 'assistant', toolCalls: '{not json' },
			{ role: 'assistant' },
			{ role: 'assistant', toolCalls: JSON.stringify([call('write_file', '{"path":')]) },
			{ role: 'user', toolCalls: JSON.stringify([call('write_file', { path: 'x' })]) }
		];

		expect(lastEditedPath(messages as never)).toBeNull();
	});

	it('accepts already-parsed tool calls', () => {
		expect(lastEditedPath([{ role: 'assistant', toolCalls: [call('write_file', { path: 'p' })] }])).toBe('p');
	});
});
