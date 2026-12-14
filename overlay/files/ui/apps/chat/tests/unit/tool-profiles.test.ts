import { describe, expect, it } from 'vitest';
import {
	formatSummary,
	isEnabled,
	isProfileName,
	mcpServerKey,
	planProfile,
	planServers,
	summarize,
	tokensOf,
	type ProfileEntry
} from '../../../../../panel/frontend/chat-commands/tool-profiles';

const entry = (over: Partial<ProfileEntry> & { key: string; source: string }): ProfileEntry => ({
	chars: 700,
	name: over.key,
	...over
});

const entries: ProfileEntry[] = [
	entry({ key: 'server:read_file', source: 'server' }),
	entry({ key: 'server:exec_shell_command', source: 'server' }),
	entry({ key: 'browser:memory_save', source: 'browser' }),
	entry({ chars: 90_000, key: 'mcp-gimp:a', serverId: 'gimp', serverName: 'GIMP', source: 'mcp' }),
	entry({ chars: 90_000, key: 'mcp-gimp:b', serverId: 'gimp', serverName: 'GIMP', source: 'mcp' }),
	entry({ key: 'mcp-git:status', serverId: 'git', serverName: 'Git', source: 'mcp' }),
	entry({ key: 'custom:thing', source: 'custom' })
];

describe('profiles', () => {
	it('full switches nothing off', () => {
		expect(planProfile('full')).toEqual({ disabledToolCategories: [], disabledTools: [] });
		expect(summarize(entries, planProfile('full')).count).toBe(7);
	});

	it('core keeps built-in and browser tools only', () => {
		const summary = summarize(entries, planProfile('core'));

		expect(summary.bySource).toEqual({ browser: 1, server: 2 });
	});

	it('chat keeps only the browser (panel) tools', () => {
		expect(summarize(entries, planProfile('chat')).bySource).toEqual({ browser: 1 });
	});

	it('off keeps nothing', () => {
		expect(summarize(entries, planProfile('off')).count).toBe(0);
	});

	it('recognizes profile names', () => {
		expect(isProfileName('core')).toBe(true);
		expect(isProfileName('only')).toBe(false);
	});
});

describe('only <servers>', () => {
	const servers = [
		{ id: 'gimp', name: 'GIMP' },
		{ id: 'git', name: 'Git' },
		{ id: 'files', name: 'Files' }
	];

	it('keeps the named servers and switches the others off by their group key', () => {
		const plan = planServers(['git'], servers);

		expect('error' in plan).toBe(false);
		expect((plan as { disabledTools: string[] }).disabledTools).toEqual([
			mcpServerKey('gimp'),
			mcpServerKey('files')
		]);
	});

	it('matches by display name and prefix, case-insensitively', () => {
		const plan = planServers(['GI'], servers) as { disabledTools: string[] };

		expect(plan.disabledTools).toEqual([mcpServerKey('files')]);
	});

	it('the resulting policy leaves built-in tools and just those servers', () => {
		const plan = planServers(['git'], servers) as never;
		const summary = summarize(entries, plan);

		expect(summary.bySource).toEqual({ browser: 1, mcp: 1, server: 2 });
	});

	it('names what it could not match', () => {
		expect(planServers(['nope'], servers)).toEqual({ error: 'No MCP server matches: nope' });
	});
});

describe('summary', () => {
	it('estimates tokens and names the heaviest MCP servers', () => {
		const summary = summarize(entries, planProfile('full'));

		expect(summary.tokens).toBe(tokensOf(700 * 5 + 180_000));
		expect(summary.heaviest[0].name).toBe('GIMP');

		const text = formatSummary(summary);

		expect(text).toContain('7 tools on');
		expect(text).toContain('Heaviest MCP: GIMP (2 tools');
	});

	it('reports an empty set plainly', () => {
		expect(formatSummary(summarize(entries, planProfile('off')))).toContain('0 tools on (none)');
	});

	it('isEnabled follows the own key too', () => {
		expect(
			isEnabled(entries[0], { disabledToolCategories: [], disabledTools: ['server:read_file'] })
		).toBe(false);
	});
});
