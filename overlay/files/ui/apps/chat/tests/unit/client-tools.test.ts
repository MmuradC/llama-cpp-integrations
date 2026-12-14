import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	ASK_USER_MAX_OPTIONS,
	CLIENT_TOOL,
	CLIENT_TOOLS_SAFE,
	CLIENT_TOOLS_SHELL,
	CLIENT_TOOLS_WRITE,
	backupCommand,
	buildClientToolDefinitions,
	isClientTool,
	isValidBackupId,
	listBackupsCommand,
	parseAskUserArgs,
	restoreCommand,
	shellQuote
} from '#lib/utils/client-tools.ts';

describe('tool definitions', () => {
	const defs = buildClientToolDefinitions();

	it('defines every client tool exactly once', () => {
		const names = defs.map((d) => d.function.name);

		expect(new Set(names).size).toBe(names.length);
		expect(new Set(names)).toEqual(new Set(Object.values(CLIENT_TOOL)));
	});

	it('requires the right arguments', () => {
		const byName = Object.fromEntries(defs.map((d) => [d.function.name, d.function.parameters as never]));

		expect((byName.memory_save as { required: string[] }).required).toEqual([
			'name',
			'description',
			'type',
			'body'
		]);
		expect((byName.ask_user as { required: string[] }).required).toEqual(['question', 'options']);
	});

	it('puts every tool in exactly one permission class', () => {
		for (const name of Object.values(CLIENT_TOOL)) {
			const classes = [CLIENT_TOOLS_SAFE, CLIENT_TOOLS_WRITE, CLIENT_TOOLS_SHELL];

			expect(classes.filter((set) => set.has(name))).toHaveLength(1);
		}
	});

	it('recognizes client tools by name', () => {
		expect(isClientTool('memory_save')).toBe(true);
		expect(isClientTool('read_file')).toBe(false);
	});
});

describe('parseAskUserArgs', () => {
	it('accepts a question with options', () => {
		expect(parseAskUserArgs({ options: ['a', 'b'], question: ' Which? ' })).toEqual({
			multi: false,
			options: ['a', 'b'],
			question: 'Which?'
		});
	});

	it('drops blanks and duplicates, and needs two options', () => {
		expect(parseAskUserArgs({ options: ['a', ' a ', ''], question: 'q' })).toHaveProperty('error');
	});

	it('requires a question', () => {
		expect(parseAskUserArgs({ options: ['a', 'b'] })).toHaveProperty('error');
	});

	it('caps the number of options and reads multi_select', () => {
		const options = Array.from({ length: 12 }, (_, i) => `o${i}`);
		const parsed = parseAskUserArgs({ multi_select: true, options, question: 'q' });

		expect(parsed).toMatchObject({ multi: true });
		expect((parsed as { options: string[] }).options).toHaveLength(ASK_USER_MAX_OPTIONS);
	});
});

describe('shellQuote', () => {
	it('keeps awkward paths as one literal word', () => {
		const out = execFileSync('sh', ['-c', `printf %s ${shellQuote("it's a $weird `path`; rm -rf /")}`]);

		expect(out.toString()).toBe("it's a $weird `path`; rm -rf /");
	});
});

describe('file backup commands (real shell)', () => {
	const home = mkdtempSync(join(tmpdir(), 'undo-home-'));
	const dir = mkdtempSync(join(tmpdir(), 'undo-work-'));
	const file = join(dir, "my file's.txt");
	const run = (command: string) =>
		execFileSync('sh', ['-c', command], { cwd: dir, env: { ...process.env, HOME: home } })
			.toString()
			.trim();

	it('does nothing for a file that does not exist yet', () => {
		expect(run(backupCommand(join(dir, 'new.txt')))).toBe('');
	});

	it('backs up, lists and restores, one step at a time', () => {
		writeFileSync(file, 'v1');

		const id1 = run(backupCommand(file));

		expect(isValidBackupId(id1)).toBe(true);

		writeFileSync(file, 'v2');

		const id2 = run(backupCommand(file));

		writeFileSync(file, 'v3');

		expect(run(listBackupsCommand(file)).split('\n')).toHaveLength(2);

		// undo twice: v3 -> v2 -> v1, each restore consuming its backup
		expect(run(restoreCommand(file, null))).toContain(id2);
		expect(readFileSync(file, 'utf8')).toBe('v2');
		expect(run(restoreCommand(file, null))).toContain(id1);
		expect(readFileSync(file, 'utf8')).toBe('v1');
		expect(() => run(restoreCommand(file, null))).toThrow();

		// each restore kept the version it replaced as a safety copy: redo by id
		const kinds = run(listBackupsCommand(file)).split('\n').map((line) => line.split('\t'));

		expect(kinds.every(([, , kind]) => kind === 'safety')).toBe(true);
		expect(kinds).toHaveLength(2);

		const newestSafety = kinds[0][0];

		expect(run(restoreCommand(file, newestSafety))).toContain(newestSafety);
		expect(readFileSync(file, 'utf8')).toBe('v2');
	});

	it('shows the kind of each backup', () => {
		const other = join(dir, 'kinds.txt');

		writeFileSync(other, 'a');
		run(backupCommand(other));
		writeFileSync(other, 'b');

		expect(run(listBackupsCommand(other)).split('\t')[2]).toBe('edit');
	});

	it('refuses an unknown or foreign backup id', () => {
		const other = join(dir, 'other.txt');

		writeFileSync(other, 'x');

		const otherId = run(backupCommand(other));

		expect(() => run(restoreCommand(file, '1-2'))).toThrow();
		expect(() => run(restoreCommand(file, otherId))).toThrow();
	});

	it('reports no backups for an untouched file', () => {
		expect(run(listBackupsCommand(join(dir, 'never.txt')))).toBe('');
	});

	it('validates ids', () => {
		expect(isValidBackupId('1700000000000-123')).toBe(true);
		expect(isValidBackupId('../x')).toBe(false);
		expect(isValidBackupId('1-2; rm')).toBe(false);
	});
});
