import { describe, expect, it } from 'vitest';
import { planDelete } from '#lib/utils/chat-delete.ts';

const calls = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id, function: { name: 'x' } })));
const image = { base64Url: 'data:x', name: 'a.png', type: 'IMAGE' };

const chat = [
	{ content: 'look', extra: [image], id: 'u', role: 'user' },
	{ content: '', id: 'a1', reasoningContent: 'hm', role: 'assistant', toolCalls: calls('c1', 'c2') },
	{ content: 'out 1', id: 't1', role: 'tool', toolCallId: 'c1' },
	{ content: 'out 2', extra: [image], id: 't2', role: 'tool', toolCallId: 'c2' },
	{ content: 'done', id: 'a2', reasoningContent: 'ok', role: 'assistant' }
];

describe('deleting from the side cards', () => {
	it('removes a call with its result and keeps the others', () => {
		const plan = planDelete(chat, { calls: ['c1'] });

		expect(plan.remove).toEqual(['t1']);
		expect(plan.update).toEqual([{ id: 'a1', patch: { toolCalls: calls('c2') } }]);
	});

	it('removes a message that is left with nothing', () => {
		const plan = planDelete(chat, { calls: ['c1', 'c2'], reasoning: ['a1'] });

		expect(plan.remove).toEqual(['a1', 't1', 't2']);
		expect(plan.update).toEqual([]);
	});

	it('empties a reasoning text without touching the answer', () => {
		expect(planDelete(chat, { reasoning: ['a2'] }).update).toEqual([{ id: 'a2', patch: { reasoningContent: '' } }]);
	});

	it('takes every copy of a deleted file', () => {
		const plan = planDelete(chat, { media: ['u:0'] });

		expect(plan.update.map((u) => u.id)).toEqual(['u', 't2']);
		expect(plan.update[0].patch.extra).toEqual([]);
		expect(plan.remove).toEqual([]);
	});
});
