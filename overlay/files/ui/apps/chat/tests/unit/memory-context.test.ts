import { describe, expect, it } from 'vitest';
import { MEMORY_HEADER, injectMemoryContext } from '#lib/utils/memory-context.ts';
import type { ApiChatMessageData } from '#lib/types/api.js';

const user: ApiChatMessageData = { content: 'hi', role: 'user' } as ApiChatMessageData;
const index = '- user-role (user): who the user is';

describe('injectMemoryContext', () => {
	it('adds a system message when there is none', () => {
		const out = injectMemoryContext([user], index);

		expect(out).toHaveLength(2);
		expect(out[0].role).toBe('system');
		expect(String(out[0].content)).toContain(index);
	});

	it('appends to an existing system prompt without mutating the input', () => {
		const system = { content: 'Be brief.', role: 'system' } as ApiChatMessageData;
		const input = [system, user];
		const out = injectMemoryContext(input, index);

		expect(String(out[0].content).startsWith('Be brief.')).toBe(true);
		expect(String(out[0].content)).toContain(MEMORY_HEADER);
		expect(system.content).toBe('Be brief.');
		expect(out[1]).toBe(user);
	});

	it('uses the block alone for an empty system prompt', () => {
		const out = injectMemoryContext([{ content: '', role: 'system' } as ApiChatMessageData, user], index);

		expect(String(out[0].content).startsWith(MEMORY_HEADER)).toBe(true);
	});

	it('does nothing without notes', () => {
		const input = [user];

		expect(injectMemoryContext(input, '  ')).toBe(input);
	});

	it('does not inject twice', () => {
		const once = injectMemoryContext([user], index);

		expect(injectMemoryContext(once, index)).toBe(once);
	});
});
