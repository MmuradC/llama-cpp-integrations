/** Model downloads in progress, and a notice when one ends. The router only says "downloading"; the panel reports bytes on disk (GET /api/local/downloads). This watcher polls it from the right bar so the notice arrives wherever the user is. */
import { toast } from '#lib/utils/panel-command-runtime.ts';
import { panelGet } from '../model-list.svelte';

export type Download = { model: string; bytes: number; total: number | null };

const BUSY_MS = 3000;
const IDLE_MS = 15000;

export const downloadWatch = $state<{ list: Download[] }>({ list: [] });

let started = false;

async function ended(model: string): Promise<void> {
	const res = await panelGet<{ models: { id: string; state: string }[] }>('/api/local/models');
	const rows = res.ok ? res.data.models : [];
	const row = rows.find((r) => r.id === model);
	if (row && row.state !== 'downloading') {
		toast.success('Download finished', { description: model });
	} else {
		toast.error('Download stopped', { description: `${model} is no longer downloading. Check the Local page.` });
	}
}

export function startDownloadWatch(): void {
	if (started) return;
	started = true;

	async function tick(): Promise<void> {
		const res = await panelGet<{ downloads: Download[] }>('/api/local/downloads', 8000);
		if (res.ok) {
			const now = res.data.downloads;
			const still = new Set(now.map((d) => d.model));
			for (const before of downloadWatch.list) {
				if (!still.has(before.model)) void ended(before.model);
			}
			downloadWatch.list = now;
		}
		setTimeout(tick, downloadWatch.list.length > 0 ? BUSY_MS : IDLE_MS);
	}

	void tick();
}

/** Look right away after a download was started, instead of waiting for the idle poll. */
export function pokeDownloadWatch(): void {
	void panelGet<{ downloads: Download[] }>('/api/local/downloads', 8000).then((res) => {
		if (res.ok) downloadWatch.list = res.data.downloads;
	});
}
