<script lang="ts">
	// One catalogued provider.
	// Never a full page: this route (typed address, reload, link) opens the peek and returns to the start screen. The page is @mcp-panel/ (see glance/entries.ts).
	import PeekRedirect from '@mcp-panel/glance/PeekRedirect.svelte';
	import { page } from '$app/state';
</script>

<PeekRedirect entry="otherProvider" param={page.params.provider} />
