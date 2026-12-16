<script lang="ts">
	import { Lightbulb } from '@lucide/svelte';
	import { CollapsibleContentBlock, MarkdownContent } from '#lib/components/app/index.ts';
	import { REASONING_SCROLL_AT_BOTTOM_THRESHOLD_PX, SETTINGS_KEYS } from '#lib/constants/index.ts';
	import { AgenticSectionType } from '#lib/enums/index.ts';
	import { settingsStore } from '#lib/stores/index.ts';
	import { reasoningPanelStore } from '#lib/stores/reasoning-panel.svelte.ts';
	import { sideSectionsStore } from '#lib/stores/side-sections.svelte.ts';
	import type { AgenticSection, DatabaseMessageExtra } from '#lib/types/index.ts';
	import { countWords, showsReasoningLine } from '#lib/utils/reasoning-turns.ts';

	interface Props {
		section: AgenticSection;
		open: boolean;
		isStreaming: boolean;
		hasReasoningError?: boolean;
		attachments?: DatabaseMessageExtra[];
		onToggle?: () => void;
	}

	let {
		attachments,
		hasReasoningError = false,
		isStreaming,
		onToggle,
		open,
		section
	}: Props = $props();

	const fullHeightBlocks = $derived(
		Boolean(settingsStore.config[SETTINGS_KEYS.FULL_HEIGHT_BLOCKS])
	);

	const currentConfig = settingsStore.config;

	const REASONING_HEADER = 'Reasoning';
	const REASONING_HEADER_PENDING = 'Reasoning...';
	const REASONING_SUBTITLE_ERROR = 'Error';
	const REASONING_SUBTITLE_CANCELLED = 'Cancelled';

	const isPending = $derived(section.type === AgenticSectionType.REASONING_PENDING);
	const title = $derived(isPending && isStreaming ? REASONING_HEADER_PENDING : REASONING_HEADER);
	const subtitle = $derived.by(() => {
		if (isPending && !isStreaming) {
			return hasReasoningError ? REASONING_SUBTITLE_ERROR : REASONING_SUBTITLE_CANCELLED;
		}

		if (section.wasInterrupted) {
			return hasReasoningError ? REASONING_SUBTITLE_ERROR : REASONING_SUBTITLE_CANCELLED;
		}

		return isStreaming ? '' : undefined;
	});
	const shimmerTitle = $derived(isPending && isStreaming);

	// With the side sections on screen the text lives there and the chat keeps only
	// a "Reasoning..." line while the model is still thinking; otherwise (a
	// split-screen pane, or the user's choice) the block is drawn as it always was.
	const compact = $derived(
		sideSectionsStore.available && !sideSectionsStore.reasoningInline && !!section.messageId
	);
	const words = $derived(countWords(section.content));
	const selected = $derived(
		!!section.messageId && reasoningPanelStore.selectedId === section.messageId
	);

	function showInSection() {
		if (!section.messageId) return;

		reasoningPanelStore.select(section.messageId);
		sideSectionsStore.reveal('reasoning');
	}

	let scrollEl: HTMLDivElement | undefined = $state();

	const SCROLL_BOTTOM_THRESHOLD_PX = REASONING_SCROLL_AT_BOTTOM_THRESHOLD_PX;

	let userScrolledUp = $state(false);
	let lastScrollTop = 0;
	let pendingFrame: number | null = null;

	function isAtBottom(): boolean {
		if (!scrollEl) return false;

		return (
			scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop <=
			SCROLL_BOTTOM_THRESHOLD_PX
		);
	}

	function scrollToBottomOnFrame() {
		if (pendingFrame !== null || !scrollEl || userScrolledUp) return;

		pendingFrame = requestAnimationFrame(() => {
			pendingFrame = null;

			// User may scroll between scheduling and paint.
			if (scrollEl && !userScrolledUp) {
				scrollEl.scrollTop = scrollEl.scrollHeight;
			}
		});
	}

	function handleScrollEvent() {
		if (!scrollEl) return;

		const isScrollingUp = scrollEl.scrollTop < lastScrollTop;

		if (isScrollingUp && !isAtBottom()) {
			userScrolledUp = true;
		} else if (isAtBottom()) {
			userScrolledUp = false;
		}

		lastScrollTop = scrollEl.scrollTop;
	}

	$effect(() => {
		void section.content;

		if (!scrollEl || !isPending || !isStreaming) return;

		scrollToBottomOnFrame();
	});

	$effect(() => {
		// Layout shifts that don't change section.content (markdown re-parse,
		// syntax-highlight settle, image loads).
		if (!scrollEl || !isPending || !isStreaming) return;

		const observer = new MutationObserver(() => scrollToBottomOnFrame());

		observer.observe(scrollEl, {
			characterData: true,
			childList: true,
			subtree: true
		});

		return () => observer.disconnect();
	});

	$effect(() => {
		// Pin to bottom at the start of each round.
		if (!isPending) {
			userScrolledUp = false;
			lastScrollTop = 0;
		}
	});
</script>

{#if compact}
	{#if showsReasoningLine(isPending, isStreaming)}
	<button
		aria-pressed={selected}
		class="text-muted-foreground hover:bg-muted-foreground/10 -mx-1 my-1 flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-body {selected
			? 'bg-muted-foreground/10'
			: ''}"
		data-testid="reasoning-row"
		onclick={showInSection}
		type="button"
	>
		<Lightbulb class="h-4 w-4 shrink-0" />
		<span class:shimmer-text={shimmerTitle}>{title}</span>

		{#if subtitle}
			<span class="text-caption">{subtitle}</span>
		{/if}

		<span class="ml-auto text-caption opacity-70">{words} words</span>
	</button>
	{/if}
{:else}
<CollapsibleContentBlock
	class="my-2"
	{onToggle}
	{open}
	pinnedChevron
	{shimmerTitle}
	{subtitle}
	{title}
>
	<div
		bind:this={scrollEl}
		class={['reasoning-content', !fullHeightBlocks && 'is-clamped']}
		onscroll={handleScrollEvent}
	>
		{#if currentConfig.renderThinkingAsMarkdown}
			<MarkdownContent {attachments} class="text-muted-foreground" content={section.content} />
		{:else}
			<div
				class="text-body-sm leading-relaxed wrap-break-word whitespace-pre-wrap text-muted-foreground"
			>
				{section.content}
			</div>
		{/if}
	</div>
</CollapsibleContentBlock>
{/if}

<style>
	.reasoning-content.is-clamped {
		/* page zoom shrinks the viewport, keep the box inside it */
		max-height: min(28rem, 50dvh);
		overflow-y: auto;
		scrollbar-gutter: stable;
		padding-right: 0.25rem;
	}
</style>
