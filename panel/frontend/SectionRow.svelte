<script lang="ts">
	// Lives outside llama.cpp's source tree (see ../README.md). One row that opens a page: the left aside's row anatomy (SidebarNavigationActions) plus a trailing chevron, as every such row is a destination, not a control.
	// Shared, not copied per page: rows once drifted into looking like boxes because the ghost variant's backdrop-blur-sm paints its rectangle over the panel's backdrop-blur-xl glass. One copy cannot re-diverge.
	import type { Component } from 'svelte';
	import { goto } from '$app/navigation';
	import { glanceTargetForHref, type GlanceKey } from './glance/entries';
	import { glance } from './glance/store.svelte';
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Button } from '@ggml-org/llama-ui/ui/button';
	// The left aside's own icon size, so the two bars cannot drift apart.
	import { ICON_CLASS_DEFAULT } from '#lib/constants/index.ts';
	import { ChevronRight } from '#lib/utils/panel-command-runtime.ts';

	interface Props {
		icon: Component;
		label: string;
		href: string;
		/** Right-aligned figure. Left out (not a dash) when the thing it counts could not be read, so the row reads as navigation, not a failed measurement. */
		value?: string;
		tooltip?: string;
		/** A chip before the figure for a state that needs calling out (a provider with no key). Absent is normal, like the panel's other badges, which mark only exceptions. */
		badge?: string;
		/** Paints the row the way the left aside paints the route you are on. */
		active?: boolean;
		/** Peek to open instead of navigating to `href`. Used by the bars,
		 *  which must not move the route out from under an open chat. */
		glanceKey?: GlanceKey;
		/** Mirrors the row across the vertical axis: glyph at the right edge, no chevron. The right bar mirrors the left aside, where section rows are plain destinations; page lists keep the left-to-right row with the chevron. */
		mirror?: boolean;
	}

	let {
		icon: Icon,
		label,
		href,
		value = '',
		tooltip = '',
		badge = '',
		glanceKey,
		active = false,
		mirror = false
	}: Props = $props();
</script>

<!-- goto rather than href: the left bar's rows are anchors because their
     hrefs are real routes, but these links are hash paths and the panel has
     always navigated them through the router (see the provider rows this
     replaced), which keeps the hash the single source of where you are.

     The icon rides inside a span, never as the Button's direct child: the base
     class sizes a direct-child svg with has-[>svg]:px-3, which would put this
     row's icon 2px right of every other row's. -->
<Button
	class="w-full min-w-9 justify-between rounded-(--surface-row-radius) px-2 backdrop-blur-none! {mirror
		? 'flex-row-reverse'
		: ''} {active ? 'selected-row-surface text-accent-foreground' : ''}"
	variant="ghost"
	size="default"
	title={tooltip || label}
	onclick={() => {
		// A bar row always peeks: navigating would move the route from under the chat the bar was opened over (the bug when this row called goto).
		if (glanceKey) {
			glance.toggle(glanceKey);

			return;
		}

		// Inside an open peek a page's own row swaps the peek instead of navigating: leaving the route would take the chat with it, which a glance exists to prevent.
		const target = glanceTargetForHref(href);

		if (glance.isOpen && target) {
			glance.open(target.key, target.param);

			return;
		}

		void goto(href);
	}}
>
	<span class="flex min-w-0 items-center gap-2 px-0.5 {mirror ? 'flex-row-reverse text-right' : ''}">
		<Icon class={ICON_CLASS_DEFAULT} />
		<span class="min-w-0 truncate">{label}</span>
	</span>

	<span
		class="flex shrink-0 items-center gap-2 {mirror ? 'flex-row-reverse pr-2' : 'pl-2'}"
	>
		{#if badge}
			<Badge variant="destructive" class="text-[10px]">{badge}</Badge>
		{/if}
		{#if value}
			<span class="text-muted-foreground text-right text-[11px] tabular-nums">{value}</span>
		{/if}
		{#if !mirror}
			<ChevronRight class="text-muted-foreground h-3.5 w-3.5" />
		{/if}
	</span>
</Button>
