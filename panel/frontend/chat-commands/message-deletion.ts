/**
 * Deleting messages inside a conversation: the planning half of `/delete` and `/prune`.
 * Everything here is pure: it takes message arrays and returns what would happen. It is split out so that destructive operations get a dry run (the command prints a plan and applies it only on `confirm`) and so it is testable without IndexedDB (tests/unit/message-deletion.test.ts).
 * Why they exist: llama.cpp's `/compact` never deletes. It writes a summary and sets `conversation.compactedThroughMessageId`, which trims what is sent, while the originals stay in IndexedDB forever. The trash icon upstream deletes a message and everything after it, the opposite of "remove this one bulky turn".
 * Operations, by how much they destroy:
 *   - in place (`/delete <n>`): remove one message and re-parent its children. Other branches survive.
 *   - tail (`/delete last <n>`): remove the newest n messages of the active branch (upstream's cascading delete, anchored n from the end).
 *   - prune (`/prune`): remove everything older than the compaction summary and re-chain the survivors from the root through the system prompt and kept turns to the summary. What is sent does not change; the chat gets short enough to re-compact cheaply.
 * Tree walkers are local: `$lib/utils` helpers (findDescendantMessages, findLeafNode, findMessageById) move between llama.cpp versions, and this module must compile against several and run in plain node.
 */

/** The fields these planners read. `DatabaseMessage` satisfies it structurally. */
export interface DeletableMessage {
	id: string;
	parent: string | null;
	children: string[];
	content: string;
	role: string;
	timestamp: number;
	type?: string;
	/** Read by looksImportant: a turn that shaped state is worth keeping. */
	toolCalls?: string;
}

/** Role tally, for "3 user messages, 2 assistant replies" style reporting. */
export interface RoleCounts {
	total: number;
	user: number;
	assistant: number;
	system: number;
	other: number;
}

/** A survivor whose row must be rewritten after the deletion. `parent` and `children` are undefined when that half already matches, so only changes are written. */
export interface MessageRewrite {
	id: string;
	parent?: string;
	children?: string[];
}

export interface DeletionPlan {
	/** Every message id that will be removed. */
	deleteIds: string[];
	/** Children the surviving parent adopts, in the deleted message's slot. */
	adoptInto?: { parentId: string; children: string[] };
	/** For prune: re-attach survivors to each other (see `relinkSurvivors`). Deleting a row leaves its children pointing at a missing id, and the transcript is the path from a leaf to the root, so such a kept message would be stored but invisible. */
	rewrites?: MessageRewrite[];
	/** The message the user aimed at, for the dry-run preview. */
	target: DeletableMessage;
	/** Where the conversation's currNode has to move, when it was removed. */
	nextCurrentNode?: string;
	counts: RoleCounts;
	/** Characters in everything being deleted - the "space freed" figure. */
	chars: number;
	/** True when this deletion drops the message requests are trimmed to. */
	dropsCompactionSummary: boolean;
}

export type PlanResult = { ok: true; plan: DeletionPlan } | { ok: false; reason: string };

/** Ids of every descendant of `id` (children, grandchildren, ...), never `id`. */
export function collectDescendants(all: DeletableMessage[], id: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>([id]);
	const queue = [id];

	while (queue.length > 0) {
		const current = queue.pop()!;
		const message = all.find((m) => m.id === current);

		if (!message) continue;

		for (const childId of message.children ?? []) {
			if (seen.has(childId)) continue;

			seen.add(childId);
			found.push(childId);
			queue.push(childId);
		}
	}

	return found;
}

/** Follows first children down from `id` to the deepest reachable message. */
export function findLeafNode(all: DeletableMessage[], id: string): string {
	let current = id;
	const seen = new Set<string>([id]);

	for (;;) {
		const message = all.find((m) => m.id === current);
		const next = message?.children?.[0];

		if (!next || seen.has(next)) return current;

		seen.add(next);
		current = next;
	}
}

/** The conversation's genesis message: `type === 'root'`, no parent. */
export function rootMessageOf(all: DeletableMessage[]): DeletableMessage | undefined {
	return all.find((m) => m.type === 'root' && m.parent === null);
}

export function countRoles(messages: DeletableMessage[]): RoleCounts {
	const counts: RoleCounts = { assistant: 0, other: 0, system: 0, total: messages.length, user: 0 };

	for (const message of messages) {
		if (message.role === 'user') counts.user++;
		else if (message.role === 'assistant') counts.assistant++;
		else if (message.role === 'system') counts.system++;
		else counts.other++;
	}

	return counts;
}

/** Clips content for the one-line dry-run preview. */
export function previewOf(message: DeletableMessage, limit = 160): string {
	const flat = message.content.replace(/\s+/g, ' ').trim();

	if (!flat) return '(no text content)';

	return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
}

/** "3 messages (2 user, 1 assistant), ~4.1k characters" */
export function describeSize(counts: RoleCounts, chars: number): string {
	const parts: string[] = [];

	if (counts.user > 0) parts.push(`${counts.user} user`);
	if (counts.assistant > 0) parts.push(`${counts.assistant} assistant`);
	if (counts.system > 0) parts.push(`${counts.system} system`);
	if (counts.other > 0) parts.push(`${counts.other} other`);

	const breakdown = parts.length > 1 ? ` (${parts.join(', ')})` : '';

	return `${counts.total} message${counts.total === 1 ? '' : 's'}${breakdown}, ${formatChars(chars)}`;
}

export function formatChars(chars: number): string {
	if (chars < 1000) return `${chars} characters`;

	return `~${(chars / 1000).toFixed(1)}k characters`;
}

function buildPlan(
	all: DeletableMessage[],
	target: DeletableMessage,
	deleteIds: string[],
	options: {
		compactionPoint?: string;
		adoptInto?: { parentId: string; children: string[] };
		nextCurrentNode?: string;
		rewrites?: MessageRewrite[];
	}
): DeletionPlan {
	const unique = [...new Set(deleteIds)];
	const removed = all.filter((m) => unique.includes(m.id));

	return {
		adoptInto: options.adoptInto,
		chars: removed.reduce((total, m) => total + m.content.length, 0),
		counts: countRoles(removed),
		deleteIds: unique,
		dropsCompactionSummary: !!options.compactionPoint && unique.includes(options.compactionPoint),
		nextCurrentNode: options.nextCurrentNode,
		rewrites: options.rewrites,
		target
	};
}

/** Plan for `/delete <n>`: remove the n-th message of the active branch (1-based, oldest first) and keep the rest. Children are re-parented to its parent in its slot. Refuses the conversation root and any position off the active branch. */
export function planInPlaceDelete(
	all: DeletableMessage[],
	activePath: DeletableMessage[],
	position: number,
	options: { compactionPoint?: string; currentNodeId?: string | null } = {}
): PlanResult {
	if (activePath.length === 0) return { ok: false, reason: 'This conversation has no messages yet' };

	if (!Number.isInteger(position) || position < 1)
		return { ok: false, reason: `"${position}" is not a message number - use /delete <n> with n >= 1` };

	if (position > activePath.length)
		return {
			ok: false,
			reason: `This branch has ${activePath.length} message${
				activePath.length === 1 ? '' : 's'
			} - /delete ${activePath.length} is the newest one`
		};

	const target = activePath[position - 1];

	if (target.type === 'root')
		return { ok: false, reason: 'That is the conversation root - it cannot be deleted' };

	const root = rootMessageOf(all);
	const parentId = target.parent ?? root?.id;

	if (!parentId)
		return { ok: false, reason: 'That message has no parent to re-attach its replies to' };

	const children = target.children ?? [];
	// Only children that still exist count as adopted: a dangling id in the
	// array (a message deleted earlier by another path) must not be re-attached.
	const liveChildren = children.filter((id) => all.some((m) => m.id === id));
	const nextCurrentNode =
		options.currentNodeId && options.currentNodeId === target.id
			? liveChildren.length > 0
				? findLeafNode(all, liveChildren[0])
				: parentId
			: undefined;

	return {
		ok: true,
		plan: buildPlan(all, target, [target.id], {
			adoptInto: { children: liveChildren, parentId },
			compactionPoint: options.compactionPoint,
			nextCurrentNode
		})
	};
}

/** Plan for `/delete last <n>`: the newest n messages of the active branch. Applied through `chatStore.deleteMessage(anchorId)`, which cascades to descendants and re-points currNode, so this names the anchor and counts the cascade with `collectDescendants` (branch variants go too), not n. */
export function planTailDelete(
	all: DeletableMessage[],
	activePath: DeletableMessage[],
	count = 1,
	options: { compactionPoint?: string; currentNodeId?: string | null } = {}
): PlanResult {
	if (activePath.length === 0) return { ok: false, reason: 'This conversation has no messages yet' };

	if (!Number.isInteger(count) || count < 1)
		return { ok: false, reason: `"${count}" is not a count - use /delete last <n> with n >= 1` };

	if (count > activePath.length)
		return {
			ok: false,
			reason: `This branch has ${activePath.length} message${
				activePath.length === 1 ? '' : 's'
			}, so /delete last ${count} would empty it - use /clear for a new chat`
		};

	const anchor = activePath[activePath.length - count];
	const deleteIds = [anchor.id, ...collectDescendants(all, anchor.id)];

	return {
		ok: true,
		plan: buildPlan(all, anchor, deleteIds, { compactionPoint: options.compactionPoint })
	};
}

/** Importance heuristics for prune planning: does an old USER/ASSISTANT message look like a fact worth keeping as a message? Deterministic, regex-grade, like the tool distiller. Paths, commands, code blocks and substantial prose survive; greetings, one-word prompts and bare tool receipts do not. */
export const IMPORTANT_USER_MIN_CHARS = 200;
export const IMPORTANT_ASSISTANT_MIN_CHARS = 800;

const CODE_FENCE_RE = /```/;
const PATHISH_RE = /(^\s*\/?[\w.~-]+\/|\/(home|tmp|etc|opt|var)\/|https?:\/\/|\bdecid(ed|e|es)\b)/i;
const DECISION_RE = /\b(decid(ed|e|es)|plan|agreed|approved|chosen|option [ab]|approach|will use|should use|root cause|fix:|the fix|bug:|issue:)\b/i;

export function looksImportant(m: DeletableMessage): boolean {
	const text = typeof m.content === 'string' ? m.content : '';
	if (m.role === 'user') {
		return (
			text.length >= IMPORTANT_USER_MIN_CHARS ||
			PATHISH_RE.test(text) ||
			DECISION_RE.test(text)
		);
	}
	if (m.role === 'assistant') {
		return (
			text.length >= IMPORTANT_ASSISTANT_MIN_CHARS ||
			CODE_FENCE_RE.test(text) ||
			DECISION_RE.test(text) ||
			// any toolCalls means this assistant turn shaped state somewhere -
			// deleting it would orphan the reasoning around its tool calls
			Boolean(m.toolCalls)
		);
	}
	return false;
}

/**
 * Plan for `/prune`: drop everything older than `compactionPointId` (the `/compact` summary) and re-chain the survivors from the root through the summary.
 * The kept set is the summary and its descendants, not the active branch from the summary on: with an older sibling branch open the summary is off-path, and pruning the viewed branch would delete it.
 * Two kinds of older message are kept anyway:
 *   - SYSTEM messages: they are configuration, not history; deleting the prompt silently changed later answers.
 *   - with `keepImportant`, messages judged important (see looksImportant) stay as messages instead of folding into the summary: task statements, decisions, paths, long answers.
 * Kept messages are re-linked (see `relinkSurvivors`) so the transcript can reach them: kept turns above the summary become its ancestors, in order.
 */
export function planPruneToSummary(
	all: DeletableMessage[],
	compactionPointId: string | undefined,
	options: { currentNodeId?: string | null; keepImportant?: boolean } = {}
): PlanResult {
	if (!compactionPointId)
		return {
			ok: false,
			reason: 'This conversation has not been compacted - run /compact first, then /prune'
		};

	const summary = all.find((m) => m.id === compactionPointId);

	if (!summary)
		return {
			ok: false,
			reason:
				'The compaction summary this conversation points at no longer exists, so there is nothing safe to prune - run /compact again'
		};

	const root = rootMessageOf(all);

	if (!root) return { ok: false, reason: 'This conversation has no root message to re-attach to' };

	if (summary.id === root.id)
		return { ok: false, reason: 'The compaction summary is the conversation root - nothing to prune' };

	const keep = new Set<string>([root.id, summary.id, ...collectDescendants(all, summary.id)]);

	for (const message of all) {
		if (message.role === 'system' || (options.keepImportant && looksImportant(message))) {
			keep.add(message.id);
		}
	}

	const deleteIds = all.filter((m) => !keep.has(m.id)).map((m) => m.id);

	if (deleteIds.length === 0)
		return {
			ok: false,
			reason: options.keepImportant
				? 'Every older message is judged important \u2014 nothing safe to remove. /prune (without important-keeping) removes all of them instead.'
				: 'There is nothing older than the compaction summary to remove'
		};

	const currentNodeId = options.currentNodeId;
	const nextCurrentNode =
		currentNodeId && deleteIds.includes(currentNodeId) ? findLeafNode(all, summary.id) : undefined;

	return {
		ok: true,
		plan: buildPlan(all, summary, deleteIds, {
			nextCurrentNode,
			rewrites: relinkSurvivors(all, keep, root.id)
		})
	};
}

/** Row rewrites that reconnect what the deletion left behind. Children of a deleted row point at a missing id and are stored but invisible. Each survivor is re-attached to its nearest surviving ancestor: kept turns chain in original order (root -> system prompt -> kept turns -> summary -> what followed), and anything from a disconnected branch hangs off the root. */
function relinkSurvivors(
	all: DeletableMessage[],
	keep: Set<string>,
	rootId: string
): MessageRewrite[] {
	const byId = new Map(all.map((m) => [m.id, m]));
	const newParent = new Map<string, string | null>();

	const survivingParent = (message: DeletableMessage): string | null => {
		let current = message.parent;
		const seen = new Set<string>([message.id]);

		while (current && !seen.has(current)) {
			if (keep.has(current)) return current;

			seen.add(current);
			current = byId.get(current)?.parent ?? null;
		}

		return rootId;
	};

	for (const message of all) {
		if (!keep.has(message.id)) continue;

		newParent.set(message.id, message.id === rootId ? null : survivingParent(message));
	}

	// Children in storage order, which is chronological.
	const newChildren = new Map<string, string[]>();

	for (const id of newParent.keys()) newChildren.set(id, []);

	for (const message of all) {
		if (!keep.has(message.id) || message.id === rootId) continue;

		const parentId = newParent.get(message.id);

		if (parentId) newChildren.get(parentId)?.push(message.id);
	}

	const rewrites: MessageRewrite[] = [];

	for (const message of all) {
		if (!keep.has(message.id)) continue;

		const parent = newParent.get(message.id) ?? null;
		const children = newChildren.get(message.id) ?? [];
		const previous = message.children ?? [];
		const parentChanged = message.id !== rootId && parent !== message.parent;
		const childrenChanged =
			children.length !== previous.length || children.some((id) => !previous.includes(id));

		if (!parentChanged && !childrenChanged) continue;

		rewrites.push({
			children: childrenChanged ? children : undefined,
			id: message.id,
			parent: parentChanged && parent ? parent : undefined
		});
	}

	return rewrites;
}

/**
 * Parse `/delete` arguments (case-insensitive, extra spaces ignored):
 *   ``            -> no plan; the command prints what the two forms do
 *   `5`           -> in place, the 5th message of this branch
 *   `last`        -> tail, 1 message
 *   `last 3`      -> tail, 3 messages
 *   `... confirm` -> same, applied instead of described
 */
export type DeleteArgs =
	| { kind: 'error'; error: string }
	| { kind: 'in-place'; position: number; confirmed: boolean }
	| { kind: 'tail'; count: number; confirmed: boolean }
	| { kind: 'usage' };

export function parseDeleteArgs(raw: string): DeleteArgs {
	const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const confirmed = tokens.includes('confirm');
	const rest = tokens.filter((token) => token !== 'confirm');

	if (rest.length === 0) return { kind: 'usage' };

	if (rest[0] === 'last') {
		if (rest.length === 1) return { count: 1, confirmed, kind: 'tail' };

		if (rest.length > 2)
			return { error: `Could not read "${raw.trim()}" - try /delete last 3`, kind: 'error' };

		const count = Number(rest[1]);

		if (!Number.isInteger(count) || count < 1)
			return { error: `"${rest[1]}" is not a count - try /delete last 3`, kind: 'error' };

		return { count, confirmed, kind: 'tail' };
	}

	if (rest.length > 1)
		return {
			error: `Could not read "${raw.trim()}" - try /delete 12 or /delete last 3`,
			kind: 'error'
		};

	const position = Number(rest[0]);

	if (!Number.isInteger(position) || position < 1)
		return {
			error: `"${rest[0]}" is not a message number - try /delete 12 or /delete last 3`,
			kind: 'error'
		};

	return { confirmed, kind: 'in-place', position };
}
