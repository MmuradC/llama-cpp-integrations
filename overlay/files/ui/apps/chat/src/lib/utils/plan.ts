/** The model's task plan: a short checklist kept up to date with the `update_plan` tool and shown above the chat form while it works. Nothing is stored separately: the plan is what the newest `update_plan` call in the open branch says, so it follows the conversation between devices, survives a reload and stays correct when messages are edited or deleted. Pure functions, unit tested. */

export type PlanStatus = 'pending' | 'in_progress' | 'completed';

export interface PlanItem {
	content: string;
	status: PlanStatus;
}

export const PLAN_STATUSES: readonly PlanStatus[] = ['pending', 'in_progress', 'completed'];
export const PLAN_MAX_ITEMS = 12;
export const PLAN_MAX_CHARS = 160;
export const PLAN_TOOL_NAME = 'update_plan';

/** Accepts the loose spellings models tend to produce. */
function normalizeStatus(value: unknown): PlanStatus | null {
	const text = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';

	if (text === 'pending' || text === 'todo' || text === 'not_started') return 'pending';
	if (text === 'in_progress' || text === 'running' || text === 'active' || text === 'doing') return 'in_progress';
	if (text === 'completed' || text === 'done' || text === 'complete' || text === 'finished') return 'completed';

	return null;
}

/** Validate the arguments of one `update_plan` call. */
export function parsePlanArgs(args: Record<string, unknown>): { items: PlanItem[] } | { error: string } {
	const raw = Array.isArray(args.items) ? args.items : Array.isArray(args.plan) ? args.plan : null;

	if (!raw) return { error: 'update_plan needs "items": a list of {content, status}.' };

	const items: PlanItem[] = [];

	for (const entry of raw) {
		if (items.length >= PLAN_MAX_ITEMS) break;

		const record = (entry && typeof entry === 'object' ? entry : { content: entry }) as Record<string, unknown>;
		const content = (typeof record.content === 'string' ? record.content : typeof record.step === 'string' ? record.step : '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, PLAN_MAX_CHARS);

		if (!content) continue;

		const status = record.status === undefined ? 'pending' : normalizeStatus(record.status);

		if (!status) {
			return { error: `Unknown status "${String(record.status)}". Use pending, in_progress or completed.` };
		}

		items.push({ content, status });
	}

	if (items.length === 0) return { error: 'update_plan needs at least one step with a "content".' };

	if (items.filter((item) => item.status === 'in_progress').length > 1) {
		return { error: 'Only one step can be in_progress at a time. Mark the others pending or completed.' };
	}

	return { items };
}

export function summarizePlan(items: PlanItem[]): { done: number; total: number; current: PlanItem | null } {
	return {
		current: items.find((item) => item.status === 'in_progress') ?? null,
		done: items.filter((item) => item.status === 'completed').length,
		total: items.length
	};
}

/** The text the tool returns to the model. */
export function describePlan(items: PlanItem[]): string {
	const { current, done, total } = summarizePlan(items);

	return (
		`Plan updated: ${done}/${total} done.` +
		(current ? ` Now: ${current.content}.` : done === total ? ' All steps are done.' : ' No step is in progress; mark the one you start as in_progress.')
	);
}

interface PlanMessage {
	role: string;
	timestamp?: number;
	toolCalls?: string | null;
}

/** The newest plan in a branch, or null. `stale` means a user message came after it, so the plan belongs to an earlier request. */
export function planFromMessages(
	messages: readonly PlanMessage[]
): { items: PlanItem[]; stale: boolean } | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];

		if (message.role !== 'assistant' || !message.toolCalls || !message.toolCalls.includes(PLAN_TOOL_NAME)) continue;

		let calls: unknown;

		try {
			calls = JSON.parse(message.toolCalls);
		} catch {
			continue;
		}

		if (!Array.isArray(calls)) continue;

		for (let j = calls.length - 1; j >= 0; j--) {
			const fn = (calls[j] as { function?: { name?: string; arguments?: unknown } })?.function;

			if (fn?.name !== PLAN_TOOL_NAME) continue;

			let args: unknown = fn.arguments;

			if (typeof args === 'string') {
				try {
					args = JSON.parse(args);
				} catch {
					continue;
				}
			}

			const parsed = parsePlanArgs((args ?? {}) as Record<string, unknown>);

			if ('error' in parsed) continue;

			const stale = messages.slice(i + 1).some((later) => later.role === 'user');

			return { items: parsed.items, stale };
		}
	}

	return null;
}

/** Whether the card should show: only while a reply runs. A model often ends its answer with steps still marked pending, and a card left standing after that says nothing true. While running, the current request's plan stays up and an older one returns only if it has work left: a finished plan must not return with the next request. */
export function shouldShowPlan(plan: { items: PlanItem[]; stale: boolean } | null, running: boolean): boolean {
	if (!plan || !running) return false;

	return !plan.stale || plan.items.some((item) => item.status !== 'completed');
}

/** `4m 23s` style, from a millisecond span. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(total / 60);

	return minutes > 0 ? `${minutes}m ${String(total % 60).padStart(2, '0')}s` : `${total}s`;
}

export const PLAN_GUIDANCE_HEADER = 'Task plan:';
export const PLAN_GUIDANCE = `${PLAN_GUIDANCE_HEADER} for any task with three or more steps (building something, fixing and testing, multi-file changes), call update_plan first with every step, then update it as you work and finish with all steps completed. Skip it for questions and one-step tasks.`;

/** Add the planning reminder to the system prompt when the model has the update_plan tool. Tool descriptions alone were not enough: with many tools to pick from, models rarely reached for it. Pure; the caller decides which requests get it. */
export function injectPlanGuidance<T extends { role: string; content: unknown }>(
	messages: T[],
	hasPlanTool: boolean
): T[] {
	if (!hasPlanTool) return messages;

	const index = messages.findIndex((message) => message.role === 'system');

	if (index === -1) return [{ content: PLAN_GUIDANCE, role: 'system' } as T, ...messages];

	const system = messages[index];

	if (typeof system.content !== 'string' || system.content.includes(PLAN_GUIDANCE_HEADER)) return messages;

	const copy = messages.slice();

	copy[index] = { ...system, content: system.content ? `${system.content}\n\n${PLAN_GUIDANCE}` : PLAN_GUIDANCE };

	return copy;
}
