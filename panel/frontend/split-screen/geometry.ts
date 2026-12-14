/** Pure helpers for the split-screen row: no Svelte, DOM or stores. The row is the chat plus one column per pane, so the arithmetic is who gets how much width and which document am I. Pure so ui/apps/chat/tests/unit/split-screen-geometry can pin it in node. */

/** Smallest share a column may take; below it a chat is unreadable. With four columns (the cap) every column keeps 25%. */
export const SPLIT_MIN_COLUMN = 0.15;

/** Panes beyond the first. Each is a full UI instance in its own document, so this is a memory ceiling: three panes mean four copies of the app's JS heap. */
export const SPLIT_MAX_PANES = 3;

/** Keyboard resize step, as a share of the row. */
export const SPLIT_KEYBOARD_STEP = 0.02;

/** Marker that makes the embedded document a chrome-less pane; the value is the pane's id, for routing messages to its column. A query string, not the hash: routes live in the hash (`#/chat/<id>`), and a pre-hash key is invisible to the router and survives an iframe reload. */
export const SPLIT_CHILD_PARAM = 'panelPane';

/** Where the open panes and their widths are remembered between visits. */
export const SPLIT_LAYOUT_STORAGE_KEY = 'llama-cpp-integrations.split.layout';

/** Prefix for the per-conversation draft a pane hands back on close. sessionStorage, not localStorage: unsent text should survive the pane and a reload, not the tab. */
export const SPLIT_DRAFT_STORAGE_PREFIX = 'llama-cpp-integrations.split.draft.';

export function clampColumn(width: number): number {
	if (!Number.isFinite(width)) {
		return SPLIT_MIN_COLUMN;
	}

	return Math.min(1, Math.max(SPLIT_MIN_COLUMN, width));
}

/** Equal columns covering the row, what a splitter gives when a pane is added or removed. Predictable beats clever: a hand-dragged divider must not be re-interpreted when a third pane appears. */
export function equalWidths(columns: number): number[] {
	const count = Math.max(1, Math.floor(columns) || 1);

	return Array.from({ length: count }, () => 1 / count);
}

/** Force a width list to fit `columns`: right length, every entry in the clamp band, sum 1. Restored layouts come from localStorage, which an old version or a hand edit may have left in any shape; normalising on the way in lets the rest assume the invariant. */
export function normalizeWidths(widths: readonly number[] | null | undefined, columns: number): number[] {
	const count = Math.max(1, Math.floor(columns) || 1);

	if (!widths || widths.length !== count || widths.some((w) => !Number.isFinite(w) || w <= 0)) {
		return equalWidths(count);
	}

	const clamped = widths.map(clampColumn);
	const sum = clamped.reduce((total, w) => total + w, 0);

	if (sum <= 0) {
		return equalWidths(count);
	}

	// Renormalising after clamping keeps the row exactly full: clamping alone
	// can leave the columns summing to less than 1 and the row short.
	return clamped.map((w) => w / sum);
}

/** Move the boundary between column `index` and `index + 1` by `delta` (a share of the row; positive grows the left column). Only those two change, neither below the minimum; the divider stops at the floor instead of pushing a neighbour out of the row. */
export function resizeAt(widths: readonly number[], index: number, delta: number): number[] {
	if (index < 0 || index >= widths.length - 1 || !Number.isFinite(delta)) {
		return [...widths];
	}

	const pair = widths[index] + widths[index + 1];
	const left = Math.min(pair - SPLIT_MIN_COLUMN, Math.max(SPLIT_MIN_COLUMN, widths[index] + delta));
	const next = [...widths];

	next[index] = left;
	next[index + 1] = pair - left;

	return next;
}

/** Share a column keeps when a newcomer is carved from it: 1 / golden ratio (~61.8%, the newcomer gets 38.2%), like Hyprland's dwindle layout. */
export const SPLIT_GOLDEN_KEEP = 0.6180339887498949;

/** Adds a column like a dwindling tiler: the newcomer is carved from the last column by the golden ratio. Earlier columns keep their share, so hand-dragged dividers survive. */
export function widthsAfterOpen(widths: readonly number[], columns: number): number[] {
	const count = Math.max(1, Math.floor(columns) || 1);

	if (widths.length !== count - 1 || widths.length === 0) {
		return normalizeWidths([...widths, 1 / count], count);
	}

	const last = widths[widths.length - 1];

	const carved = [...widths.slice(0, -1), last * SPLIT_GOLDEN_KEEP, last * (1 - SPLIT_GOLDEN_KEEP)];

	// A column that would end up too narrow to read: share the row equally instead.
	return carved.some((w) => w < SPLIT_MIN_COLUMN) ? equalWidths(count) : normalizeWidths(carved, count);
}

/** Removes the column at `columnIndex`; its width goes to the neighbour that inherits the boundary (the one to its right, or the last column if it was last). */
export function widthsAfterClose(widths: readonly number[], columnIndex: number): number[] {
	if (columnIndex < 0 || columnIndex >= widths.length) {
		return [...widths];
	}

	const next = [...widths];
	const [removed] = next.splice(columnIndex, 1);

	if (next.length === 0) {
		return equalWidths(1);
	}

	next[Math.min(columnIndex, next.length - 1)] += removed;

	return normalizeWidths(next, next.length);
}

/** Share of the row to the left of the pointer - the value a dragged boundary
 *  is being pointed at. */
export function leftFractionFromPointer(pointerX: number, rowLeft: number, rowWidth: number): number {
	if (!Number.isFinite(pointerX) || !(rowWidth > 0)) {
		return 0;
	}

	return Math.min(1, Math.max(0, (pointerX - rowLeft) / rowWidth));
}

/** CSS width for a column. Two decimals so a drag does not churn the style
 *  attribute on every sub-pixel move. */
export function widthToCss(width: number): string {
	return `${(clampColumn(width) * 100).toFixed(2)}%`;
}

/** True when this document is itself an embedded pane. */
export function isChildPane(search: string): boolean {
	return (new URLSearchParams(search).get(SPLIT_CHILD_PARAM) ?? '') !== '';
}

/** The pane id this document was opened as, or null in the outer document. */
export function childPaneId(search: string): string | null {
	const value = new URLSearchParams(search).get(SPLIT_CHILD_PARAM);

	return value ? value : null;
}

/** URL for an embedded pane, built from `pathname` only: the parent's query string is dropped so a `?load=...`/`?q=...` deep link cannot leak in and fire twice. The app's router never sees the marker, which is before the hash. */
export function paneUrl(pathname: string, chatId: string | null, paneId: string): string {
	const base = pathname || '/';
	const route = chatId ? `#/chat/${encodeURIComponent(chatId)}` : '#/';

	return `${base}?${SPLIT_CHILD_PARAM}=${encodeURIComponent(paneId)}${route}`;
}

/** Key used for the new-chat screen, which has no conversation id yet. A pane
 *  opened on `#/` is exactly where an unsent draft is most likely to be lost. */
export const SPLIT_NEW_CHAT_DRAFT_KEY = '@new';

export function draftStorageKey(chatId: string | null): string {
	return `${SPLIT_DRAFT_STORAGE_PREFIX}${chatId ?? SPLIT_NEW_CHAT_DRAFT_KEY}`;
}
