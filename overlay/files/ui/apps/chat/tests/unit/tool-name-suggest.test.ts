import { describe, expect, it } from 'vitest';
import { suggestToolNames } from '#lib/utils/tool-name-suggest.ts';

const tools = ['exec_shell_command', 'read_file', 'write_file', 'find_gameobjects', 'manage_scene'];

describe('suggestToolNames', () => {
	it('suggests the real tool for a near miss', () => {
		expect(suggestToolNames('find_game_objects', tools)).toContain('find_gameobjects');
	});

	it('matches on shared words', () => {
		expect(suggestToolNames('shell_command', tools)).toContain('exec_shell_command');
	});

	it('returns nothing when nothing is close', () => {
		expect(suggestToolNames('zzzz', tools)).toBe('');
	});

	it('returns nothing without candidates', () => {
		expect(suggestToolNames('read_file', [])).toBe('');
	});

	it('caps the list', () => {
		const many = Array.from({ length: 20 }, (_, i) => `read_file_${i}`);
		const text = suggestToolNames('read_file', many);

		expect(text.split(',').length).toBeLessThanOrEqual(5);
	});
});
