<script lang="ts">
	/** The conversation's media as a grid of thumbnails. */
	import { FileText, Film, Music, ScrollText, X } from '@lucide/svelte';
	import type { ChatMediaItem } from '#lib/utils/chat-media.ts';

	interface Props {
		items: ChatMediaItem[];
		onOpen: (index: number) => void;
		onRemove: (item: ChatMediaItem) => void;
		onShow: (item: ChatMediaItem) => void;
	}

	let { items, onOpen, onRemove, onShow }: Props = $props();
</script>

<ul class="grid grid-cols-3 gap-1.5" data-testid="gutter-media-grid">
	{#each items as item, index (item.id)}
		<li class="group relative aspect-square">
			<button
				aria-label={`Open ${item.name}`}
				class="border-border/60 bg-muted/40 hover:border-foreground/40 flex h-full w-full items-center justify-center overflow-hidden rounded-md border"
				onclick={() => onOpen(index)}
				title={`${item.name} - ${item.source === 'you' ? 'you' : 'tool'}`}
				type="button"
			>
				{#if item.src && (item.kind === 'image' || item.kind === 'pdf')}
					<img alt={item.name} class="h-full w-full object-cover" loading="lazy" src={item.src} />
				{:else}
					<span class="text-muted-foreground flex flex-col items-center gap-1 px-1">
						{#if item.kind === 'video'}
							<Film class="h-5 w-5" />
						{:else if item.kind === 'audio'}
							<Music class="h-5 w-5" />
						{:else if item.kind === 'pdf'}
							<ScrollText class="h-5 w-5" />
						{:else}
							<FileText class="h-5 w-5" />
						{/if}

						<span class="line-clamp-2 w-full text-center text-caption-sm break-all">{item.name}</span>
					</span>
				{/if}
			</button>

			<button
				aria-label={`Delete ${item.name}`}
				class="bg-background/80 text-muted-foreground hover:text-foreground absolute top-0.5 left-0.5 hidden rounded p-0.5 group-focus-within:block group-hover:block pointer-coarse:block"
				data-testid="gutter-media-remove"
				onclick={() => onRemove(item)}
				title="Delete"
				type="button"
			>
				<X class="h-3 w-3" />
			</button>

			<button
				aria-label="Show in chat"
				class="bg-background/80 text-muted-foreground hover:text-foreground absolute top-0.5 right-0.5 hidden rounded px-1 text-caption-sm group-focus-within:block group-hover:block"
				onclick={() => onShow(item)}
				type="button"
			>
				Show
			</button>
		</li>
	{/each}
</ul>
