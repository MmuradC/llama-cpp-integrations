/**
 * Outgoing-history repair for the OpenAI tool-call pairing rule: every assistant message with `tool_calls` must be answered by one `role: "tool"` message per `tool_call_id`, in the messages right after it.
 * The UI can persist a turn that breaks this: a steering message after the assistant turn is saved but before tool execution returns early without tool results; an abort during execution does the same; deleting one tool message leaves its call behind. That history is replayed on every later turn: lenient endpoints ignore it, strict ones reject the request with `invalid_request_error`. The backend already repairs this shape for OpenCode (`_sanitize_history` in server.py); this is the same repair on the client, for every provider and agentic exit path.
 * It drops what cannot be answered instead of inventing results:
 *   - assistant calls with no matching tool response are removed,
 *   - an assistant message left with no calls and no content is removed,
 *   - tool messages whose call is not in the preceding block are removed,
 *   - duplicate tool responses keep the first.
 */

import { MessageRole } from '#lib/enums/index.ts';
import type { ApiChatMessageData } from '#lib/types/api.js';

/** True when a message has visible content (string or content parts). */
function hasContent(message: ApiChatMessageData): boolean {
	if (typeof message.content === 'string') {
		return message.content.trim().length > 0;
	}

	return Array.isArray(message.content) && message.content.length > 0;
}

/** A shallow copy with `tool_calls` removed, leaving the original untouched. */
function withoutToolCalls(message: ApiChatMessageData): ApiChatMessageData {
	const copy = { ...message };
	delete copy.tool_calls;

	return copy;
}

/** A reply cut off inside a tool call is stored with half-written arguments. The server parses every stored call on each later request and answers 500, so one such turn would break the chat for good. */
function hasReadableArguments(call: { function?: { arguments?: string } }): boolean {
	const args = call.function?.arguments;

	if (typeof args !== 'string' || args.trim() === '') return true;

	try {
		JSON.parse(args);

		return true;
	} catch {
		return false;
	}
}

/** Returns a copy of `messages` where every assistant `tool_calls` entry is answered by a following `tool` message and every `tool` message answers a call in the assistant message directly before it. A history that already satisfies the rule is returned untouched (same array and objects), so a well-formed one pays only for the scan. */
export function repairToolCallPairs(messages: ApiChatMessageData[]): ApiChatMessageData[] {
	const repaired: ApiChatMessageData[] = [];
	let index = 0;

	while (index < messages.length) {
		const message = messages[index];

		if (message.role !== MessageRole.ASSISTANT) {
			// A tool message is valid only directly after an assistant tool-call block, which the branch below consumes in full. Anything left here is an orphan and strict providers reject it.
			if (message.role !== MessageRole.TOOL) {
				repaired.push(message);
			}

			index += 1;
			continue;
		}

		const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
		if (toolCalls.length === 0) {
			// `tool_calls: []` is not a shape every provider accepts; an
			// assistant message with no calls is just an assistant message.
			repaired.push(message.tool_calls === undefined ? message : withoutToolCalls(message));
			index += 1;
			continue;
		}

		// Only the contiguous tool responses after this assistant message count; one after an intervening user message does not answer these calls.
		const toolBlock: ApiChatMessageData[] = [];
		let next = index + 1;
		while (next < messages.length && messages[next].role === MessageRole.TOOL) {
			toolBlock.push(messages[next]);
			next += 1;
		}

		const answered = new Map<string, ApiChatMessageData>();
		for (const toolMessage of toolBlock) {
			const id = toolMessage.tool_call_id;
			if (!id || answered.has(id)) continue;

			answered.set(id, toolMessage);
		}

		const keptCalls = toolCalls.filter((call) => {
			const id = call?.id;

			return (
				typeof id === 'string' && id.length > 0 && answered.has(id) && hasReadableArguments(call)
			);
		});

		if (keptCalls.length === toolCalls.length) {
			repaired.push(message);
		} else if (keptCalls.length > 0) {
			repaired.push({ ...message, tool_calls: keptCalls });
		} else if (hasContent(message)) {
			repaired.push(withoutToolCalls(message));
		}
		// else: an empty assistant turn whose calls never ran carries nothing the model can use; drop it rather than send empty content some providers reject.

		const keptIds = new Set(keptCalls.map((call) => call.id as string));
		const emitted = new Set<string>();
		for (const toolMessage of toolBlock) {
			const id = toolMessage.tool_call_id;
			if (!id || !keptIds.has(id) || emitted.has(id)) continue;

			emitted.add(id);
			repaired.push(toolMessage);
		}

		index = next;
	}

	const unchanged =
		repaired.length === messages.length && repaired.every((message, i) => message === messages[i]);

	return unchanged ? messages : repaired;
}
