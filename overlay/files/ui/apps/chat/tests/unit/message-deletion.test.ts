import {
	type DeletableMessage,
	type MessageRewrite,
	planPruneToSummary} from '../../../../../panel/frontend/chat-commands/message-deletion';
import { describe, expect, it } from 'vitest';

/**
 * `/compact`'s auto-prune writes the summary and removes the routine messages it replaced. It must not:
 *   - delete the conversation's SYSTEM message (configuration, not history; streamChatCompletion keeps it in front of the trimmed history);
 *   - leave kept messages pointing at a parent that no longer exists: the transcript is the path from a leaf to the root, so such a message is stored but sent to nobody, while the toast said "kept N important ones".
 */

function message(
	id: string,
	parent: string | null,
	role: string,
	content: string,
	type = 'text'
): DeletableMessage {
	return { children: [], content, id, parent, role, timestamp: 0, type };
}

function link(all: DeletableMessage[]): DeletableMessage[] {
	for (const m of all) m.children = all.filter((c) => c.parent === m.id).map((c) => c.id);

	return all;
}

/** Applies a plan the way applyPrune does: every delete, then every rewrite. */
function apply(
	all: DeletableMessage[],
	plan: { deleteIds: string[]; rewrites?: MessageRewrite[] }
): DeletableMessage[] {
	const deleted = new Set(plan.deleteIds);
	const rows = new Map<string, DeletableMessage>();

	for (const m of all) {
		if (deleted.has(m.id)) continue;

		rows.set(m.id, { ...m, children: [...m.children] });
	}

	for (const rewrite of plan.rewrites ?? []) {
		const row = rows.get(rewrite.id);

		expect(row, `rewrite targets a deleted row: ${rewrite.id}`).toBeDefined();

		if (!row) continue;

		if (rewrite.parent !== undefined) row.parent = rewrite.parent;

		if (rewrite.children !== undefined) row.children = [...rewrite.children];
	}

	return [...rows.values()];
}

/** The visible transcript: parents followed from the leaf back to the root. */
function transcript(rows: DeletableMessage[], leaf: string): string[] {
	const byId = new Map(rows.map((m) => [m.id, m] as const));
	const path: string[] = [];
	const seen = new Set<string>();

	let current: string | null = leaf;

	while (current && !seen.has(current)) {
		seen.add(current);
		const row = byId.get(current);

		if (!row) break;

		path.push(row.id);
		current = row.parent;
	}

	return path.reverse();
}

/** Every parent/child id a survivor still references must itself survive. */
function danglingReferences(rows: DeletableMessage[]): string[] {
	const ids = new Set(rows.map((m) => m.id));
	const byId = new Map(rows.map((m) => [m.id, m] as const));
	const dangling: string[] = [];

	for (const row of rows) {
		if (row.parent !== null && !ids.has(row.parent)) dangling.push(`${row.id} -> ${row.parent}`);

		for (const childId of row.children) {
			if (!ids.has(childId)) dangling.push(`${row.id} -> ${childId}`);
		}

		if (row.parent === null) continue;

		const parent = byId.get(row.parent);

		if (parent && !parent.children.includes(row.id)) {
			dangling.push(`${row.id} missing from ${parent.id}.children`);
		}
	}

	return dangling;
}

describe('planPruneToSummary', () => {
	it('keeps the system prompt and the important turns, and keeps them reachable', () => {
		const all = link([
			message('root', null, 'user', '', 'root'),
			message('sys', 'root', 'system', 'You are terse and never use emoji.'),
			message('u1', 'sys', 'user', 'x'.repeat(300)),
			message('a1', 'u1', 'assistant', 'y'.repeat(900)),
			message('u2', 'a1', 'user', 'hi'),
			message('a2', 'u2', 'assistant', 'hello'),
			message('a3', 'a2', 'assistant', 'welcome'),
			message('summary', 'a3', 'user', 'SUMMARY')
		]);
		const result = planPruneToSummary(all, 'summary', {
			currentNodeId: 'summary',
			keepImportant: true
		});

		expect(result.ok).toBe(true);

		if (!result.ok) return;

		expect(result.plan.deleteIds).toEqual(['u2', 'a2', 'a3']);

		const rows = apply(all, result.plan);

		expect(rows.map((r) => r.id)).toEqual(['root', 'sys', 'u1', 'a1', 'summary']);
		expect(transcript(rows, 'summary')).toEqual(['root', 'sys', 'u1', 'a1', 'summary']);
		expect(danglingReferences(rows)).toEqual([]);
	});

	it('never deletes a system message, even without keepImportant', () => {
		const all = link([
			message('root', null, 'user', '', 'root'),
			message('sys', 'root', 'system', 'You are terse.'),
			message('u1', 'sys', 'user', 'x'.repeat(300)),
			message('a1', 'u1', 'assistant', 'y'.repeat(900)),
			message('summary', 'a1', 'user', 'SUMMARY'),
			message('u4', 'summary', 'user', 'next question')
		]);
		const result = planPruneToSummary(all, 'summary', { currentNodeId: 'u4' });

		expect(result.ok).toBe(true);

		if (!result.ok) return;

		expect(result.plan.deleteIds).toEqual(['u1', 'a1']);

		const rows = apply(all, result.plan);

		expect(rows.map((r) => r.id)).toEqual(['root', 'sys', 'summary', 'u4']);
		expect(transcript(rows, 'u4')).toEqual(['root', 'sys', 'summary', 'u4']);
		expect(danglingReferences(rows)).toEqual([]);
	});

	it('chains a kept turn under the nearest surviving ancestor instead of a deleted row', () => {
		const all = link([
			message('root', null, 'user', '', 'root'),
			message('sys', 'root', 'system', 'sys'),
			message('u1', 'sys', 'user', 'short'),
			message('a1', 'u1', 'assistant', 'done ' + 'z'.repeat(900)),
			message('u2', 'a1', 'user', 'hi'),
			message('summary', 'u2', 'user', 'SUMMARY')
		]);
		const result = planPruneToSummary(all, 'summary', {
			currentNodeId: 'summary',
			keepImportant: true
		});

		expect(result.ok).toBe(true);

		if (!result.ok) return;

		const rows = apply(all, result.plan);
		const a1 = rows.find((r) => r.id === 'a1');

		// u1 was routine and is gone, but a1 is the kept turn the summary hangs off, so the two stay chained under the system prompt: readable above the summary, never a dangling pointer.
		expect(a1?.parent).toBe('sys');
		expect(rows.find((r) => r.id === 'sys')?.children).toEqual(['a1']);
		expect(transcript(rows, 'summary')).toEqual(['root', 'sys', 'a1', 'summary']);
		expect(danglingReferences(rows)).toEqual([]);
	});

	it('refuses when there is nothing older than the summary', () => {
		const all = link([
			message('root', null, 'user', '', 'root'),
			message('summary', 'root', 'user', 'SUMMARY')
		]);
		const result = planPruneToSummary(all, 'summary', { keepImportant: true });

		expect(result.ok).toBe(false);
	});

	it('refuses a dangling compaction pointer', () => {
		const all = link([message('root', null, 'user', '', 'root')]);

		expect(planPruneToSummary(all, 'gone').ok).toBe(false);
		expect(planPruneToSummary(all, undefined).ok).toBe(false);
	});
});
