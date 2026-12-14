<script lang="ts">
	/** The frame every side section shares: a title with a count (click to fold the body) and one button that hides the section (its chip stays). */
	import { Trash2, X } from '@lucide/svelte';
	import type { Snippet } from 'svelte';

	interface Props {
		children: Snippet;
		class?: string;
		collapsed: boolean;
		count?: number | string;
		/** Take every entry off the card; absent when there is nothing to take. */
		onClear?: () => void;
		onHide?: () => void;
		onToggle: () => void;
		testid: string;
		title: string;
	}

	let {
		children,
		class: className = '',
		collapsed,
		count,
		onClear,
		onHide,
		onToggle,
		testid,
		title
	}: Props = $props();

	const iconButton =
		'text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground flex h-6 w-6 shrink-0 items-center justify-center rounded-md';
</script>

<section
	class="border-border/60 bg-background/95 pointer-events-auto flex min-h-0 flex-col overflow-hidden rounded-xl border text-body-sm shadow-(--elevation-control) backdrop-blur {className}"
	data-gutter-root
	data-testid={testid}
>
	<header class="flex items-center gap-1 px-3 py-2">
		<button
			aria-expanded={!collapsed}
			aria-label={collapsed ? `Expand ${title}` : `Collapse ${title}`}
			class="flex min-w-0 flex-1 items-center gap-2 text-left"
			onclick={onToggle}
			title={collapsed ? 'Expand' : 'Collapse'}
			type="button"
		>
			<span class="truncate font-medium">{title}</span>

			{#if count !== undefined}
				<span class="text-muted-foreground text-caption">{count}</span>
			{/if}
		</button>

		{#if onClear}
			<button
				aria-label={`Clear all ${title}`}
				class={iconButton}
				data-testid={`${testid}-clear`}
				onclick={onClear}
				title="Delete all"
				type="button"
			>
				<Trash2 class="h-3.5 w-3.5" />
			</button>
		{/if}

		{#if onHide}
			<button aria-label={`Hide ${title}`} class={iconButton} onclick={onHide} type="button">
				<X class="h-3.5 w-3.5" />
			</button>
		{/if}
	</header>

	{#if !collapsed}
		<div class="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
			{@render children()}
		</div>
	{/if}
</section>
