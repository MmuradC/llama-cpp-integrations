/** Which reasoning turn the side section shows. By default the newest, following the answer as it is written; picking a turn from the chat pins it until the user goes back to the newest. */
import type { ReasoningTurn } from '#lib/utils/reasoning-turns.ts';

class ReasoningPanelStore {
	/** The turn the user picked, or null to follow the newest. */
	selectedId = $state<string | null>(null);

	/** Pin a turn (the chat's one-line row calls this). */
	select(id: string): void {
		this.selectedId = id;
	}

	followLatest(): void {
		this.selectedId = null;
	}

	/** The turn to show: the pinned one if it still exists, else the newest. */
	pick(turns: readonly ReasoningTurn[]): ReasoningTurn | null {
		if (turns.length === 0) return null;

		return (this.selectedId && turns.find((turn) => turn.id === this.selectedId)) || turns[turns.length - 1];
	}

	/** The turn before / after the shown one, to step through them; null at either end. */
	neighbour(turns: readonly ReasoningTurn[], direction: -1 | 1): ReasoningTurn | null {
		const shown = this.pick(turns);

		if (!shown) return null;

		return turns[turns.indexOf(shown) + direction] ?? null;
	}
}

export const reasoningPanelStore = new ReasoningPanelStore();
