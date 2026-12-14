<script lang="ts">
	// Lives outside llama.cpp's source tree (see ../README.md). The row: the chat column, then one column per pane, with a drag handle between each pair. The chat column is a snippet because the shell owns the route content; the panel decides only its width.
	// Widths are shares summing to 1 (see geometry.ts), so a drag moves one boundary and the row stays full. Under SPLIT_STACK_BREAKPOINT the columns stack: side-by-side chats on a tablet are two unusable slivers.
	import type { Snippet } from 'svelte';
	import SplitColumn from './SplitColumn.svelte';
	import { widthToCss } from './geometry';
	import { splitScreen } from './store.svelte';

	let { children }: { children: Snippet } = $props();

	let row = $state<HTMLElement | undefined>();
	let dragging = $state<number | null>(null);

	/** Where the pointer sits, as a share of the row from its left edge. */
	function rowFraction(clientX: number): number {
		const box = row?.getBoundingClientRect();

		if (!box || box.width <= 0) {
			return 0;
		}

		return Math.min(1, Math.max(0, (clientX - box.left) / box.width));
	}

	/** A boundary is pointed at in row coordinates but stored as the width of the column on its left, so the columns before it come off first (matters for every boundary except the first). */
	function leftWidthAt(index: number, clientX: number): number {
		const before = splitScreen.widths.slice(0, index).reduce((total, w) => total + w, 0);

		return rowFraction(clientX) - before;
	}

	function startDrag(index: number, event: PointerEvent) {
		if (event.button !== 0) {
			return;
		}

		event.preventDefault();
		dragging = index;
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}

	function drag(index: number, event: PointerEvent) {
		if (dragging !== index) {
			return;
		}

		splitScreen.setBoundary(index, leftWidthAt(index, event.clientX));
	}

	function endDrag(index: number, event: PointerEvent) {
		if (dragging !== index) {
			return;
		}

		dragging = null;
		(event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
	}

	function resizeWithKeyboard(index: number, event: KeyboardEvent) {
		if (event.key === 'ArrowLeft') {
			event.preventDefault();
			splitScreen.nudgeBoundary(index, -1);
		} else if (event.key === 'ArrowRight') {
			event.preventDefault();
			splitScreen.nudgeBoundary(index, 1);
		} else if (event.key === 'Home' || event.key === 'Enter') {
			event.preventDefault();
			resetBoundary(index);
		}
	}

	/** Put the two columns either side of this boundary back to equal shares. */
	function resetBoundary(index: number) {
		const pair = splitScreen.widths[index] + splitScreen.widths[index + 1];

		splitScreen.setBoundary(index, pair / 2);
	}
</script>

<div
	bind:this={row}
	class="flex min-w-0 flex-1 {splitScreen.stacked ? 'flex-col' : 'flex-row'}"
	data-testid="split-row"
	style="--split-band: 2.5rem"
>
	<!-- The chat column. Left as it is when the split is closed (the shell
	     renders it alone in that case), so an unused feature cannot disturb the
	     layout that ships today. -->
	<div
		class="min-w-0 {splitScreen.stacked ? '' : 'shrink-0'}"
		data-testid="chat-column"
		onpointerdown={() => splitScreen.setActiveColumn('main')}
		style={splitScreen.stacked ? '' : `width: ${widthToCss(splitScreen.widths[0])}`}
	>
		{@render children()}
	</div>

	{#each splitScreen.panes as pane, index (pane.id)}
		{#if !splitScreen.stacked}
			<!-- Drag handle: 1px visual seam, 8px hit area, like a desktop
			     splitter - the seam is what you see, the padding is what you grab. -->
			<div
				aria-label="Resize split"
				aria-orientation="vertical"
				aria-valuemax={90}
				aria-valuemin={10}
				aria-valuenow={Math.round(splitScreen.widths[index] * 100)}
				class="-ml-1 w-2 shrink-0 cursor-col-resize touch-none {dragging === index
					? 'bg-foreground/20'
					: 'hover:bg-foreground/10'} focus-visible:bg-foreground/20 focus-visible:outline-none"
				ondblclick={() => resetBoundary(index)}
				onkeydown={(event) => resizeWithKeyboard(index, event)}
				onpointercancel={(event) => endDrag(index, event)}
				onpointerdown={(event) => startDrag(index, event)}
				onpointermove={(event) => drag(index, event)}
				onpointerup={(event) => endDrag(index, event)}
				role="separator"
				tabindex="0"
			>
				<div class="ml-1 h-full w-px bg-border"></div>
			</div>
		{/if}

		<SplitColumn width={splitScreen.widths[index + 1]} {pane} />
	{/each}
</div>
