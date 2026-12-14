<script lang="ts">
	// One setting: a label, a line saying what it does, and a switch. The switch shows what the setting is, not what was clicked: when the change is refused (the browser denies notifications) or stored differently, it returns to the real value after the handler.
	import { Switch } from '@ggml-org/llama-ui/ui/switch';

	interface Props {
		/** What the setting is right now. */
		checked: boolean;
		description?: string;
		disabled?: boolean;
		label: string;
		/** Called with the wanted value; may be async. */
		onChange: (value: boolean) => void | Promise<void>;
		testid?: string;
	}

	let { checked, description = '', disabled = false, label, onChange, testid }: Props = $props();

	let value = $state(false);

	$effect(() => {
		value = checked;
	});

	async function changed(next: boolean) {
		try {
			await onChange(next);
		} finally {
			value = checked;
		}
	}
</script>

<div class="flex items-start justify-between gap-4 py-1.5">
	<div class="min-w-0">
		<p class="text-sm text-foreground">{label}</p>

		{#if description}
			<p class="text-xs text-muted-foreground">{description}</p>
		{/if}
	</div>

	<Switch
		aria-label={label}
		bind:checked={value}
		class="mt-0.5"
		{disabled}
		onCheckedChange={changed}
		data-testid={testid}
	/>
</div>
