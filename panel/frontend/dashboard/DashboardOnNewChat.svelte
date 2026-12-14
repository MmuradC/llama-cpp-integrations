<script lang="ts">
	// Shows the usage dashboard on the New Chat screen only. Rendered by RightBar.svelte outside its expanded/collapsed branch, so it is mounted whatever the panel does. It cannot be a sibling of the composer (that edits llama.cpp's screen), so it overlays the free space below the composer. That space is measured, not assumed: a fixed height cap reached into the text area on shorter viewports. The card gets exactly the room left and is not drawn if there is too little.
	import { page } from '$app/state';
	import { conversationsStore } from '#lib/stores/index.ts';
	import UsageDashboard from './UsageDashboard.svelte';

	/** inline mode: no fixed positioning or measuring; the dashboard renders in the document flow. Used at the top of the expanded drawer on phones, where the overlay card never passes its MIN_HEIGHT_PX gate. */
	let { inline = false } = $props();

	/** Gap kept between the composer and the card, in pixels. */
	const GAP_PX = 16;
	/** Below this there is no room for a useful card, so it stays hidden. */
	const MIN_HEIGHT_PX = 140;

	let available = $state(0);
	/** The chat column's on-screen box, so the card overlays that column. In a split the window centre is the seam between two chats and a card there covers both. Measured from the composer, which lives in the column. */
	let column = $state<{ left: number; width: number } | null>(null);

	/** The start screen: no conversation open and the route is not a chat. Both are needed: New Chat clears the active conversation before any chat URL is involved, and a loading chat has one. */
	const onStartScreen = $derived(
		conversationsStore.activeConversation === null && !page.url.hash.includes('/chat/')
	);

	$effect(() => {
		if (!onStartScreen || inline) return;

		function measure(): void {
			const composer = document.querySelector('form');

			if (!composer) {
				available = 0;

				return;
			}

			const rect = composer.getBoundingClientRect();
			const space = window.innerHeight - rect.bottom - GAP_PX;

			available = space >= MIN_HEIGHT_PX ? space : 0;
			column = { left: rect.left, width: rect.width };
		}

		measure();

		// The composer moves as hints appear (a working-directory chip, the
		// scroll hint) and the window can be resized, so keep measuring.
		const timer = setInterval(measure, 500);

		window.addEventListener('resize', measure);

		// A sidebar opening or closing slides the chat column over ~200 ms; the 500 ms poll above noticed late and the card jumped. While anything transitions, follow the column every frame; the burst stops itself shortly after the last transition starts.
		const BURST_MS = 450;
		let burstUntil = 0;
		let frame = 0;

		function follow(): void {
			measure();
			frame = performance.now() < burstUntil ? requestAnimationFrame(follow) : 0;
		}

		function onTransition(event: Event): void {
			// the card's own hover effects say nothing about the column
			if ((event.target as Element | null)?.closest?.('[data-usage-card]')) return;

			burstUntil = performance.now() + BURST_MS;

			if (!frame) frame = requestAnimationFrame(follow);
		}

		document.addEventListener('transitionrun', onTransition, true);

		return () => {
			clearInterval(timer);
			window.removeEventListener('resize', measure);
			document.removeEventListener('transitionrun', onTransition, true);

			if (frame) cancelAnimationFrame(frame);
		};
	});
</script>

{#if onStartScreen && (inline || available > 0)}
	{#if inline}
		<div class="pointer-events-auto px-1 pb-2">
			<UsageDashboard />
		</div>
	{:else}
		<div
			class="pointer-events-none fixed z-10 overflow-y-auto"
			style="left: {column?.left ?? 0}px; width: {column?.width ?? 0}px; bottom: {GAP_PX}px; max-height: {available}px;"
		>
			<div class="mx-auto w-[min(64rem,calc(100%-2rem))]" data-usage-card>
				<UsageDashboard />
			</div>
		</div>
	{/if}
{/if}
