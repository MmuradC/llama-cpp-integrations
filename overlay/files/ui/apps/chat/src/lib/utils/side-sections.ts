/** Where the chat's side sections (media left, reasoning and work right) go, and how to bring the chat to a message they point at. The chat's content is a fixed 48rem column in the middle; what is left on either side is the "gutter". A wide enough gutter holds a card; a narrower one gets a chip that opens the card on demand. */

/** Width of the chat's content column, in rem (the message list and composer). */
export const CHAT_CONTENT_REM = 48;

/** A gutter narrower than this cannot hold a readable card. */
export const MIN_GUTTER_PX = 240;

/** Widest a card gets, however much room there is. */
export const MAX_CARD_PX = 340;

/** Space kept between a card and the edge of the area / the chat content. */
export const CARD_MARGIN_PX = 12;

/** Below this viewport width the chat is a phone layout: chips and a bottom sheet. */
export const SHEET_MAX_VIEWPORT_PX = 768;

export type GutterMode = 'wide' | 'narrow' | 'sheet';

export interface GutterGeometry {
	/** Card width in 'wide' mode; 0 otherwise. */
	cardWidth: number;
	/** Width of each empty side, can be negative when the chat fills the area. */
	gutter: number;
	/** Viewport x of the left card's left edge (centred in the gutter when wide). */
	leftX: number;
	mode: GutterMode;
	/** Viewport x of the right card's left edge (centred in the gutter when wide). */
	rightX: number;
}

export interface GutterInput {
	/** Viewport x of the chat area's left edge. */
	left: number;
	rootFontPx: number;
	viewportWidth: number;
	/** Width of the chat area (the column the chat lives in). */
	width: number;
}

export function computeGutters(input: GutterInput): GutterGeometry {
	const gutter = (input.width - CHAT_CONTENT_REM * input.rootFontPx) / 2;
	const mode: GutterMode =
		input.viewportWidth < SHEET_MAX_VIEWPORT_PX
			? 'sheet'
			: gutter >= MIN_GUTTER_PX
				? 'wide'
				: 'narrow';
	const cardWidth =
		mode === 'wide' ? Math.min(Math.floor(gutter - 2 * CARD_MARGIN_PX), MAX_CARD_PX) : 0;

	// A card is centred in its gutter, so the two sides look alike whatever the
	// window's width; chips and the cards they open keep to the margin.
	const offset = mode === 'wide' ? (gutter - cardWidth) / 2 : CARD_MARGIN_PX;

	return {
		cardWidth,
		gutter,
		leftX: input.left + offset,
		mode,
		rightX: input.left + input.width - gutter + offset
	};
}

/**
 * Scroll the chat to a message. The chat draws a run of assistant turns and tool results as one block under the first message of the run, so a message with no element of its own falls back to the nearest earlier one that has one.
 * @param orderedIds - the conversation's message ids, oldest first
 * @param find - the element carrying that message's id, or null
 * @returns whether something was scrolled to
 */
export function scrollToMessage(
	orderedIds: readonly string[],
	targetId: string,
	find: (id: string) => { scrollIntoView: (options: ScrollIntoViewOptions) => void } | null
): boolean {
	for (let i = orderedIds.indexOf(targetId); i >= 0; i--) {
		const element = find(orderedIds[i]);

		if (element) {
			element.scrollIntoView({ behavior: 'smooth', block: 'center' });

			return true;
		}
	}

	return false;
}
