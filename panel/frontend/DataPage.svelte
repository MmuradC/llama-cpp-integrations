<script lang="ts">
	// Data: the RAG side of the panel (the documents that get indexed and their collections). Lives outside llama.cpp's tree (see ../README.md); the route file is ui/apps/chat/src/routes/panel/data/+page.svelte, reached from the right bar's Data row.
	// Both rows read the same /api/rag/collections payload as the two pages behind them, so the counts cannot disagree and the list is not a second source.
	import { PANEL_ORIGIN } from './panel-origin';
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Database, FileText } from '#lib/utils/panel-command-runtime.ts';
	import { onMount } from 'svelte';
	import SectionRow from './SectionRow.svelte';

	const COLLECTIONS_URL = `${PANEL_ORIGIN}/api/rag/collections`;

	type RagDocument = {
		doc_id: string;
		filename: string;
		bytes: number;
		added_at: string;
		status: 'processing' | 'ready' | 'error';
		error: string | null;
		chunk_count: number;
	};

	type RagCollection = {
		id: string;
		name: string;
		description: string;
		created_at: string;
		chunk_count: number;
		documents: RagDocument[];
	};

	let collections = $state<RagCollection[] | null>(null);
	let loadError = $state('');

	const documentCount = $derived(
		collections?.reduce((total, c) => total + (c.documents?.length ?? 0), 0) ?? 0
	);

	function count(n: number, singular: string): string {
		return `${n} ${n === 1 ? singular : `${singular}s`}`;
	}

	async function load() {
		try {
			const res = await fetch(COLLECTIONS_URL, { signal: AbortSignal.timeout(10000) });
			const body = await res.json();
			if (!res.ok || !Array.isArray(body)) {
				throw new Error(body?.error ?? `HTTP ${res.status}`);
			}
			collections = body;
			loadError = '';
		} catch (err) {
			collections = null;
			loadError = err instanceof Error ? err.message : String(err);
		}
	}

	onMount(() => void load());
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16">
	<div>
		<h1 class="text-lg font-medium text-foreground">Data</h1>
		<p class="text-sm text-muted-foreground">
			Documents the retrieval tools can search, and the collections that hold them.
		</p>
	</div>

	{#if loadError}
		<Badge variant="destructive">{loadError}</Badge>
	{/if}

	<div class="flex flex-col gap-1">
		<!-- Documents first: uploading is how a collection gets anything in it,
		     so the page follows the order the work actually happens in. -->
		<SectionRow
			icon={FileText}
			label="RAG documents"
			href="#/rag"
			value={collections ? count(documentCount, 'document') : ''}
			tooltip="Index, upload and manage documents for retrieval"
		/>
		<SectionRow
			icon={Database}
			label="RAG collections"
			href="#/rag-collections"
			value={collections ? count(collections.length, 'collection') : ''}
			tooltip="Browse, inspect and delete whole collections"
		/>
	</div>

	<!-- Devices and the conversation export/import moved to the Integrations page
	     (they are settings of this package, not RAG data). -->

	{#if collections && collections.length > 0}
		<div class="flex flex-col gap-1">
			<h2
				class="text-muted-foreground inline-flex h-8 shrink-0 items-center rounded-md px-2 text-xs font-medium"
			>
				On disk
			</h2>

			{#each collections as collection (collection.id)}
				<!-- Read-only by design: deleting a collection and its vectors is
				     the collections page's job, where the confirmation lives. -->
				<div class="hover:bg-muted-foreground/10 flex min-h-9 items-center gap-2 rounded-md px-2 py-1">
					<span class="min-w-0 flex-1 truncate">{collection.name}</span>
					<span class="text-muted-foreground shrink-0 text-[11px] tabular-nums">
						{count(collection.documents?.length ?? 0, 'doc')} - {collection.chunk_count} chunks
					</span>
				</div>
			{/each}
		</div>
	{/if}
</div>
