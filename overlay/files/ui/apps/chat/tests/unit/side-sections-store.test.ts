import { beforeEach, describe, expect, it } from 'vitest';

// a tiny in-memory localStorage: the store reads it when the module loads
const storage = new Map<string, string>();

beforeEach(() => {
	storage.clear();
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => void storage.set(key, value)
		}
	});
});

async function fresh() {
	const { vi } = await import('vitest');

	vi.resetModules();

	return (await import('#lib/stores/side-sections.svelte.ts')).sideSectionsStore;
}

describe('side sections preferences', () => {
	it('starts with everything shown and reasoning out of the chat', async () => {
		const store = await fresh();

		expect(store.isHidden('media')).toBe(false);
		expect(store.isCollapsed('work')).toBe(false);
		expect(store.reasoningInline).toBe(false);
		expect(store.toolsInline).toBe(false);
		expect(store.openCard).toBeNull();
	});

	it('remembers what was hidden, folded and switched across a reload', async () => {
		const first = await fresh();

		first.setHidden('media', true);
		first.toggleCollapsed('reasoning');
		first.setReasoningInline(true);
		first.setToolsInline(true);

		const second = await fresh();

		expect(second.isHidden('media')).toBe(true);
		expect(second.isHidden('work')).toBe(false);
		expect(second.isCollapsed('reasoning')).toBe(true);
		expect(second.reasoningInline).toBe(true);
		expect(second.toolsInline).toBe(true);
	});

	it('opens one card at a time and closes it', async () => {
		const store = await fresh();

		store.toggleCard('media');
		expect(store.openCard).toBe('media');

		store.toggleCard('work');
		expect(store.openCard).toBe('work');

		store.toggleCard('work');
		expect(store.openCard).toBeNull();
	});

	it('reveals a section by un-hiding its card, or by opening it from its chip', async () => {
		const store = await fresh();

		store.setHidden('work', true);
		store.reveal('work');

		expect(store.isHidden('work')).toBe(false);
		expect(store.openCard).toBeNull();

		store.mode = 'narrow';
		store.reveal('reasoning');

		expect(store.openCard).toBe('reasoning');
	});

	it('unfolds a folded card when it is revealed', async () => {
		const store = await fresh();

		store.toggleCollapsed('work');
		expect(store.isCollapsed('work')).toBe(true);

		store.reveal('work');
		expect(store.isCollapsed('work')).toBe(false);
	});

	it('survives corrupt saved data and storage that throws', async () => {
		storage.set('llama.sideSections', '{not json');

		const store = await fresh();

		expect(store.isHidden('media')).toBe(false);

		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: {
				getItem: () => {
					throw new Error('blocked');
				},
				setItem: () => {
					throw new Error('blocked');
				}
			}
		});

		const blocked = await fresh();

		expect(() => blocked.setHidden('media', true)).not.toThrow();
		expect(blocked.isHidden('media')).toBe(true);
	});
});
