import { describe, expect, it, vi } from 'vitest';
import {
	CARD_MARGIN_PX,
	MAX_CARD_PX,
	MIN_GUTTER_PX,
	computeGutters,
	scrollToMessage
} from '#lib/utils/side-sections.ts';

// the chat content is 48rem = 768px at a 16px root font
const area = (width: number, extra: Partial<Parameters<typeof computeGutters>[0]> = {}) =>
	computeGutters({ left: 0, rootFontPx: 16, viewportWidth: 1600, width, ...extra });

describe('computeGutters', () => {
	it('gives each side a card when there is room', () => {
		// 1795 px wide window with both bars collapsed: (1683 - 768) / 2 of room each side
		const geometry = area(1683, { left: 56 });

		expect(geometry.mode).toBe('wide');
		expect(geometry.gutter).toBeCloseTo(457.5);
		expect(geometry.cardWidth).toBe(MAX_CARD_PX);
		// each card is centred in its gutter: the same space on both of its sides
		expect(geometry.leftX).toBeCloseTo(56 + (457.5 - MAX_CARD_PX) / 2);
		expect(geometry.rightX).toBeCloseTo(56 + 1683 - 457.5 + (457.5 - MAX_CARD_PX) / 2);
	});

	it('centres the left and the right card the same way', () => {
		const geometry = area(1500);
		const spaceLeft = geometry.leftX - 0;
		const spaceRight = geometry.gutter - spaceLeft - geometry.cardWidth;

		expect(spaceLeft).toBeCloseTo(spaceRight);

		// right card: the gap before it (from the chat's content) equals the gap after it
		const rightGapBefore = geometry.rightX - (1500 - geometry.gutter);
		const rightGapAfter = 1500 - (geometry.rightX + geometry.cardWidth);

		expect(rightGapBefore).toBeCloseTo(rightGapAfter);
	});

	it('shrinks the card to fit a gutter that is only just wide enough', () => {
		const geometry = area(768 + 2 * MIN_GUTTER_PX);

		expect(geometry.mode).toBe('wide');
		expect(geometry.cardWidth).toBe(MIN_GUTTER_PX - 2 * CARD_MARGIN_PX);
		// no room to spare: the centred card sits exactly one margin from each edge
		expect(geometry.leftX).toBe(CARD_MARGIN_PX);
	});

	it('keeps chips at the margin when the gutters are too narrow for cards', () => {
		const geometry = area(900, { left: 56 });

		expect(geometry.mode).toBe('narrow');
		expect(geometry.leftX).toBe(56 + CARD_MARGIN_PX);
	});

	it('falls back to chips when the gutter is too narrow', () => {
		expect(area(768 + 2 * MIN_GUTTER_PX - 2).mode).toBe('narrow');
		expect(area(768).mode).toBe('narrow');
		// the chat fills the area, as with both bars open on a laptop
		expect(area(600).mode).toBe('narrow');
		expect(area(600).cardWidth).toBe(0);
	});

	it('uses a sheet on phones, whatever the area looks like', () => {
		expect(area(2000, { viewportWidth: 700 }).mode).toBe('sheet');
	});

	it('follows the root font size', () => {
		// the content column is 48rem: at 20px that is 960px, leaving no room in a 1300px area
		expect(area(1300, { rootFontPx: 20 }).mode).toBe('narrow');
		expect(area(1300, { rootFontPx: 16 }).mode).toBe('wide');
	});
});

describe('scrollToMessage', () => {
	const ids = ['a', 'b', 'c', 'd'];

	it('scrolls to the message when it has an element', () => {
		const scrollIntoView = vi.fn();

		expect(scrollToMessage(ids, 'c', (id) => (id === 'c' ? { scrollIntoView } : null))).toBe(true);
		expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
	});

	it('falls back to the nearest earlier message with an element', () => {
		const scrollIntoView = vi.fn();

		expect(scrollToMessage(ids, 'd', (id) => (id === 'b' ? { scrollIntoView } : null))).toBe(true);
		expect(scrollIntoView).toHaveBeenCalledTimes(1);
	});

	it('never looks at later messages, and says so when nothing matches', () => {
		const later = vi.fn();

		expect(scrollToMessage(ids, 'b', (id) => (id === 'c' ? { scrollIntoView: later } : null))).toBe(false);
		expect(later).not.toHaveBeenCalled();
		expect(scrollToMessage(ids, 'missing', () => ({ scrollIntoView: later }))).toBe(false);
	});
});
