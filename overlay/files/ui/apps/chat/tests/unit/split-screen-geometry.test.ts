import {
	SPLIT_DRAFT_STORAGE_PREFIX,
	SPLIT_MAX_PANES,
	SPLIT_MIN_COLUMN,
	childPaneId,
	clampColumn,
	draftStorageKey,
	equalWidths,
	isChildPane,
	normalizeWidths,
	paneUrl,
	resizeAt,
	widthToCss,
	widthsAfterClose,
	widthsAfterOpen
} from '@mcp-panel/split-screen/geometry';
import { describe, expect, it } from 'vitest';

const sum = (widths: readonly number[]) => widths.reduce((total, w) => total + w, 0);

describe('clampColumn', () => {
	it('keeps widths inside the usable band', () => {
		expect(clampColumn(0.5)).toBe(0.5);
		expect(clampColumn(SPLIT_MIN_COLUMN)).toBe(SPLIT_MIN_COLUMN);
		expect(clampColumn(1)).toBe(1);
	});

	it('clamps instead of letting a column collapse', () => {
		expect(clampColumn(0)).toBe(SPLIT_MIN_COLUMN);
		expect(clampColumn(-2)).toBe(SPLIT_MIN_COLUMN);
		expect(clampColumn(3)).toBe(1);
		expect(clampColumn(Number.NaN)).toBe(SPLIT_MIN_COLUMN);
	});
});

describe('equalWidths', () => {
	it('fills the row', () => {
		expect(equalWidths(1)).toEqual([1]);
		expect(sum(equalWidths(2))).toBeCloseTo(1, 10);
		expect(sum(equalWidths(SPLIT_MAX_PANES + 1))).toBeCloseTo(1, 10);
		expect(equalWidths(4)).toEqual([0.25, 0.25, 0.25, 0.25]);
	});

	it('never returns an empty row', () => {
		expect(equalWidths(0)).toEqual([1]);
		expect(equalWidths(Number.NaN)).toEqual([1]);
	});
});

describe('normalizeWidths', () => {
	it('passes a valid list through unchanged', () => {
		expect(normalizeWidths([0.6, 0.4], 2)).toEqual([0.6, 0.4]);
	});

	it('falls back to equal columns when the length does not match', () => {
		expect(normalizeWidths([0.6, 0.4], 3)).toEqual(equalWidths(3));
		expect(normalizeWidths(null, 2)).toEqual(equalWidths(2));
		expect(normalizeWidths(undefined, 2)).toEqual(equalWidths(2));
	});

	it('rejects values that are not usable widths', () => {
		expect(normalizeWidths([0.5, 0], 2)).toEqual(equalWidths(2));
		expect(normalizeWidths([0.5, Number.NaN], 2)).toEqual(equalWidths(2));
	});

	it('renormalises after clamping so the row stays exactly full', () => {
		const widths = normalizeWidths([0.9, 0.05], 2);

		expect(sum(widths)).toBeCloseTo(1, 10);
		expect(widths[0]).toBeGreaterThan(widths[1]);
	});
});

describe('resizeAt', () => {
	const base = [0.5, 0.3, 0.2];

	it('moves one boundary and leaves the far column alone', () => {
		const next = resizeAt(base, 0, 0.1);

		expect(next[0]).toBeCloseTo(0.6, 10);
		expect(next[1]).toBeCloseTo(0.2, 10);
		expect(next[2]).toBe(0.2);
		expect(sum(next)).toBeCloseTo(1, 10);
	});

	it('stops at the minimum instead of pushing a neighbour out of the row', () => {
		const next = resizeAt(base, 0, 5);

		expect(next[0]).toBeCloseTo(0.8 - SPLIT_MIN_COLUMN, 10);
		expect(next[1]).toBeCloseTo(SPLIT_MIN_COLUMN, 10);
		expect(sum(next)).toBeCloseTo(1, 10);
	});

	it('works on the last boundary too', () => {
		const next = resizeAt(base, 1, -0.1);

		expect(next[1]).toBeCloseTo(0.2, 10);
		expect(next[2]).toBeCloseTo(0.3, 10);
	});

	it('ignores boundaries that do not exist', () => {
		expect(resizeAt(base, -1, 0.1)).toEqual(base);
		expect(resizeAt(base, base.length - 1, 0.1)).toEqual(base);
		expect(resizeAt(base, 0, Number.NaN)).toEqual(base);
	});
});

describe('widthsAfterOpen', () => {
	it('carves the newcomer out of the last column by the golden ratio', () => {
		const next = widthsAfterOpen([1], 2);

		expect(next).toHaveLength(2);
		expect(sum(next)).toBeCloseTo(1, 10);
		expect(next[0]).toBeCloseTo(0.618, 3);
		expect(next[1]).toBeCloseTo(0.382, 3);
	});

	it('leaves the earlier columns alone and splits only the last one', () => {
		const next = widthsAfterOpen([0.5, 0.5], 3);

		expect(next).toHaveLength(3);
		expect(sum(next)).toBeCloseTo(1, 10);
		expect(next[0]).toBeCloseTo(0.5, 10);
		expect(next[1] / next[2]).toBeCloseTo(0.618 / 0.382, 2);
	});

	it('shares the row equally when the carved column would be too narrow', () => {
		const next = widthsAfterOpen([0.45, 0.35, 0.2], 4);

		expect(sum(next)).toBeCloseTo(1, 10);
		next.forEach((w) => expect(w).toBeCloseTo(0.25, 10));
	});
});

describe('widthsAfterClose', () => {
	it('gives the removed column to the neighbour on its right', () => {
		const next = widthsAfterClose([0.5, 0.3, 0.2], 1);

		expect(next).toHaveLength(2);
		expect(next[0]).toBeCloseTo(0.5, 10);
		expect(next[1]).toBeCloseTo(0.5, 10);
		expect(sum(next)).toBeCloseTo(1, 10);
	});

	it('gives the last column back to the left when it was last', () => {
		const next = widthsAfterClose([0.5, 0.3, 0.2], 2);

		expect(next[0]).toBeCloseTo(0.5, 10);
		expect(next[1]).toBeCloseTo(0.5, 10);
	});

	it('collapses to a single full-width column', () => {
		expect(widthsAfterClose([0.6, 0.4], 1)).toEqual([1]);
		expect(widthsAfterClose([1], 0)).toEqual([1]);
	});

	it('ignores indexes that are not there', () => {
		expect(widthsAfterClose([0.5, 0.5], 9)).toEqual([0.5, 0.5]);
	});
});

describe('widthToCss', () => {
	it('emits a percentage with two decimals', () => {
		expect(widthToCss(0.5)).toBe('50.00%');
		expect(widthToCss(0.333)).toBe('33.30%');
	});

	it('clamps before formatting, so a bad value cannot break the layout', () => {
		expect(widthToCss(0)).toBe('15.00%');
		expect(widthToCss(9)).toBe('100.00%');
	});
});

describe('isChildPane / childPaneId', () => {
	it('treats any pane id as a pane', () => {
		expect(isChildPane('?panelPane=child')).toBe(true);
		expect(isChildPane('?panelPane=pane-1')).toBe(true);
		expect(isChildPane('?foo=1&panelPane=pane-2')).toBe(true);
	});

	it('is false in the outer document', () => {
		expect(isChildPane('')).toBe(false);
		expect(isChildPane('?panelPane=')).toBe(false);
		expect(isChildPane('?other=1')).toBe(false);
	});

	it('reports which pane the document is', () => {
		expect(childPaneId('?panelPane=pane-3')).toBe('pane-3');
		expect(childPaneId('?panelPane=')).toBeNull();
		expect(childPaneId('')).toBeNull();
	});
});

describe('paneUrl', () => {
	it('carries the pane id before the hash, where the router cannot see it', () => {
		expect(paneUrl('/', 'abc', 'pane-1')).toBe('/?panelPane=pane-1#/chat/abc');
	});

	it('opens the new-chat screen when no conversation is given', () => {
		expect(paneUrl('/', null, 'pane-2')).toBe('/?panelPane=pane-2#/');
	});

	it('keeps a subpath deployment working', () => {
		expect(paneUrl('/ui/index.html', 'abc', 'pane-1')).toBe('/ui/index.html?panelPane=pane-1#/chat/abc');
	});

	it('encodes ids instead of pasting them into the hash', () => {
		expect(paneUrl('/', 'a b/c', 'pane 1')).toBe('/?panelPane=pane%201#/chat/a%20b%2Fc');
	});

	it('falls back to the root for an empty pathname', () => {
		expect(paneUrl('', 'abc', 'pane-1')).toBe('/?panelPane=pane-1#/chat/abc');
	});

	it('keeps every pane its own document', () => {
		const urls = new Set([1, 2, 3].map((n) => paneUrl('/', null, `pane-${n}`)));

		expect(urls.size).toBe(3);
	});
});

describe('draftStorageKey', () => {
	it('namespaces the draft by conversation', () => {
		expect(draftStorageKey('abc')).toBe(`${SPLIT_DRAFT_STORAGE_PREFIX}abc`);
		expect(draftStorageKey('abc')).not.toBe(draftStorageKey('abd'));
	});

	it('gives the new-chat screen its own slot', () => {
		expect(draftStorageKey(null)).toBe(`${SPLIT_DRAFT_STORAGE_PREFIX}@new`);
		expect(draftStorageKey(null)).not.toBe(draftStorageKey(''));
	});
});
