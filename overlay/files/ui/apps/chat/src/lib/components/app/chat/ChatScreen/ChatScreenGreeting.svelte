<script lang="ts">
	import { EyeOff } from '@lucide/svelte';
	import { CHAT_FORM_RESIZE_MS, CHAT_GREETING_ENTER_DELAY_MS } from '#lib/constants/index.ts';
	import { conversationsStore, serverStore } from '#lib/stores/index.ts';
	// llama-cpp-integrations: a new chat can be started incognito from here
	import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';

	interface Props {
		/** Transparent but still in place, e.g. behind the expanded chat form. */
		faded?: boolean;
		/** Shown at once, without the entry: a phone's form never moves, so there is none to wait for. */
		instant?: boolean;
		isEmpty: boolean;
	}

	let { faded = false, instant = false, isEmpty = false }: Props = $props();

	const activeId = $derived(conversationsStore.activeConversation?.id);
	const incognito = $derived(incognitoChatStore.pending || incognitoChatStore.isActive(activeId));

	function toggle() {
		if (incognitoChatStore.pending) incognitoChatStore.cancelPending();
		else incognitoChatStore.requestNext();
	}

	let hasEntered = $state(false);

	// Starts the entry only once the greeting has been painted hidden, so it
	// plays on a refresh or a first visit too, when the first frames are busy
	// loading the app, not just after the form moves.
	$effect(() => {
		if (!isEmpty) {
			hasEntered = false;

			return;
		}

		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => (hasEntered = true));
		});

		return () => cancelAnimationFrame(frame);
	});

	let enterClass = $derived([
		'transition-opacity duration-300 ease-out-quint',
		!hasEntered && !instant && 'opacity-0'
	]);
</script>

<!-- fades out right away, and back in once the collapsing form has settled -->
<div
	style:transition-delay="{faded ? 0 : CHAT_FORM_RESIZE_MS}ms"
	class={[
		'transition-opacity duration-300',
		faded && 'opacity-0',
		'pointer-events-none mb-4 hidden px-4 text-center text-balance',
		isEmpty && 'md:mb-8 block!',
		isEmpty && !faded && 'pointer-events-auto',
		// held just above the middle of a phone screen, so the form growing into its
		// expanded editor never pushes it: it only fades. Its place is counted from the
		// form's wrapper, which floats above the screen's bottom until it is a sheet
		isEmpty && 'max-md:fixed max-md:inset-x-0 max-md:mb-0',
		isEmpty &&
			(faded
				? 'max-md:bottom-[calc(50dvh+1rem)]'
				: 'max-md:bottom-[calc(50dvh+1rem-var(--chat-form-bottom-position,0px))]'),
		// out of the page flow on desktop, just above the form: inside the form
		// wrapper's top padding, so showing it never changes the wrapper's height
		isEmpty && 'md:absolute md:inset-x-0 md:bottom-[calc(100%-var(--chat-form-padding-top))]'
	]}
>
	<div style:transition-delay="{CHAT_GREETING_ENTER_DELAY_MS}ms" class={enterClass}>
		<h1 class="mb-2 text-heading tracking-tight md:text-display">
			{incognito ? 'Incognito chat' : 'Hello there'}
		</h1>

		<p class="mx-auto max-w-xl text-muted-foreground md:text-title md:font-normal">
			{#if incognito}
				Not saved to your history; a reload forgets it. The model provider still sees your
				messages, and commands and file changes stay.
			{:else}
				{serverStore.props?.modalities?.audio ? 'Record audio, type a message ' : 'Type a message'}
				or upload files to get started
			{/if}
		</p>

		{#if !activeId}
			<button
				aria-pressed={incognitoChatStore.pending}
				class="pointer-events-auto mt-3 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption transition-colors {incognitoChatStore.pending
					? 'border-dashed border-foreground/40 bg-muted text-foreground'
					: 'border-border/60 text-muted-foreground hover:text-foreground'}"
				data-testid="incognito-toggle"
				onclick={toggle}
				type="button"
			>
				<EyeOff class="h-3.5 w-3.5" />
				{incognitoChatStore.pending ? 'Incognito is on' : 'Incognito'}
			</button>
		{/if}
	</div>
</div>
