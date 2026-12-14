import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiModelDataEntry } from '#lib/types/index.ts';

const { modelsStore } = await import('#lib/stores/models/index.svelte.ts');

function entry(id: string, status: string, source?: string): ApiModelDataEntry {
	return {
		id,
		object: 'model',
		owned_by: 'llamacpp',
		created: 0,
		status: { value: status },
		...(source ? { source } : {})
	} as unknown as ApiModelDataEntry;
}

function option(id: string) {
	return { id, model: id, name: id } as unknown as (typeof modelsStore.models)[number];
}

describe('automatic model pick skips remote relays', () => {
	beforeEach(() => {
		(
			vi.spyOn(modelsStore as never, 'getModelFromLastAssistantResponse') as unknown as {
				mockReturnValue(v: unknown): void;
			}
		).mockReturnValue(null);
		modelsStore.selectedModelId = null;
		modelsStore.selectedModelName = null;
	});

	it('prefers a loaded local model over an always-loaded remote one', async () => {
		modelsStore.models = [option('opencode/remote'), option('local/qwen')];
		modelsStore.routerModels = [
			entry('opencode/remote', 'loaded', 'remote'),
			entry('local/qwen', 'loaded', 'cache')
		];

		await modelsStore.ensureFirstModelSelected();

		expect(modelsStore.selectedModelName).toBe('local/qwen');
	});

	it('falls back to a local model, not a remote one, when nothing local is loaded', async () => {
		modelsStore.models = [option('opencode/remote'), option('local/qwen')];
		modelsStore.routerModels = [
			entry('opencode/remote', 'loaded', 'remote'),
			entry('local/qwen', 'unloaded', 'cache')
		];

		await modelsStore.ensureFirstModelSelected();

		expect(modelsStore.selectedModelName).toBe('local/qwen');
	});
});
