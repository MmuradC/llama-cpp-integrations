import { describe, expect, it } from 'vitest';
import { workPanelStore } from '#lib/stores/work-panel.svelte.ts';

describe('work panel selection', () => {
	it('opens a row, closes it again, and switches between rows', () => {
		workPanelStore.selectedId = null;

		workPanelStore.toggle('a');
		expect(workPanelStore.selectedId).toBe('a');

		workPanelStore.toggle('b');
		expect(workPanelStore.selectedId).toBe('b');

		workPanelStore.toggle('b');
		expect(workPanelStore.selectedId).toBeNull();
	});

	it('select opens a row without toggling it shut', () => {
		workPanelStore.select('a');
		workPanelStore.select('a');

		expect(workPanelStore.selectedId).toBe('a');

		workPanelStore.selectedId = null;
	});
});
