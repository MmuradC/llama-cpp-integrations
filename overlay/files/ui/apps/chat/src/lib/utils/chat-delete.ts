/** What deleting something from a side card does to the chat's messages. The deletion is real: an attachment leaves its message, a reasoning text is emptied, a tool call goes with its result, and a message left empty goes too. Pure: DatabaseService applies the plan. */
import { MessageRole } from '#lib/enums/index.ts';

type Extra = { type: string; name: string } & Record<string, unknown>;

export interface DeletableChatMessage {
	content: string;
	extra?: unknown[];
	id: string;
	reasoningContent?: string;
	role: string;
	toolCallId?: string;
	toolCalls?: string;
}

export interface DeleteRequest {
	/** `${messageId}:${index}` ids, as the media card lists them. */
	media?: readonly string[];
	/** Messages whose reasoning goes. */
	reasoning?: readonly string[];
	/** Tool call ids. */
	calls?: readonly string[];
}

export interface DeletePlan {
	/** Messages to take out of the tree; their children move up. */
	remove: string[];
	update: { id: string; patch: { extra?: unknown[]; reasoningContent?: string; toolCalls?: string } }[];
}

// the same file attached twice shows once on the card, so every copy of it goes
const fingerprint = (extra: Extra) => JSON.stringify(extra);

function parseCalls(raw: string | undefined): { id?: string }[] {
	if (!raw) return [];

	try {
		const parsed = JSON.parse(raw);

		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function planDelete(messages: readonly DeletableChatMessage[], request: DeleteRequest): DeletePlan {
	const calls = new Set(request.calls ?? []);
	const reasoning = new Set(request.reasoning ?? []);
	const files = new Set<string>();

	for (const itemId of request.media ?? []) {
		const split = itemId.lastIndexOf(':');
		const message = messages.find((m) => m.id === itemId.slice(0, split));
		const extra = message?.extra?.[Number(itemId.slice(split + 1))] as Extra | undefined;

		if (extra) files.add(fingerprint(extra));
	}

	const plan: DeletePlan = { remove: [], update: [] };

	for (const message of messages) {
		if (message.role === 'system') continue;

		if (message.role === MessageRole.TOOL && message.toolCallId && calls.has(message.toolCallId)) {
			plan.remove.push(message.id);

			continue;
		}

		const patch: DeletePlan['update'][number]['patch'] = {};
		let extra = message.extra;
		let toolCalls = message.toolCalls ?? '';
		let thought = message.reasoningContent ?? '';

		if (files.size > 0 && extra?.length) {
			const kept = extra.filter((entry) => !files.has(fingerprint(entry as Extra)));

			if (kept.length !== extra.length) extra = patch.extra = kept;
		}

		if (reasoning.has(message.id) && thought) thought = patch.reasoningContent = '';

		const all = parseCalls(toolCalls);
		const left = all.filter((call) => !call.id || !calls.has(call.id));

		if (left.length !== all.length) toolCalls = patch.toolCalls = left.length ? JSON.stringify(left) : '';

		if (Object.keys(patch).length === 0) continue;

		const empty =
			message.role === MessageRole.ASSISTANT &&
			!message.content.trim() &&
			!thought &&
			!toolCalls &&
			!extra?.length;

		if (empty) plan.remove.push(message.id);
		else plan.update.push({ id: message.id, patch });
	}

	return plan;
}
