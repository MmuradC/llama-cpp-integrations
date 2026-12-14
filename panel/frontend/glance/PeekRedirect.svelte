<script lang="ts">
	// The route of a page that must never be a page: it opens the peek the page belongs to over the start screen and drops itself from history. Reached by a typed address, a reload on a provider's address, or a plain link. Replaces rather than pushes, so Back does not return to an empty route.
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import type { GlanceKey } from './entries';
	import { glance } from './store.svelte';

	let { entry, param = null }: { entry: GlanceKey; param?: string | null } = $props();

	onMount(() => {
		glance.open(entry, param);
		void goto('#/', { replaceState: true });
	});
</script>
