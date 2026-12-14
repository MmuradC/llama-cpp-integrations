<script lang="ts">
	// The frame the peek renders in (Zen's Glance, transplanted): the page floats over the chat, which stays mounted where it was, and closing returns to it. See ./store.svelte.ts for why it is one key, not a stack.
	// Rendered once from +layout.svelte (the alias import is that file's, as with RightBar) so it survives route changes: a glance opened from the left bar must not unmount when the peek's page moves the hash.
	// It uses the app's glass card style (rounded-2xl, border, shadow-2xl, bg-background), not a Radix dialog: a peek is not a modal task. Esc and clicking the dim close it, and tab order stays outside it.
		import { Button } from '@ggml-org/llama-ui/ui/button';
	import { ArrowLeft, X } from '#lib/utils/panel-command-runtime.ts';
	import { GLANCE_ENTRIES } from './entries';
	import { glance } from './store.svelte';

	const entry = $derived(glance.current ? GLANCE_ENTRIES[glance.current] : null);
	/** A catalogued provider's own page is titled with its id, not the generic entry title. */
	const title = $derived(
		glance.current === 'otherProvider' && glance.param ? glance.param : (entry?.title ?? '')
	);

	function handleKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape' && glance.isOpen) {
			event.stopPropagation();
			glance.close();
		}
	}

	// The page underneath must not scroll while a peek covers it: two
	// scrollable surfaces under one wheel is the classic peek bug.
	$effect(() => {
		if (!glance.isOpen) return;

		const previous = document.body.style.overflow;
		document.body.style.overflow = 'hidden';

		return () => {
			document.body.style.overflow = previous;
		};
	});
</script>

<svelte:window onkeydown={handleKeydown} />

{#if entry}
	{@const Body = entry.Component}

	<!-- Backdrop: dims and blurs the chat rather than hiding it - the point is
	     that you can still see what you were reading underneath. -->
	<div
		class="bg-background/50 fixed inset-0 z-50 backdrop-blur-[2px]"
		role="presentation"
		onclick={() => glance.close()}
	></div>

	<div class="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-2 md:p-6">
		<!-- Size: a PEEK, not a page. It must leave the chat visibly around it on
		     every width - the old 94vw x 84vh (and 100dvw x 100dvh under md) filled
		     the screen and read as the very full-page navigation a glance exists to
		     avoid. Phone: 90vw x 76dvh, still inset on all sides. Desktop: 56rem x
		     64vh, capped, centred, chat visible behind. -->
		<div
			class="bg-background pointer-events-auto flex h-[76dvh] w-[90vw] flex-col overflow-hidden rounded-2xl border shadow-2xl md:h-[min(64vh,38rem)] md:w-[min(56rem,72vw)]"
			role="dialog"
			aria-modal="false"
			aria-label={title}
		>
			<!-- Header: title left, escape hatches right. Same 8px inset as the
			     bars' own rows so the peek reads as one of the app's surfaces. -->
			<div class="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1.5">
				<div class="flex min-w-0 items-center">
					{#if glance.previous}
						<Button
							variant="ghost"
							size="icon"
							class="h-8 w-8 shrink-0"
							title="Back to {GLANCE_ENTRIES[glance.previous.key].title}"
							aria-label="Back"
							onclick={() => glance.back()}
						>
							<ArrowLeft class="h-4 w-4" />
						</Button>
					{/if}

					<h2 class="min-w-0 truncate px-2 text-sm font-medium">{title}</h2>
				</div>

				<div class="flex shrink-0 items-center gap-1">
					<Button
						variant="ghost"
						size="icon"
						class="h-8 w-8"
						title="Close (Esc)"
						aria-label="Close"
						onclick={() => glance.close()}
					>
						<X class="h-4 w-4" />
					</Button>
				</div>
			</div>

			<!-- The peek's body scrolls on its own, inside the card. -->
			<div class="min-h-0 flex-1 overflow-y-auto">
				{#if glance.current === 'otherProvider'}
					<Body provider={glance.param ?? ''} />
				{:else}
					<Body />
				{/if}
			</div>
		</div>
	</div>
{/if}
