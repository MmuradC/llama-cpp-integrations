/** What the chat's side sections look like to this viewer: which are hidden or folded, whether reasoning stays inline, and which card is open when a section is a chip. Kept in this browser only: a convenience, not state that follows the user. */

export type SideSectionId = 'media' | 'reasoning' | 'work';

const STORAGE_KEY = 'llama.sideSections';

interface Stored {
	collapsed: Partial<Record<SideSectionId, boolean>>;
	hidden: Partial<Record<SideSectionId, boolean>>;
	reasoningInline: boolean;
	toolsInline: boolean;
}

function read(): Stored {
	const empty: Stored = { collapsed: {}, hidden: {}, reasoningInline: false, toolsInline: false };

	try {
		const raw = localStorage.getItem(STORAGE_KEY);

		if (!raw) return empty;

		const data = JSON.parse(raw) as Partial<Stored>;

		return {
			collapsed: data.collapsed && typeof data.collapsed === 'object' ? data.collapsed : {},
			hidden: data.hidden && typeof data.hidden === 'object' ? data.hidden : {},
			reasoningInline: data.reasoningInline === true,
			toolsInline: data.toolsInline === true
		};
	} catch {
		// storage blocked or corrupt: the defaults are all the page needs
		return empty;
	}
}

class SideSectionsStore {
	private state = $state<Stored>(read());

	/** The card currently open from its chip (narrow and phone layouts); at most one. */
	openCard = $state<SideSectionId | null>(null);

	/** The side sections are on screen (set by the component that draws them).
	 *  Where they are not, as in a split-screen pane, the chat keeps its inline reasoning. */
	available = $state(false);

	/** How the sections are drawn right now (set with `available`). */
	mode = $state<'wide' | 'narrow' | 'sheet'>('wide');

	/** The user closed this section's card; its chip stays so it can come back. */
	isHidden(id: SideSectionId): boolean {
		return this.state.hidden[id] === true;
	}

	/** The card shows only its header. */
	isCollapsed(id: SideSectionId): boolean {
		return this.state.collapsed[id] === true;
	}

	/** Old behaviour: reasoning is drawn inside the chat, no side section. */
	get reasoningInline(): boolean {
		return this.state.reasoningInline;
	}

	/** Old behaviour: tool calls are drawn in full inside the chat. */
	get toolsInline(): boolean {
		return this.state.toolsInline;
	}

	setToolsInline(inline: boolean): void {
		this.state.toolsInline = inline;
		this.persist();
	}

	setHidden(id: SideSectionId, hidden: boolean): void {
		this.state.hidden = { ...this.state.hidden, [id]: hidden };
		this.persist();
	}

	toggleCollapsed(id: SideSectionId): void {
		this.state.collapsed = { ...this.state.collapsed, [id]: !this.isCollapsed(id) };
		this.persist();
	}

	setReasoningInline(inline: boolean): void {
		this.state.reasoningInline = inline;
		this.persist();
	}

	/** Back to the defaults: every card shown and unfolded, reasoning and tools in their cards. */
	resetToDefaults(): void {
		this.state = { collapsed: {}, hidden: {}, reasoningInline: false, toolsInline: false };
		this.persist();
	}

	toggleCard(id: SideSectionId): void {
		this.openCard = this.openCard === id ? null : id;
	}

	closeCard(): void {
		this.openCard = null;
	}

	/** Bring a section into view: un-hide its card, or open it from its chip. */
	reveal(id: SideSectionId): void {
		// a folded card shows nothing of what was asked for
		if (this.isCollapsed(id)) this.toggleCollapsed(id);

		if (this.mode === 'wide') {
			this.setHidden(id, false);
		} else {
			this.openCard = id;
		}
	}

	private persist(): void {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
		} catch {
			// not saved: it only means the choice is forgotten on reload
		}
	}
}

export const sideSectionsStore = new SideSectionsStore();
