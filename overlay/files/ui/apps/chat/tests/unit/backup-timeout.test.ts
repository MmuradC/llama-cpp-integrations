import { afterEach, describe, expect, it, vi } from 'vitest';

const executeTool = vi.fn();

vi.mock('#lib/services/tools.service.ts', () => ({ ToolsService: { executeTool: (...a: unknown[]) => executeTool(...a) } }));
vi.mock('#lib/services/memory.service.ts', () => ({ MemoryService: {} }));

import { BACKUP_TIMEOUT_MS, backupBeforeEdit, boundedSignal } from '#lib/services/client-tools.service.ts';

afterEach(() => {
	executeTool.mockReset();
	vi.restoreAllMocks();
});

// A request that never answers until its signal gives up, like one sent down a dead connection.
function hangUntilAborted(_tool: string, _params: unknown, signal?: AbortSignal) {
	return new Promise((_resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);

		signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
}

describe('boundedSignal', () => {
	it('gives up after the deadline', async () => {
		const signal = boundedSignal(undefined, 20);

		expect(signal.aborted).toBe(false);

		await new Promise((r) => setTimeout(r, 60));

		expect(signal.aborted).toBe(true);
	});

	it('still follows the signal it wraps', () => {
		const user = new AbortController();
		const signal = boundedSignal(user.signal, 60_000);

		expect(signal.aborted).toBe(false);

		user.abort();

		expect(signal.aborted).toBe(true);
	});
});

describe('backup before an edit', () => {
	it('lets the edit go ahead when the backup request never answers', async () => {
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
			const controller = new AbortController();

			setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), Math.min(ms, 30));

			return controller.signal;
		});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		executeTool.mockImplementation(hangUntilAborted);

		await expect(backupBeforeEdit('edit_file', { path: '/tmp/a.txt' }, {})).resolves.toBeUndefined();
		expect(executeTool).toHaveBeenCalledTimes(1);
		expect(BACKUP_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
	});

	it('does nothing for tools that do not change files', async () => {
		await backupBeforeEdit('read_file', { path: '/tmp/a.txt' }, {});

		expect(executeTool).not.toHaveBeenCalled();
	});
});
