import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostToolsService } from '#lib/services/host-tools.service.ts';
import { otherMachine, runsOnServer, wrongMachineMessage } from '#lib/utils/host-tools.ts';

const devices = [
	{ kind: 'local', name: 'server' },
	{ kind: 'ssh', name: 'desktop' }
];

describe('otherMachine', () => {
	it('names both machines for a chat set to a remote device', () => {
		expect(otherMachine('desktop', devices)).toEqual({ device: 'desktop', host: 'server' });
	});

	it('is null for the host, an unset device and a browser label', () => {
		expect(otherMachine('server', devices)).toBeNull();
		expect(otherMachine(null, devices)).toBeNull();
		expect(otherMachine('linux-armv81-firefox-99e5', devices)).toBeNull();
	});

	it('is null when the host is unknown', () => {
		expect(otherMachine('desktop', [{ kind: 'ssh', name: 'desktop' }])).toBeNull();
	});
});

describe('runsOnServer', () => {
	it('covers server tools and the browser tools that read through the server', () => {
		expect(runsOnServer('exec_shell_command', 'server')).toBe(true);
		expect(runsOnServer('file_restore', 'browser')).toBe(true);
		expect(runsOnServer('read_media', 'browser')).toBe(true);
	});

	it('leaves MCP, memory and browser info tools alone', () => {
		expect(runsOnServer('remote_exec', 'mcp')).toBe(false);
		expect(runsOnServer('memory_save', 'browser')).toBe(false);
		expect(runsOnServer('get_info', 'browser')).toBe(false);
		expect(runsOnServer('read_file', null)).toBe(false);
	});
});

describe('wrongMachineMessage', () => {
	const machine = { device: 'desktop', host: 'server' };

	it('says why and which remote tool to use instead', () => {
		const text = wrongMachineMessage('exec_shell_command', machine, '/home/m/repo');

		expect(text).toContain('/home/m/repo is on "desktop"');
		expect(text).toContain('remote_exec with device="desktop" and cwd="/home/m/repo"');
		expect(text).not.toContain('[exit code');
		expect(wrongMachineMessage('read_file', machine, '/x')).toContain('remote_read');
		expect(wrongMachineMessage('write_file', machine, '/x')).toContain('remote_write');
		expect(wrongMachineMessage('grep_search', machine, '/x')).toContain('remote_list');
	});
});

describe('HostToolsService.refusal', () => {
	let chatDevice: string | null;
	const urls: string[] = [];

	beforeEach(() => {
		chatDevice = 'desktop';
		urls.length = 0;
		HostToolsService.invalidate();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);

				const body = url.includes('chat-device') ? { device: chatDevice } : { devices };

				return new Response(JSON.stringify(body));
			})
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('refuses when the chat folder is on another machine', async () => {
		const text = await HostToolsService.refusal('exec_shell_command', { cwd: '/home/m/repo', id: 'c 1' });

		expect(text).toContain('remote_exec');
		expect(urls[0]).toContain('/api/store/chat-device?chat=c%201');
	});

	it('runs the tool for the host machine or a chat without a folder', async () => {
		chatDevice = 'server';
		expect(await HostToolsService.refusal('read_file', { cwd: '/x', id: 'c' })).toBeNull();

		urls.length = 0;
		expect(await HostToolsService.refusal('read_file', { id: 'c' })).toBeNull();
		expect(urls).toHaveLength(0);
	});

	it('falls back to the conversation row when the panel map has no entry', async () => {
		chatDevice = null;

		expect(await HostToolsService.refusal('read_file', { cwd: '/x', id: 'c', toolDevice: 'desktop' })).toContain(
			'remote_read'
		);
		expect(await HostToolsService.refusal('read_file', { cwd: '/x', id: 'c' })).toBeNull();
	});

	it('runs the tool when the panel cannot be reached', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('down'))));

		expect(await HostToolsService.refusal('read_file', { cwd: '/x', id: 'c', toolDevice: 'desktop' })).toBeNull();
	});
});
