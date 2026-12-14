import { describe, expect, it } from 'vitest';
import {
	PLAN_GUIDANCE,
	injectPlanGuidance,
	describePlan,
	formatElapsed,
	parsePlanArgs,
	planFromMessages,
	shouldShowPlan,
	summarizePlan
} from '#lib/utils/plan.ts';
import { buildClientToolDefinitions, isClientTool, CLIENT_TOOLS_SAFE } from '#lib/utils/client-tools.ts';
import { executeClientTool } from '#lib/services/client-tools.service.ts';

const call = (items: unknown) =>
	JSON.stringify([{ function: { arguments: JSON.stringify({ items }), name: 'update_plan' }, id: 'c1', type: 'function' }]);

describe('parsePlanArgs', () => {
	it('accepts a normal list and trims', () => {
		const r = parsePlanArgs({ items: [{ content: '  Read   files ', status: 'in_progress' }, { content: 'Fix', status: 'pending' }] });
		expect(r).toEqual({ items: [{ content: 'Read files', status: 'in_progress' }, { content: 'Fix', status: 'pending' }] });
	});
	it('accepts loose status spellings', () => {
		const r = parsePlanArgs({ items: [{ content: 'a', status: 'Done' }, { content: 'b', status: 'in-progress' }, { content: 'c', status: 'todo' }] });
		expect('items' in r && r.items.map((i) => i.status)).toEqual(['completed', 'in_progress', 'pending']);
	});
	it('defaults a missing status to pending and takes plain strings', () => {
		const r = parsePlanArgs({ items: ['one', { content: 'two' }] });
		expect(r).toEqual({ items: [{ content: 'one', status: 'pending' }, { content: 'two', status: 'pending' }] });
	});
	it('rejects an unknown status, an empty list and two running steps', () => {
		expect(parsePlanArgs({ items: [{ content: 'a', status: 'weird' }] })).toHaveProperty('error');
		expect(parsePlanArgs({ items: [] })).toHaveProperty('error');
		expect(parsePlanArgs({})).toHaveProperty('error');
		expect(parsePlanArgs({ items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }] })).toHaveProperty('error');
	});
	it('caps length of the list and of a step', () => {
		const many = Array.from({ length: 30 }, (_, i) => ({ content: `s${i}`, status: 'pending' }));
		const r = parsePlanArgs({ items: many });
		expect('items' in r && r.items.length).toBe(12);
		const long = parsePlanArgs({ items: [{ content: 'x'.repeat(500), status: 'pending' }] });
		expect('items' in long && long.items[0].content.length).toBe(160);
	});
});

describe('planFromMessages', () => {
	it('takes the newest update_plan call', () => {
		const m = [
			{ role: 'assistant', toolCalls: call([{ content: 'old', status: 'pending' }]) },
			{ role: 'tool' },
			{ role: 'assistant', toolCalls: call([{ content: 'new', status: 'in_progress' }]) },
			{ role: 'tool' }
		];
		const p = planFromMessages(m);
		expect(p?.items[0].content).toBe('new');
		expect(p?.stale).toBe(false);
	});
	it('marks a plan stale once a user message follows it', () => {
		const p = planFromMessages([
			{ role: 'assistant', toolCalls: call([{ content: 'a', status: 'pending' }]) },
			{ role: 'user' },
			{ role: 'assistant' }
		]);
		expect(p?.stale).toBe(true);
	});
	it('ignores broken calls and other tools', () => {
		expect(planFromMessages([{ role: 'assistant', toolCalls: 'not json update_plan' }, { role: 'assistant', toolCalls: '[]' }])).toBeNull();
		expect(planFromMessages([{ role: 'assistant', toolCalls: call([{ content: 'a', status: 'bogus' }]) }])).toBeNull();
		expect(planFromMessages([])).toBeNull();
	});
});

describe('shouldShowPlan and summaries', () => {
	const items = [{ content: 'a', status: 'completed' as const }, { content: 'b', status: 'in_progress' as const }];
	it('shows the plan only while a reply runs', () => {
		expect(shouldShowPlan({ items, stale: false }, false)).toBe(false);
		expect(shouldShowPlan({ items: [items[0]], stale: false }, false)).toBe(false);
		expect(shouldShowPlan({ items, stale: true }, false)).toBe(false);
		expect(shouldShowPlan({ items, stale: false }, true)).toBe(true);
		expect(shouldShowPlan({ items, stale: true }, true)).toBe(true);
		expect(shouldShowPlan(null, true)).toBe(false);
	});
	it('does not bring a finished plan back with a later request', () => {
		const done = [items[0]];
		// still the same request: the final answer is being written
		expect(shouldShowPlan({ items: done, stale: false }, true)).toBe(true);
		// a newer request is running
		expect(shouldShowPlan({ items: done, stale: true }, true)).toBe(false);
	});
	it('summarizes and describes', () => {
		expect(summarizePlan(items)).toEqual({ current: items[1], done: 1, total: 2 });
		expect(describePlan(items)).toContain('1/2 done');
		expect(describePlan([items[0]])).toContain('All steps are done');
	});
	it('formats elapsed time', () => {
		expect(formatElapsed(4000)).toBe('4s');
		expect(formatElapsed(263000)).toBe('4m 23s');
		expect(formatElapsed(-5)).toBe('0s');
	});
});

describe('update_plan as a client tool', () => {
	it('is defined, safe and recognised', () => {
		expect(isClientTool('update_plan')).toBe(true);
		expect(CLIENT_TOOLS_SAFE.has('update_plan')).toBe(true);
		const def = buildClientToolDefinitions().find((t) => t.function.name === 'update_plan');
		expect(def?.function.parameters).toMatchObject({ required: ['items'] });
	});
	it('executes and reports errors to the model', async () => {
		const ctx = { askUser: async () => null };
		const good = await executeClientTool('update_plan', { items: [{ content: 'a', status: 'in_progress' }] }, ctx);
		expect(good.isError).toBe(false);
		expect(good.content).toContain('Now: a');
		const bad = await executeClientTool('update_plan', { items: [] }, ctx);
		expect(bad.isError).toBe(true);
	});
});

describe('injectPlanGuidance', () => {
	it('does nothing without the plan tool', () => {
		const m = [{ content: 'sys', role: 'system' }];
		expect(injectPlanGuidance(m, false)).toBe(m);
	});
	it('appends to an existing system prompt once', () => {
		const once = injectPlanGuidance([{ content: 'sys', role: 'system' }, { content: 'hi', role: 'user' }], true);
		expect(once[0].content).toBe(`sys\n\n${PLAN_GUIDANCE}`);
		expect(injectPlanGuidance(once, true)).toBe(once);
	});
	it('creates a system message when there is none, leaving the input alone', () => {
		const input = [{ content: 'hi', role: 'user' }];
		const out = injectPlanGuidance(input, true);
		expect(out[0]).toEqual({ content: PLAN_GUIDANCE, role: 'system' });
		expect(out).toHaveLength(2);
		expect(input).toHaveLength(1);
	});
});
