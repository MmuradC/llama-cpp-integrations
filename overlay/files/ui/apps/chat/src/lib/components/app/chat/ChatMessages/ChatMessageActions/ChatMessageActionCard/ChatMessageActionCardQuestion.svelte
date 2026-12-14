<script lang="ts">
	import ChatMessageActionCard from './ChatMessageActionCard.svelte';
	import { MessageCircleQuestion } from '@lucide/svelte';
	import { Button } from '@ggml-org/llama-ui/ui/button';

	interface Props {
		multi: boolean;
		onAnswer: (answer: string[] | null) => void;
		options: string[];
		question: string;
	}

	let { multi, onAnswer, options, question }: Props = $props();

	let selected = $state<string[]>([]);
	let other = $state('');

	function toggle(option: string) {
		selected = selected.includes(option)
			? selected.filter((item) => item !== option)
			: [...selected, option];
	}

	function submit() {
		const free = other.trim();
		const answer = free ? [...selected, free] : selected;

		if (answer.length > 0) onAnswer(answer);
	}
</script>

<ChatMessageActionCard icon={MessageCircleQuestion}>
	{#snippet message()}
		<span class="font-medium">{question}</span>
	{/snippet}

	{#snippet actions()}
		<div class="flex w-full min-w-0 flex-col gap-2">
			<div class="flex flex-wrap gap-2">
				{#each options as option (option)}
					<Button
						aria-pressed={multi ? selected.includes(option) : undefined}
						class="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal break-words"
						onclick={() => (multi ? toggle(option) : onAnswer([option]))}
						size="sm"
						variant={multi && selected.includes(option) ? 'default' : 'secondary'}
					>
						{option}
					</Button>
				{/each}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<input
					aria-label="Other answer"
					bind:value={other}
					class="min-w-[12rem] flex-1 rounded-md border border-border bg-background px-2 py-1 text-body-sm"
					onkeydown={(event) => {
						if (event.key === 'Enter') submit();
					}}
					placeholder="Other..."
					type="text"
				/>

				{#if multi || other.trim()}
					<Button
						disabled={selected.length === 0 && !other.trim()}
						onclick={submit}
						size="sm"
					>
						Send
					</Button>
				{/if}

				<Button onclick={() => onAnswer(null)} size="sm" variant="ghost">Skip</Button>
			</div>
		</div>
	{/snippet}
</ChatMessageActionCard>
