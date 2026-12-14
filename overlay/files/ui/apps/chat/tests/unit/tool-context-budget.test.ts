import { describe, expect, it } from 'vitest';
import { checkToolBudget, estimateJsonTokens } from '#lib/utils/tool-context-budget.ts';

function tool(name: string, padding = 0) {
	return {
		function: {
			description: 'x'.repeat(padding),
			name,
			parameters: { properties: {}, required: [], type: 'object' }
		},
		type: 'function'
	};
}

describe('checkToolBudget', () => {
	it('fits tool definitions inside a large context', () => {
		const result = checkToolBudget([tool('read_file')], [{ content: 'hi' }], 131_072);

		expect(result.fits).toBe(true);
	});

	it('rejects a many-server tool payload against a 16k context', () => {
		const tools = Array.from({ length: 150 }, (_, index) => tool(`tool_${index}`, 1_000));
		const result = checkToolBudget(tools, [{ content: 'hi', role: 'user' }], 16_384);

		expect(result.fits).toBe(false);
		expect(result.toolTokens).toBeGreaterThan(16_384 * 0.9);
	});

	it('does not block when the context is unknown', () => {
		const tools = Array.from({ length: 150 }, (_, index) => tool(`tool_${index}`, 1_000));

		expect(checkToolBudget(tools, [], 0).fits).toBe(true);
		expect(checkToolBudget(tools, [], null).fits).toBe(true);
	});

	it('does not blame tools when the conversation alone fills the context', () => {
		const messages = [{ content: 'x'.repeat(100_000), role: 'user' }];
		const result = checkToolBudget([tool('read_file')], messages, 16_384);

		expect(result.fits).toBe(true);
		expect(result.toolTokens).toBeLessThan(16_384 * 0.2);
	});

	it('estimates JSON tokens at the measured ratio', () => {
		expect(estimateJsonTokens({ a: 'x'.repeat(350) })).toBeGreaterThanOrEqual(100);
	});
});
