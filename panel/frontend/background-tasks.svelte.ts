/**
 * The panel backend's list of work in flight (/api/background-tasks): relay requests and model loads. One poll shared by the right bar and the chat side section.
 * It runs while at least one reader holds it (`acquire`) and stops when the last lets go.
 */
import { PANEL_ORIGIN } from './panel-origin';

const URL = `${PANEL_ORIGIN}/api/background-tasks`;
const POLL_MS = 4000;

/**
 * One relay model, folded from the backend's journal lines. `turns` counts upstream requests, `rejections` the refused-and-repaired ones.
 * Only `rejections` decides `looping`: a growing message count also happens in normal multi-turn agent chats.
 */
export type RelayTask = {
	kind: 'relay';
	provider: string;
	model: string;
	messages: number;
	first_messages: number;
	turns: number;
	rejections: number;
	last_rejection: string | null;
	tools: number | null;
	grew_by: number;
	looping: boolean;
	rejected: boolean;
};

export type ModelLoadTask = {
	kind: 'model_load';
	model?: string | null;
	state: string;
	progress?: number | null;
};

export type BackgroundTasks = {
	tasks: (RelayTask | ModelLoadTask)[];
	relay: RelayTask[];
	model_loads: ModelLoadTask[];
	context_limits: Record<string, number>;
	stale_after_seconds: number;
};

class BackgroundTasksStore {
	/** The latest list; null when the backend could not be asked, which hides the section. */
	tasks = $state<BackgroundTasks | null>(null);

	/** The last poll failed: the panel backend is unreachable. */
	failed = $state(false);

	private readers = 0;
	private timer: ReturnType<typeof setInterval> | undefined;

	/** Start (or keep) the poll; call the returned function when done reading. */
	acquire(): () => void {
		this.readers++;

		if (this.readers === 1) {
			void this.refresh();
			this.timer = setInterval(() => void this.refresh(), POLL_MS);
		}

		let released = false;

		return () => {
			if (released) return;

			released = true;
			this.readers--;

			if (this.readers === 0 && this.timer) {
				clearInterval(this.timer);
				this.timer = undefined;
			}
		};
	}

	/** Fetch the task list. A failure sets tasks=null (hides the section instead of showing an error) and raises `failed`: the only backend read that can say the backend is down. */
	async refresh(): Promise<void> {
		try {
			const res = await fetch(URL, { signal: AbortSignal.timeout(6000) });

			this.tasks = await res.json();
			this.failed = false;
		} catch {
			this.tasks = null;
			this.failed = true;
		}
	}
}

export const backgroundTasks = new BackgroundTasksStore();
