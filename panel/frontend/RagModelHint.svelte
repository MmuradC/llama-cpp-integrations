<script lang="ts">
	// RAG turns text into vectors with an embedding model. When the router has none the error says the model was not found; this turns that into a way out: the app's Discover Models page.
	let { message = '' }: { message?: string | null } = $props();

	const missing = $derived(/model|embed/i.test(message ?? '') && /not found|no such|unknown|missing|embed/i.test(message ?? ''));
</script>

{#if missing}
	<p class="text-xs text-muted-foreground" data-testid="rag-find-embedding-model">
		No embedding model yet? Open Models, then Discover Models, and search for one (for example
		mxbai-embed-large).
	</p>
{/if}
