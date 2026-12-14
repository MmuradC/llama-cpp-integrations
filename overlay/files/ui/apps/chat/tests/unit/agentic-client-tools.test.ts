import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The turns the fake model plays, one entry per ChatService.sendMessage call.
type Turn = { content?: string; toolCalls?: unknown[] };
let script: Turn[] = [];
let sentToModel: { content?: unknown; role: string }[][] = [];
const shellCalls: string[] = [];
const toolOrder: string[] = [];

const call = (id: string, name: string, args: Record<string, unknown>) => ({
	function: { arguments: JSON.stringify(args), name },
	id,
	type: 'function'
});

vi.mock('#lib/services/index.ts', () => ({
	ChatService: {
		normalizeMessagesForApi: vi.fn(async (messages: unknown[]) => messages),
		sendMessage: vi.fn(async (messages: never[], options: Record<string, (...a: unknown[]) => void>) => {
			sentToModel.push(JSON.parse(JSON.stringify(messages)));

			const turn = script.shift() ?? {};

			if (turn.content) options.onChunk?.(turn.content);
			if (turn.toolCalls) options.onToolCallChunk?.(JSON.stringify(turn.toolCalls));

			options.onModel?.('test-model');
			options.onComplete?.(turn.content ?? '', undefined, { predicted_n: 1, prompt_n: 1 }, turn.toolCalls);
		})
	}
}));
vi.mock('#lib/services/tools.service.ts', () => ({
	ToolsService: {
		executeTool: vi.fn(async (name: string, params: Record<string, unknown>) => {
			toolOrder.push(name);

			if (name === 'exec_shell_command') shellCalls.push(String(params.command));

			return { content: 'ok', isError: false };
		})
	}
}));
const memory = {
	forget: vi.fn(async (name: string) => ({ name })),
	list: vi.fn(async () => []),
	read: vi.fn(async () => ({ body: 'b', description: 'd', type: 'user' })),
	save: vi.fn(async (note: { name: string }) => ({ created: true, name: note.name }))
};
vi.mock('#lib/services/memory.service.ts', () => ({ MemoryService: memory }));
let refusal: string | null = null;
const refusalCheck = vi.fn(async (_tool: string, _chat: unknown) => refusal);
vi.mock('#lib/services/host-tools.service.ts', () => ({ HostToolsService: { refusal: refusalCheck } }));
vi.mock('#lib/services/read-media.service.ts', () => ({ ReadMediaService: {} }));
vi.mock('#lib/services/sandbox.service.ts', () => ({ SandboxService: {} }));
vi.mock('#lib/stores/conversations/index.svelte.ts', () => ({
	conversationsStore: {
		activeConversation: { cwd: '/work', id: 'c1' },
		onConversationsDeleted: vi.fn(),
		preferences: { policyEnabledServerIds: () => [] }
	}
}));
vi.mock('#lib/stores/mcp/index.svelte.ts', () => ({
	mcpStore: { acquireConnection: vi.fn(), hasEnabledServers: () => false, releaseConnection: vi.fn(async () => {}) }
}));
vi.mock('#lib/stores/models/index.svelte.ts', () => ({
	modelsStore: {
		models: [{ model: 'test-model' }],
		props: { getModelContextSize: () => 0, modelSupportsAudio: () => false, modelSupportsVision: () => false },
		selectedModelName: 'test-model'
	}
}));
vi.mock('#lib/stores/settings/index.svelte.ts', () => ({ settingsStore: { config: {}, getConfig: () => undefined } }));
const browserTools = new Set(['ask_user', 'memory_save', 'memory_read', 'file_backups', 'file_restore']);
vi.mock('#lib/stores/tools.svelte.ts', () => ({
	toolsStore: {
		browserTools: [],
		customTools: [],
		disabledToolCategories: [],
		disabledTools: [],
		// the harness runs only the tools the model was offered
		getEnabledToolsForLLM: () =>
			[
				'ask_user',
				'memory_save',
				'memory_read',
				'file_backups',
				'file_restore',
				'exec_shell_command',
				'write_file',
				'edit_file',
				'read_file'
			].map((name) => ({ function: { name, parameters: {} }, type: 'function' })),
		getPermissionKey: (name: string) => name,
		getToolServerLabel: () => 'label',
		getToolSource: (name: string) => (browserTools.has(name) ? 'browser' : 'server'),
		serverTools: [{ tool: 'write_file' }]
	}
}));
vi.mock('#lib/stores/permission-mode.svelte.ts', () => ({ permissionModeStore: { getModeFor: () => 'auto' } }));
vi.mock('#lib/stores/permissions.svelte.ts', () => ({ permissionsStore: { hasTool: () => false } }));
vi.mock('svelte-sonner', () => ({ toast: { warning: vi.fn() } }));

async function run(turns: Turn[], whileRunning?: (store: Awaited<ReturnType<typeof load>>) => Promise<void>) {
	script = [...turns];
	sentToModel = [];
	shellCalls.length = 0;
	toolOrder.length = 0;

	const store = await load();
	const toolResults: string[] = [];
	const done = store.runAgenticFlow({
		callbacks: {
			createAssistantMessage: vi.fn(async () => {}),
			createToolResultMessage: vi.fn(async (_id: string, content: string) => {
				toolResults.push(content);

				return {} as never;
			}),
			onAssistantTurnComplete: vi.fn(async () => {}),
			onFlowComplete: vi.fn()
		} as never,
		conversationId: 'c1',
		messages: [{ content: 'go', role: 'user' }] as never,
		options: { model: 'test-model' } as never
	});

	if (whileRunning) await whileRunning(store);

	const result = await done;

	if (result.error) throw result.error;

	return { toolResults };
}

async function load() {
	return (await import('#lib/stores/agentic/index.svelte.ts')).agenticStore;
}

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 5000): Promise<T> {
	const t0 = Date.now();

	while (Date.now() - t0 < ms) {
		const value = fn();

		if (value) return value;

		await new Promise((r) => setTimeout(r, 20));
	}

	throw new Error('timed out waiting');
}

describe('agentic loop: panel client tools', { timeout: 30_000 }, () => {
	// the store's module graph is large: load it once, outside the tests' own time limit
	beforeAll(async () => {
		await load();
	}, 120_000);

	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		Object.values(memory).forEach((fn) => fn.mockClear());
		refusal = null;
		refusalCheck.mockClear();
	});

	it('ask_user waits for the card and feeds the answer back to the model', async () => {
		const { toolResults } = await run(
			[
				{ toolCalls: [call('q1', 'ask_user', { options: ['Blue', 'Red'], question: 'Colour?' })] },
				{ content: 'Blue it is.' }
			],
			async (store) => {
				const pending = await waitFor(() => store.getPendingQuestion('c1'));

				expect(pending.question).toBe('Colour?');
				expect(pending.options).toEqual(['Blue', 'Red']);
				store.resolveQuestion('c1', ['Blue']);
			}
		);

		expect(toolResults.at(-1)).toBe('The user answered: Blue');
		expect(sentToModel).toHaveLength(2);
	});

	it('a skipped question tells the model so', async () => {
		const { toolResults } = await run(
			[{ toolCalls: [call('q1', 'ask_user', { options: ['a', 'b'], question: 'Q?' })] }, { content: 'ok' }],
			async (store) => {
				await waitFor(() => store.getPendingQuestion('c1'));
				store.resolveQuestion('c1', null);
			}
		);

		expect(toolResults.at(-1)).toContain('dismissed');
	});

	it('a malformed ask_user call is an error result, not a hang', async () => {
		const { toolResults } = await run([
			{ toolCalls: [call('q1', 'ask_user', { options: ['only-one'], question: 'Q?' })] },
			{ content: 'ok' }
		]);

		expect(toolResults.at(-1)).toContain('at least 2');
	});

	it('memory_save goes to the memory service', async () => {
		const { toolResults } = await run([
			{
				toolCalls: [
					call('m1', 'memory_save', { body: 'Likes Turkish', description: 'language', name: 'lang', type: 'user' })
				]
			},
			{ content: 'saved' }
		]);

		expect(memory.save).toHaveBeenCalledWith({ body: 'Likes Turkish', description: 'language', name: 'lang', type: 'user' });
		expect(toolResults.at(-1)).toBe('Saved memory "lang".');
	});

	it('memory_save rejects an unknown type before calling the service', async () => {
		const { toolResults } = await run([
			{ toolCalls: [call('m1', 'memory_save', { body: 'b', description: 'd', name: 'n', type: 'weird' })] },
			{ content: 'x' }
		]);

		expect(memory.save).not.toHaveBeenCalled();
		expect(toolResults.at(-1)).toContain('type must be one of');
	});

	it('write_file is backed up first, edit tools only', async () => {
		await run([
			{ toolCalls: [call('w1', 'write_file', { content: 'new', path: 'a.txt' })] },
			{ content: 'written' }
		]);

		expect(toolOrder.slice(0, 2)).toEqual(['exec_shell_command', 'write_file']);
		expect(shellCalls[0]).toContain("p='a.txt'");
		expect(shellCalls[0]).toContain('llama-undo');
	});

	it('other server tools are not backed up', async () => {
		await run([{ toolCalls: [call('r1', 'read_file', { path: 'a.txt' })] }, { content: 'read' }]);

		expect(shellCalls).toHaveLength(0);
	});

	it('a built-in tool for a folder on another machine is answered, not run', async () => {
		refusal = 'Not run: use remote_exec';

		const { toolResults } = await run([
			{
				toolCalls: [
					call('x1', 'exec_shell_command', { command: 'echo ok' }),
					call('w1', 'write_file', { content: 'new', path: 'a.txt' }),
					call('u1', 'file_restore', { path: 'a.txt' })
				]
			},
			{ content: 'understood' }
		]);

		// neither the tools nor the pre-edit backup reached the server
		expect(toolOrder).toEqual([]);
		expect(toolResults).toEqual([refusal, refusal, refusal]);
		expect(refusalCheck).toHaveBeenCalledWith('exec_shell_command', { cwd: '/work', id: 'c1' });
		expect(sentToModel).toHaveLength(2);
	});

	it('tools that do not run on the server are never checked', async () => {
		refusal = 'Not run';

		await run([{ toolCalls: [call('m1', 'memory_read', { name: 'n' })] }, { content: 'ok' }]);

		expect(refusalCheck).not.toHaveBeenCalled();
		expect(memory.read).toHaveBeenCalled();
	});
});
