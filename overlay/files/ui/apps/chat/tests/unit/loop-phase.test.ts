import { describe, expect, it } from 'vitest';
import { describePhase } from '#lib/utils/loop-phase.ts';

describe('describePhase', () => {
	it('says nothing when nothing runs', () => {
		expect(describePhase(null, { elapsedSec: 0 })).toBeNull();
	});

	it('names what each phase waits for, with how long', () => {
		expect(describePhase('model', { elapsedSec: 7.9 })).toBe('Waiting for the model - 7 s');
		expect(describePhase('backup', { elapsedSec: 12 })).toBe('Backing up the file before the edit - 12 s');
		expect(describePhase('tool', { elapsedSec: 75, executingToolName: 'edit_file' })).toBe('Running edit_file - 1 min 15 s');
		expect(describePhase('tool', { elapsedSec: 1 })).toBe('Running the tool - 1 s');
		expect(describePhase('device', { elapsedSec: 0 })).toContain('machine');
		expect(describePhase('permission', { elapsedSec: 0 })).toContain('permission');
	});

	it('puts the user first when a card is waiting for them', () => {
		expect(describePhase('permission', { elapsedSec: 4, pendingPermissionTool: 'exec_shell_command' })).toBe(
			'Waiting for you: allow exec_shell_command?'
		);
		expect(describePhase(null, { elapsedSec: 0, pendingQuestion: true })).toBe('Waiting for your answer');
		expect(describePhase('model', { elapsedSec: 0, pendingContinue: true })).toBe('Waiting for you to continue');
	});
});
