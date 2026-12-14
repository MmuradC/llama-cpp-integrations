<script lang="ts">
	// The way out of the open incognito chat, shown where the chat is (the panel is collapsed while a chat is used). The start screen says it itself, so nothing is drawn there. It sits at the top, covering neither the greeting nor the composer. While incognito is on or armed the composer gets a dashed outline (app.css).
	import { conversationsStore } from '#lib/stores/index.ts';
	import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { EyeOff, toast } from '#lib/utils/panel-command-runtime.ts';
	import { leaveIncognitoChat } from './incognito';

	/** Hidden while the phone's expanded right drawer covers the screen; the
	 *  drawer's own incognito row carries the state there. */
	let { hidden = false } = $props();

	const pending = $derived(incognitoChatStore.pending);
	const active = $derived(incognitoChatStore.isActive(conversationsStore.activeConversation?.id));
	const shown = $derived(active && !hidden);

	$effect(() => {
		document.body.toggleAttribute('data-incognito', pending || active);
	});

	async function end(): Promise<void> {
		await leaveIncognitoChat();
		toast.message('Incognito chat ended', { description: 'It was never written to disk.' });
	}
</script>

{#if shown}
	<div class="pointer-events-none fixed top-14 left-1/2 z-20 -translate-x-1/2">
		<div
			class="bg-background/95 pointer-events-auto flex items-center gap-2 rounded-full border border-dashed py-1 pr-1 pl-3 whitespace-nowrap shadow-sm backdrop-blur"
			role="status"
		>
			<EyeOff class="h-3.5 w-3.5 shrink-0" />
			<span class="text-xs font-medium">Incognito - not saved</span>
			<Button
				aria-label="End incognito chat"
				class="h-6 shrink-0 px-2.5 text-[11px]"
				onclick={end}
				size="sm"
				variant="secondary"
			>
				End
			</Button>
		</div>
	</div>
{/if}
