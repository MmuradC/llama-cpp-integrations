import { describe, expect, it } from 'vitest';
import { justFinished, notifyText, userIsAway, waitingEvents } from '#lib/utils/notify.ts';

describe('waitingEvents', () => {
	it('announces a question, an approval and a pause once each', () => {
		expect(waitingEvents({ running: true }, { question: 'Colour?', running: true })).toEqual([
			{ detail: 'Colour?', kind: 'question' }
		]);
		expect(waitingEvents(undefined, { approval: 'exec_shell_command', running: true })).toEqual([
			{ detail: 'exec_shell_command', kind: 'approval' }
		]);
		expect(waitingEvents({ running: true }, { paused: true, running: true })).toEqual([
			{ kind: 'paused' }
		]);
	});

	it('says nothing while the same thing is still waiting', () => {
		const state = { approval: 'write_file', paused: true, question: 'Q?', running: true };

		expect(waitingEvents(state, { ...state })).toEqual([]);
	});

	it('announces the next approval after the first was answered', () => {
		expect(waitingEvents({ running: true }, { approval: 'write_file', running: true })).toHaveLength(1);
	});
});

describe('justFinished', () => {
	it('is true only when a run stops with nothing waiting', () => {
		expect(justFinished({ running: true }, { running: false })).toBe(true);
		expect(justFinished({ running: false }, { running: false })).toBe(false);
		expect(justFinished(undefined, { running: false })).toBe(false);
		expect(justFinished({ running: true }, { question: 'Q?', running: false })).toBe(false);
		expect(justFinished({ running: true }, { running: true })).toBe(false);
	});
});

describe('notifyText', () => {
	it('keeps long details short and on one line', () => {
		const text = notifyText({ detail: `line one\n${'x'.repeat(400)}`, kind: 'question' });

		expect(text.startsWith('Question: line one x')).toBe(true);
		expect(text.length).toBeLessThan(160);
		expect(text.endsWith('...')).toBe(true);
	});

	it('works without a detail', () => {
		expect(notifyText({ kind: 'question' })).toBe('A question is waiting for you.');
		expect(notifyText({ kind: 'approval' })).toBe('An approval is waiting for you.');
		expect(notifyText({ kind: 'finished' })).toBe('The reply is ready.');
	});
});

describe('userIsAway', () => {
	const watching = { activeChatId: 'a', focused: true, hidden: false };

	it('is false only for the chat on a visible, focused page', () => {
		expect(userIsAway(watching, 'a')).toBe(false);
		expect(userIsAway(watching, 'b')).toBe(true);
		expect(userIsAway({ ...watching, hidden: true }, 'a')).toBe(true);
		expect(userIsAway({ ...watching, focused: false }, 'a')).toBe(true);
	});
});
