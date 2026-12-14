import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolPermissionDecision, ToolSource } from '#lib/enums/index.ts';

const state = vi.hoisted(() => ({ granted: new Set<string>(), mode: 'manual' }));

vi.mock('#lib/stores/permission-mode.svelte.ts', () => ({
	permissionModeStore: { getModeFor: () => state.mode }
}));
vi.mock('#lib/stores/permissions.svelte.ts', () => ({
	permissionsStore: {
		allowTool: (key: string) => state.granted.add(key),
		allowTools: (keys: string[]) => keys.forEach((key) => state.granted.add(key)),
		hasTool: (key: string) => state.granted.has(key)
	}
}));
vi.mock('#lib/stores/tools.svelte.ts', () => ({
	toolsStore: {
		allTools: [],
		getPermissionKey: (name: string) => `k:${name}`,
		getToolSource: () => ToolSource.SERVER
	}
}));

import { AgenticGates } from '#lib/stores/agentic/gates.svelte.ts';

const TOOL = 'exec_shell_command';

/** Whether the gate asked, answering the card with `answer` when it did. */
async function run(answer = ToolPermissionDecision.DENY) {
	const gates = new AgenticGates();
	const decision = gates.requestPermission('chat', TOOL, 'server', 'call_1');
	const asked = gates.getPendingPermissionRequest('chat');

	if (asked) gates.resolvePermission('chat', answer);

	return { asked, decision: await decision };
}

describe('"always allow" and the permission mode', () => {
	beforeEach(() => state.granted.clear());

	it.each(['manual'])('%s asks although the tool is always allowed', async (mode) => {
		state.mode = mode;
		state.granted.add(`k:${TOOL}`);

		expect((await run()).asked?.strict).toBe(true);
		expect(state.granted.has(`k:${TOOL}`)).toBe(true);
	});

	it.each(['manual'])('%s stores no new grant', async (mode) => {
		state.mode = mode;

		expect((await run(ToolPermissionDecision.ALWAYS)).decision).toBe(ToolPermissionDecision.ONCE);
		expect(state.granted.size).toBe(0);
	});

	it('accept-edits still honours and stores grants', async () => {
		state.mode = 'accept-edits';
		await run(ToolPermissionDecision.ALWAYS);

		expect((await run()).asked).toBeNull();
	});
});
