<script lang="ts">
	/** The shown reasoning turn's text. It follows the answer as it is written and stops following when the reader scrolls up, like the chat. */
	import { ChevronLeft, ChevronRight, X } from '@lucide/svelte';
	import { MarkdownContent } from '#lib/components/app/index.ts';
	import { settingsStore } from '#lib/stores/index.ts';
	import { sideSectionsStore } from '#lib/stores/side-sections.svelte.ts';
	import type { ReasoningTurn } from '#lib/utils/reasoning-turns.ts';

	interface Props {
		/** Show the next turn, or null at the newest. */
		next: (() => void) | null;
		/** Show the previous turn, or null at the first. */
		previous: (() => void) | null;
		/** Take the shown turn off the card, or null while it is being written. */
		remove: (() => void) | null;
		turn: ReasoningTurn;
	}

	let { next, previous, remove, turn }: Props = $props();

	const arrow =
		'text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground flex h-6 w-6 items-center justify-center rounded-md disabled:opacity-30';

	const AT_BOTTOM_PX = 24;

	let scrollEl: HTMLDivElement | undefined = $state();
	let pinned = $state(true);

	function onScroll() {
		if (!scrollEl) return;

		pinned = scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop <= AT_BOTTOM_PX;
	}

	// a different turn starts at its beginning; the live one stays at the end
	$effect(() => {
		void turn.id;

		pinned = turn.pending;

		if (scrollEl) scrollEl.scrollTop = turn.pending ? scrollEl.scrollHeight : 0;
	});

	$effect(() => {
		void turn.text;

		if (!scrollEl || !turn.pending || !pinned) return;

		const frame = requestAnimationFrame(() => {
			if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
		});

		return () => cancelAnimationFrame(frame);
	});
</script>

<div class="flex min-h-0 flex-col gap-2" data-testid="gutter-reasoning">
	<div
		bind:this={scrollEl}
		class="max-h-[22rem] min-h-16 overflow-y-auto overscroll-contain pr-1"
		data-pending={turn.pending}
		data-testid="gutter-reasoning-text"
		onscroll={onScroll}
	>
		{#if settingsStore.config.renderThinkingAsMarkdown}
			<MarkdownContent class="text-muted-foreground" content={turn.text} />
		{:else}
			<div class="text-muted-foreground text-body-sm leading-relaxed break-words whitespace-pre-wrap">
				{turn.text}
			</div>
		{/if}
	</div>

	<div class="flex items-center justify-between gap-2">
		<span class="flex items-center">
			<button
				aria-label="Previous reasoning"
				class={arrow}
				data-testid="gutter-reasoning-prev"
				disabled={!previous}
				onclick={() => previous?.()}
				type="button"
			>
				<ChevronLeft class="h-3.5 w-3.5" />
			</button>
			<button
				aria-label="Next reasoning"
				class={arrow}
				data-testid="gutter-reasoning-next"
				disabled={!next}
				onclick={() => next?.()}
				type="button"
			>
				<ChevronRight class="h-3.5 w-3.5" />
			</button>
			<button
				aria-label="Delete this reasoning"
				class={arrow}
				data-testid="gutter-reasoning-remove"
				disabled={!remove}
				onclick={() => remove?.()}
				title="Delete"
				type="button"
			>
				<X class="h-3.5 w-3.5" />
			</button>
		</span>

		<button
			class="text-muted-foreground hover:text-foreground text-caption underline-offset-2 hover:underline"
			data-testid="gutter-reasoning-inline"
			onclick={() => sideSectionsStore.setReasoningInline(true)}
			type="button"
		>
			Show reasoning in the chat instead
		</button>
	</div>
</div>
