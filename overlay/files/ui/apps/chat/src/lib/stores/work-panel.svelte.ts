/** Which tool call the work section has open. A tool call's line in the chat sets it; clicking a row in the section opens or closes it. */
class WorkPanelStore {
	/** The tool call (by its id) shown in full, or null. */
	selectedId = $state<string | null>(null);

	select(id: string): void {
		this.selectedId = id;
	}

	toggle(id: string): void {
		this.selectedId = this.selectedId === id ? null : id;
	}
}

export const workPanelStore = new WorkPanelStore();
