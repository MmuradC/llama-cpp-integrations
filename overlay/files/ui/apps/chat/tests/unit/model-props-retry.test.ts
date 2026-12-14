import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchForModel = vi.fn();

vi.mock('#lib/services/props.service.ts', () => ({
	PropsService: { fetchForModel: (...args: unknown[]) => fetchForModel(...args) }
}));

vi.mock('#lib/stores/llama-server.svelte.ts', () => ({
	serverStore: { isRouterMode: true, props: null }
}));

const { ModelPropsManager } = await import('#lib/stores/models/props.svelte.ts');

function manager() {
	return new ModelPropsManager({
		isModelLoaded: () => true,
		loadedModelIds: ['remote/model'],
		models: [],
		selectedModelName: 'remote/model'
	});
}

describe('model props: a failed fetch is not retried at once', () => {
	afterEach(() => {
		vi.useRealTimers();
		fetchForModel.mockReset();
	});

	it('asks once, waits, then asks again', async () => {
		vi.useFakeTimers();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		fetchForModel.mockRejectedValue(new Error('proxy error'));
		const props = manager();

		expect(await props.fetchModelProps('remote/model')).toBeNull();
		expect(await props.fetchModelProps('remote/model')).toBeNull();
		expect(await props.fetchModelProps('remote/model')).toBeNull();
		expect(fetchForModel).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(31_000);
		fetchForModel.mockResolvedValue({ default_generation_settings: { n_ctx: 4096 } });

		expect(await props.fetchModelProps('remote/model')).not.toBeNull();
		expect(fetchForModel).toHaveBeenCalledTimes(2);
		expect(props.getModelContextSize('remote/model')).toBe(4096);
	});
});
