import { beforeAll, describe, expect, it, vi } from 'vitest';

// The turns the fake model plays, one entry per ChatService.sendMessage call.
type Turn = { content?: string; reasoning?: string; toolCalls?: unknown[] };
let script: Turn[] = [];
let seenMessages: unknown[][] = [];
// what the loop was doing each time the model or a tool was asked
let phases: (string | undefined)[] = [];

const toolCall = {
	function: { arguments: '{"path":"/tmp/a.txt","edits":[]}', name: 'edit_file' },
	id: 'call_1',
	type: 'function'
};

vi.mock('#lib/services/index.ts', () => ({
	ChatService: {
		normalizeMessagesForApi: vi.fn(async (messages: unknown[]) => messages),
		sendMessage: vi.fn(async (messages: unknown[], options: Record<string, (...a: unknown[]) => void>) => {
			seenMessages.push(JSON.parse(JSON.stringify(messages)));

			const { agenticStore } = await import('#lib/stores/agentic/index.svelte.ts');

			phases.push(agenticStore.getPhase('c1')?.phase);

			const turn = script.shift() ?? {};

			if (turn.reasoning) options.onReasoningChunk?.(turn.reasoning);
			if (turn.content) options.onChunk?.(turn.content);
			if (turn.toolCalls) options.onToolCallChunk?.(JSON.stringify(turn.toolCalls));

			options.onModel?.('test-model');


			options.onComplete?.(
				turn.content ?? '',
				turn.reasoning,
				{ predicted_n: 1, prompt_n: 1 },
				turn.toolCalls
			);
		})
	}
}));
vi.mock('#lib/services/tools.service.ts', () => ({
	ToolsService: {
		executeTool: vi.fn(async () => {
			const { agenticStore } = await import('#lib/stores/agentic/index.svelte.ts');

			phases.push(agenticStore.getPhase('c1')?.phase);

			return { content: 'ok', isError: false };
		})
	}
}));
vi.mock('#lib/services/read-media.service.ts', () => ({ ReadMediaService: {} }));
vi.mock('#lib/services/sandbox.service.ts', () => ({ SandboxService: {} }));
vi.mock('#lib/stores/conversations/index.svelte.ts', () => ({
	conversationsStore: { onConversationsDeleted: vi.fn(), preferences: { policyEnabledServerIds: () => [] } }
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
vi.mock('#lib/stores/tools.svelte.ts', () => ({
	toolsStore: {
		browserTools: [],
		customTools: [],
		disabledToolCategories: [],
		disabledTools: [],
		getPermissionKey: () => 'exec_shell_command',
		getEnabledToolsForLLM: () =>
			['exec_shell_command', 'edit_file'].map((name) => ({ function: { name }, type: 'function' })),
		getToolServerLabel: () => 'server',
		getToolSource: () => 'server',
		serverTools: [{ tool: 'exec_shell_command' }]
	}
}));
vi.mock('#lib/stores/permission-mode.svelte.ts', () => ({ permissionModeStore: { getModeFor: () => 'auto' } }));
vi.mock('#lib/stores/permissions.svelte.ts', () => ({ permissionsStore: { hasTool: () => true } }));
vi.mock('svelte-sonner', () => ({ toast: { warning: vi.fn() } }));

describe('agentic loop: what it is doing', { timeout: 30_000 }, () => {
	// the store's module graph is large: load it once, outside the test's own time limit
	beforeAll(async () => {
		await import('#lib/stores/agentic/index.svelte.ts');
	}, 120_000);

	it('walks through model, backup and tool, and is idle again at the end', async () => {
		script = [{ toolCalls: [toolCall] }, { content: 'Done.' }];
		phases = [];

		const { agenticStore } = await import('#lib/stores/agentic/index.svelte.ts');
		const before = Date.now();

		await agenticStore.runAgenticFlow({
			callbacks: {
				createAssistantMessage: vi.fn(async () => {}),
				createToolResultMessage: vi.fn(async () => ({}) as never),
				onAssistantTurnComplete: vi.fn(async () => {}),
				onFlowComplete: vi.fn()
			} as never,
			conversationId: 'c1',
			messages: [{ content: 'edit it', role: 'user' }] as never,
			options: { model: 'test-model' } as never
		});

		// the model, then the pre-edit backup and the edit itself (both tool requests), then the model again
		expect(phases).toEqual(['model', 'backup', 'tool', 'model']);
		expect(agenticStore.getPhase('c1')).toBeNull();
		expect(before).toBeLessThanOrEqual(Date.now());
	});
});
