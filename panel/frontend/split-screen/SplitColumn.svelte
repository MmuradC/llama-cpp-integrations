<script lang="ts">
	// Lives outside llama.cpp's source tree (see ../README.md). One pane: the iframe running the same UI in its own realm (see store.svelte.ts), and nothing else. Conversation management is llama.cpp's: the pane renders the app's real tab strip (the shell's ChatTabs mount), so it behaves like a column of the app, not a preview widget.
	// The controls are a hover overlay, not a bar: a bar costs 36 px of every pane for three buttons, and a pane's top belongs to the tab strip. The document scrolls the window (the chat's AutoScrollController binds document.documentElement), so the column is `sticky top-0 h-dvh` and stays put while the chat column scrolls.
	import { browser } from '$app/env';
	import { ArrowLeftRight, RotateCw, X } from '#lib/utils/panel-command-runtime.ts';
	import { collectPaneDraft } from './bridge';
	import { paneUrl, widthToCss } from './geometry';
	import { splitScreen, type SplitPane } from './store.svelte';

	let { pane, width }: { pane: SplitPane; width: number } = $props();

	let frame = $state<HTMLIFrameElement | undefined>();

	const src = $derived(
		browser ? paneUrl(window.location.pathname, pane.chatId, pane.id) : ''
	);

	/** Ask the pane to flush its draft before the document dies. A pane that cannot answer must not hang the close button; collectPaneDraft gives up after a moment. */
	async function close() {
		await collectPaneDraft(frame, pane.id);
		splitScreen.close(pane.id);
	}
</script>

<div
	class="group relative flex min-w-0 flex-col {splitScreen.stacked
		? 'w-full'
		: 'sticky shrink-0'}"
	data-testid="split-pane"
	data-pane-id={pane.id}
	onpointerdown={() => splitScreen.setActiveColumn(pane.id)}
	style={splitScreen.stacked
		? `height: calc(100dvh - var(--split-band, 0px)); width: 100%`
		: `top: var(--split-band, 0px); height: calc(100dvh - var(--split-band, 0px)); width: ${widthToCss(width)}`}
>
	<!-- Seam between columns. The one before a pane is the previous column's
	     boundary, drawn by the row; this one keeps the pane readable when the
	     row is stacked and there are no drag handles. -->
	<div class="pointer-events-none absolute inset-y-0 left-0 w-px bg-border/60"></div>

	{#key pane.generation}
		<!-- A click inside the frame focuses it, and that focus event is the
		     parent's only signal that this column is the one being used. -->
		<iframe
			bind:this={frame}
			class="min-h-0 w-full flex-1 border-0 bg-background"
			data-pane-id={pane.id}
			onfocus={() => splitScreen.setActiveColumn(pane.id)}
			src={src}
			title="Split screen chat"
		></iframe>
	{/key}

	<!-- An unsent draft is the one state worth showing without a hover. -->
	{#if splitScreen.hasDraft(pane)}
		<span
			aria-label="Unsaved draft in this pane"
			class="pointer-events-none absolute right-2 top-2 z-20 size-2 rounded-full bg-amber-500 ring-2 ring-background"
			role="img"
			title="Unsaved draft in this pane"
		></span>
	{/if}

	<!-- Controls: present on hover or when focused, out of the way otherwise. -->
	<div
		class="absolute right-1.5 top-1.5 z-20 flex items-center gap-0.5 rounded-md border border-border/60 bg-background/85 p-0.5 opacity-0 shadow-sm backdrop-blur-sm transition-opacity focus-within:opacity-100 group-hover:opacity-100"
	>
		<button
			aria-label="Swap with the main column"
			class="text-muted-foreground inline-flex size-6 items-center justify-center rounded hover:bg-foreground/10 hover:text-foreground"
			onclick={() => splitScreen.swap(pane.id)}
			title="Swap with the main column"
			type="button"
		>
			<ArrowLeftRight class="size-3.5" strokeWidth={2} />
		</button>
		<button
			aria-label="Reload pane"
			class="text-muted-foreground inline-flex size-6 items-center justify-center rounded hover:bg-foreground/10 hover:text-foreground"
			onclick={() => splitScreen.reload(pane.id)}
			title="Reload pane"
			type="button"
		>
			<RotateCw class="size-3.5" strokeWidth={2} />
		</button>
		<button
			aria-label="Close split"
			class="text-muted-foreground inline-flex size-6 items-center justify-center rounded hover:bg-destructive/10 hover:text-destructive"
			onclick={close}
			title="Close this pane"
			type="button"
		>
			<X class="size-3.5" strokeWidth={2} />
		</button>
	</div>
</div>
