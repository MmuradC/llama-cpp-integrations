import { describe, expect, it } from 'vitest';
import { reasoningPanelStore } from '#lib/stores/reasoning-panel.svelte.ts';
import { countWords, deriveReasoningTurns, showsReasoningLine } from '#lib/utils/reasoning-turns.ts';

const assistant = (id: string, reasoning: string, content = '', extra: Record<string, unknown> = {}) =>
	({ content, id, reasoningContent: reasoning, role: 'assistant', ...extra }) as never;

describe('deriveReasoningTurns', () => {
	it('keeps only assistant turns that have reasoning, numbered in order', () => {
		const turns = deriveReasoningTurns(
			[
				{ content: 'hi', id: 'u', role: 'user' } as never,
				assistant('a1', 'first thought here'),
				assistant('a2', ''),
				assistant('a3', '  second  '),
				{ content: 'done', id: 't', role: 'tool' } as never
			],
			null
		);

		expect(turns.map((turn) => [turn.id, turn.index, turn.words])).toEqual([
			['a1', 1, 3],
			['a3', 2, 1]
		]);
	});

	it('calls a streaming turn pending only until it answers or calls a tool', () => {
		const pending = (message: unknown) => deriveReasoningTurns([message as never], 'a')[0].pending;

		expect(pending(assistant('a', 'thinking'))).toBe(true);
		expect(pending(assistant('a', 'thinking', 'The answer'))).toBe(false);
		expect(pending(assistant('a', 'thinking', '', { toolCalls: '[{}]' }))).toBe(false);
		expect(deriveReasoningTurns([assistant('b', 'thinking')], 'a')[0].pending).toBe(false);
	});

	it('counts words', () => {
		expect(countWords('  one two\nthree ')).toBe(3);
		expect(countWords('   ')).toBe(0);
	});
});

describe('showsReasoningLine', () => {
	it('draws a line in the chat only while the model is still thinking', () => {
		expect(showsReasoningLine(true, true)).toBe(true);
		// the turn is over, or was cancelled: the text is in the side section, nothing is left in the chat
		expect(showsReasoningLine(false, true)).toBe(false);
		expect(showsReasoningLine(false, false)).toBe(false);
		expect(showsReasoningLine(true, false)).toBe(false);
	});
});

describe('reasoning panel selection', () => {
	const turns = deriveReasoningTurns([assistant('a', 'one'), assistant('b', 'two'), assistant('c', 'three')], null);

	it('follows the newest turn until one is picked', () => {
		reasoningPanelStore.followLatest();

		expect(reasoningPanelStore.pick(turns)?.id).toBe('c');

		reasoningPanelStore.select('a');

		expect(reasoningPanelStore.pick(turns)?.id).toBe('a');
		expect(reasoningPanelStore.neighbour(turns, -1)).toBeNull();
		expect(reasoningPanelStore.neighbour(turns, 1)?.id).toBe('b');

		reasoningPanelStore.followLatest();
	});

	it('falls back to the newest when the picked turn is gone, and to null for no turns', () => {
		reasoningPanelStore.select('deleted');

		expect(reasoningPanelStore.pick(turns)?.id).toBe('c');
		expect(reasoningPanelStore.pick([])).toBeNull();

		reasoningPanelStore.followLatest();
	});
});
