/**
 * Interlock state between the two top bars: the llama.cpp sidebar (left) and the integrations panel (right).
 * On phones, expanding one drawer hides the other's toggle mark, so the two fixed strips do not both cover the greeting. Each side writes its own state here and hides when the other is open.
 */
export const panelBars = $state({
	leftExpanded: false,
	rightExpanded: false,
	/** The collapsed right panel is slid in over the page by hovering its mark; it
	 *  covers 296px of the chat area without resizing it. */
	rightPeeking: false
});
