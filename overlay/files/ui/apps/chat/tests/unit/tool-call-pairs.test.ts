import { describe, expect, it } from 'vitest';
import { MessageRole } from '#lib/enums/index.ts';
import type { ApiChatMessageData } from '#lib/types/api.js';
import { repairToolCallPairs } from '#lib/utils/tool-call-pairs.ts';

function call(id: string) {
	return { function: { arguments: '{}', name: 'read_file' }, id, type: 'function' };
}

function assistant(content: string, ...ids: string[]): ApiChatMessageData {
	return {
		content,
		role: MessageRole.ASSISTANT,
		...(ids.length > 0 ? { tool_calls: ids.map(call) } : {})
	};
}

function tool(id: string, content = 'ok'): ApiChatMessageData {
	return { content, role: MessageRole.TOOL, tool_call_id: id };
}

function user(content = 'continue'): ApiChatMessageData {
	return { content, role: MessageRole.USER };
}

describe('repairToolCallPairs', () => {
	it('leaves a well-formed conversation untouched', () => {
		const messages = [
			user(),
			assistant('working', 'call_1', 'call_2'),
			tool('call_1'),
			tool('call_2')
		];
		const out = repairToolCallPairs(messages);

		expect(out).toBe(messages);
	});

	it('strips a call that has no tool response, keeping the assistant text', () => {
		const messages = [user(), assistant('I will read the file', 'call_8f')];
		const out = repairToolCallPairs(messages);

		expect(out).toHaveLength(2);
		expect(out[1]).toMatchObject({ content: 'I will read the file', role: MessageRole.ASSISTANT });
		expect(out[1].tool_calls).toBeUndefined();
	});

	it('drops an empty assistant turn whose calls were never executed', () => {
		const messages = [user(), assistant('', 'call_8f'), user('never mind')];
		const out = repairToolCallPairs(messages);

		expect(out).toEqual([messages[0], messages[2]]);
	});

	it('keeps the answered calls and their results when the batch is partial', () => {
		const messages = [
			user(),
			assistant('reading', 'call_a', 'call_b'),
			tool('call_a'),
			user('stop')
		];
		const out = repairToolCallPairs(messages);

		expect(out).toHaveLength(4);
		expect(out[1].tool_calls).toEqual([call('call_a')]);
		expect(out[2]).toBe(messages[2]);
		expect(out[3]).toBe(messages[3]);
	});

	it('drops tool messages that do not follow an assistant tool-call block', () => {
		const messages = [tool('call_orphan'), user(), assistant('', 'call_x'), user()];
		const out = repairToolCallPairs(messages);

		expect(out.some((message) => message.role === MessageRole.TOOL)).toBe(false);
	});

	it('drops a tool response separated from its call by another message', () => {
		const messages = [assistant('working', 'call_1'), user(), tool('call_1')];
		const out = repairToolCallPairs(messages);

		expect(out).toHaveLength(2);
		expect(out[0].tool_calls).toBeUndefined();
		expect(out.some((message) => message.role === MessageRole.TOOL)).toBe(false);
	});

	it('keeps only the first response for a duplicated tool_call_id', () => {
		const messages = [assistant('', 'call_1'), tool('call_1', 'first'), tool('call_1', 'second')];
		const out = repairToolCallPairs(messages);

		expect(out).toHaveLength(2);
		expect(out[1].content).toBe('first');
	});

	it('removes an empty tool_calls array', () => {
		const messages = [{ content: 'hello', role: MessageRole.ASSISTANT, tool_calls: [] }, user()];
		const out = repairToolCallPairs(messages);

		expect(out[0].tool_calls).toBeUndefined();
		expect(out[0].content).toBe('hello');
	});

	it('handles several tool turns in one conversation', () => {
		const messages = [
			user(),
			assistant('one', 'call_1'),
			tool('call_1'),
			assistant('two', 'call_2', 'call_3'),
			tool('call_2'),
			assistant('three', 'call_3')
		];
		const out = repairToolCallPairs(messages);

		// The second turn answered call_2 but never call_3, so call_3 is
		// stripped there. The last turn has no results of its own either.
		expect(out).toHaveLength(6);
		expect(out[3].tool_calls).toEqual([call('call_2')]);
		expect(out[4]).toBe(messages[4]);
		expect(out[5].content).toBe('three');
		expect(out[5].tool_calls).toBeUndefined();
	});

	it('drops a call whose arguments were cut off, so the server can read the history', () => {
		const cut = {
			content: 'writing',
			role: MessageRole.ASSISTANT,
			tool_calls: [{ function: { arguments: '{"command":"cd /home/', name: 'exec' }, id: 'c1', type: 'function' }]
		} as ApiChatMessageData;
		const repaired = repairToolCallPairs([user(), cut, tool('c1'), user('go on')]);

		expect(repaired.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
		expect(repaired[1].tool_calls).toBeUndefined();
	});
});
