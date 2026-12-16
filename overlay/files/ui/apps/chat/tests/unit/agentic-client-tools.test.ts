// The agentic flow with the panel's extension on: its browser-side tools (ask_user, memory, undo)
// run through the app's `tools` point, edits are backed up first, and a call for a folder on
// another machine is answered instead of run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/services/database.service.ts', () => ({
	DatabaseService: { createMessageBranch: vi.fn(), updateCurrentNode: vi.fn() }
}));
vi.mock('#lib/utils/cap-img-size.ts', () => ({ capImageDataUrlSize: async (url: string) => url }));

import { activateBuiltInTools } from '../helpers/built-in-tools';
import { panelToolProvider } from '@mcp-panel/extension/tools';
import { MessageRole, ToolSource } from '#lib/enums/index.ts';
import { extensions } from '#lib/extensions/index.ts';
import { ChatService } from '#lib/services/chat.service.ts';
import { HostToolsService } from '#lib/services/host-tools.service.ts';
import { MemoryService } from '#lib/services/memory.service.ts';
import { ToolsService } from '#lib/services/tools.service.ts';
import { agentMode } from '#lib/stores/agent-mode.svelte.ts';
import { agenticStore } from '#lib/stores/agentic/index.svelte.ts';
import { permissionsStore } from '#lib/stores/permissions.svelte.ts';
import { toolsStore } from '#lib/stores/tools.svelte.ts';
import type { AgenticFlowCallbacks } from '#lib/types/agentic.js';
import type { ApiChatMessageData } from '#lib/types/api.js';
import type { DatabaseMessage } from '#lib/types/database.js';

const CONV = 'c1';
const PANEL_TOOLS = new Set(['ask_user', 'memory_save', 'memory_read', 'file_backups', 'file_restore']);

const call = (id: string, name: string, args: Record<string, unknown>) => ({
	function: { arguments: JSON.stringify(args), name },
	id,
	type: 'function'
});

type StreamOptions = { onChunk?: (c: string) => void; onToolCallChunk?: (s: string) => void };

// each request plays the next scripted turn; returns what every request was sent
function mockTurns(...turns: ((options: StreamOptions) => void)[]): ApiChatMessageData[][] {
	const requests: ApiChatMessageData[][] = [];

	vi.spyOn(ChatService, 'sendMessage').mockImplementation(async (messages, options) => {
		requests.push(structuredClone(messages) as ApiChatMessageData[]);
		turns[requests.length - 1]?.(options as StreamOptions);
	});

	return requests;
}

const toolTurn =
	(...calls: ReturnType<typeof call>[]) =>
	(options: StreamOptions) =>
		options.onToolCallChunk?.(JSON.stringify(calls));

function mockTools(...names: string[]) {
	vi.spyOn(toolsStore, 'getEnabledToolsForLLM').mockReturnValue(
		names.map((name) => ({ function: { name, parameters: {} }, type: 'function' }))
	);
	vi.spyOn(toolsStore, 'getToolSource').mockImplementation((name) =>
		PANEL_TOOLS.has(name) ? ToolSource.PANEL : ToolSource.SERVER
	);
}

function recorder() {
	let nextId = 0;
	const results: string[] = [];
	const callbacks: AgenticFlowCallbacks = {
		createAssistantMessage: async () => ({ id: `m${nextId++}` }) as DatabaseMessage,
		createToolResultMessage: async (_id, content) => {
			results.push(content);

			return { id: `m${nextId++}` } as DatabaseMessage;
		},
		onAssistantTurnComplete: async () => {},
		onFlowComplete: () => {},
		updateToolResultMessage: async () => {}
	};

	return { callbacks, results };
}

const flow = (callbacks: AgenticFlowCallbacks) =>
	agenticStore.runAgenticFlow({
		callbacks,
		conversationId: CONV,
		messages: [{ content: 'go', role: MessageRole.USER }]
	});

async function waitFor<T>(fn: () => T | null | undefined | false): Promise<T> {
	for (let i = 0; i < 250; i++) {
		const value = fn();

		if (value) return value;

		await new Promise((resolve) => setTimeout(resolve, 20));
	}

	throw new Error('timed out waiting');
}

// the registry cannot forget an extension, so every test registers its own
let extensionId = '';
let extensionCount = 0;
const executed: string[] = [];
const shell: string[] = [];

beforeEach(async () => {
	vi.restoreAllMocks();
	executed.length = 0;
	shell.length = 0;
	await activateBuiltInTools();
	// the tools alone: the commands pull in the whole panel, which a unit test has no browser for
	extensionId = `panel-under-test-${extensionCount++}`;
	extensions.register({
		id: extensionId,
		load: async () => ({
			default: {
				activate(ctx) {
					ctx.contribute('tools', panelToolProvider);
				}
			}
		})
	});
	await extensions.activate(extensionId);
	vi.spyOn(agentMode, 'fromServer', 'get').mockReturnValue(true);
	agenticStore.clearSession(CONV);
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(ChatService, 'normalizeMessagesForApi').mockImplementation(
		async (messages) => messages as ApiChatMessageData[]
	);
	vi.spyOn(toolsStore, 'fetchServerTools').mockResolvedValue();
	vi.spyOn(toolsStore, 'getToolServerLabel').mockReturnValue('label');
	vi.spyOn(toolsStore, 'getPermissionKey').mockImplementation((name) => name);
	vi.spyOn(permissionsStore, 'hasTool').mockReturnValue(true);
	vi.spyOn(HostToolsService, 'refusal').mockResolvedValue(null);
	vi.spyOn(ToolsService, 'executeTool').mockImplementation(async (name, params) => {
		executed.push(name);

		if (name === 'exec_shell_command') shell.push(String((params as { command?: string }).command));

		return { content: 'ok', isError: false };
	});
});

afterEach(() => extensions.deactivate(extensionId));

describe('agentic flow: the panel extension', { timeout: 30_000 }, () => {
	it('ask_user waits for the card and feeds the answer back to the model', async () => {
		mockTools('ask_user');

		const requests = mockTurns(
			toolTurn(call('q1', 'ask_user', { options: ['Blue', 'Red'], question: 'Colour?' })),
			(options) => options.onChunk?.('Blue it is.')
		);
		const { callbacks, results } = recorder();
		const done = flow(callbacks);
		const pending = await waitFor(() => agenticStore.getPendingQuestion(CONV));

		expect(pending.question).toBe('Colour?');
		expect(pending.options).toEqual(['Blue', 'Red']);
		agenticStore.resolveQuestion(CONV, ['Blue']);
		await done;

		expect(results.at(-1)).toBe('The user answered: Blue');
		expect(requests).toHaveLength(2);
	});

	it('a skipped question tells the model so', async () => {
		mockTools('ask_user');
		mockTurns(
			toolTurn(call('q1', 'ask_user', { options: ['a', 'b'], question: 'Q?' })),
			(options) => options.onChunk?.('ok')
		);

		const { callbacks, results } = recorder();
		const done = flow(callbacks);

		await waitFor(() => agenticStore.getPendingQuestion(CONV));
		agenticStore.resolveQuestion(CONV, null);
		await done;

		expect(results.at(-1)).toContain('dismissed');
	});

	it('a malformed ask_user call is an error result, not a hang', async () => {
		mockTools('ask_user');
		mockTurns(
			toolTurn(call('q1', 'ask_user', { options: ['only-one'], question: 'Q?' })),
			(options) => options.onChunk?.('ok')
		);

		const { callbacks, results } = recorder();

		await flow(callbacks);

		expect(results.at(-1)).toContain('at least 2');
	});

	it('memory_save goes to the memory service, an unknown type does not', async () => {
		mockTools('memory_save');
		const save = vi.spyOn(MemoryService, 'save').mockResolvedValue({ created: true, name: 'lang' } as never);

		mockTurns(
			toolTurn(
				call('m1', 'memory_save', { body: 'Likes Turkish', description: 'language', name: 'lang', type: 'user' }),
				call('m2', 'memory_save', { body: 'b', description: 'd', name: 'n', type: 'weird' })
			),
			(options) => options.onChunk?.('saved')
		);

		const { callbacks, results } = recorder();

		await flow(callbacks);

		expect(save).toHaveBeenCalledTimes(1);
		expect(results[0]).toBe('Saved memory "lang".');
		expect(results[1]).toContain('type must be one of');
	});

	it('write_file is backed up first, other server tools are not', async () => {
		mockTools('write_file', 'read_file');
		mockTurns(
			toolTurn(
				call('w1', 'write_file', { content: 'new', path: 'a.txt' }),
				call('r1', 'read_file', { path: 'a.txt' })
			),
			(options) => options.onChunk?.('done')
		);

		await flow(recorder().callbacks);

		expect(executed).toEqual(['exec_shell_command', 'write_file', 'read_file']);
		expect(shell[0]).toContain("p='a.txt'");
		expect(shell[0]).toContain('llama-undo');
	});

	it('a built-in tool for a folder on another machine is answered, not run', async () => {
		const refusal = 'Not run: use remote_exec';

		vi.spyOn(HostToolsService, 'refusal').mockResolvedValue(refusal);
		mockTools('exec_shell_command', 'write_file');
		const requests = mockTurns(
			toolTurn(
				call('x1', 'exec_shell_command', { command: 'echo ok' }),
				call('w1', 'write_file', { content: 'new', path: 'a.txt' })
			),
			(options) => options.onChunk?.('understood')
		);
		const { callbacks, results } = recorder();

		await flow(callbacks);

		expect(executed).toEqual([]);
		expect(results).toEqual([refusal, refusal]);
		expect(requests).toHaveLength(2);
	});

	it('tools that do not run on the server are never checked', async () => {
		vi.spyOn(HostToolsService, 'refusal').mockResolvedValue('Not run');
		const read = vi.spyOn(MemoryService, 'read').mockResolvedValue({ body: 'b', description: 'd', type: 'user' } as never);

		mockTools('memory_read');
		mockTurns(toolTurn(call('m1', 'memory_read', { name: 'n' })), (options) => options.onChunk?.('ok'));
		await flow(recorder().callbacks);

		expect(HostToolsService.refusal).not.toHaveBeenCalled();
		expect(read).toHaveBeenCalled();
	});
});
