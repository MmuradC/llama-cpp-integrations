<script lang="ts">
	// llama-cpp-integrations: while the split screen is open, the shell draws ONE tab band above
	// every column (panel/frontend/split-screen/SplitTabBar.svelte), so this strip steps aside.
	// ChatGutters puts the side sections in the empty space beside the chat.
	import { ChatScreen, ChatTabs } from '#lib/components/app/index.ts';
	import ChatGutters from '#lib/components/app/chat/ChatGutters/ChatGutters.svelte';
	import { NEW_CHAT_TAB_ID, URL_PARAMS } from '#lib/constants/index.ts';
	import { deviceStore, settingsStore, tabsStore, uiStore } from '#lib/stores/index.ts';
	import { splitScreen } from '@mcp-panel/split-screen/store.svelte';
	import { page } from '$app/state';
	import { onDestroy } from 'svelte';

	let { children } = $props();

	// set before ChatScreen starts, so a `?q=` link never draws the new-chat screen first
	uiStore.deepLinkPrompt = page.url.searchParams.get(URL_PARAMS.QUERY);

	// the new-chat screen is the bare `#/` route (no conversation id)
	let showCenteredEmpty = $derived(!page.params.id);

	let showTabs = $derived(
		Boolean(settingsStore.config.conversationTabs) &&
			!splitScreen.visible &&
			!splitScreen.childPane &&
			(page.params.id || tabsStore.openTabs.some((id) => id !== NEW_CHAT_TAB_ID))
	);

	$effect(() => {
		const id = page.params.id ?? (page.route.id === '/(chat)' ? NEW_CHAT_TAB_ID : undefined);

		if (id && settingsStore.config.conversationTabs) {
			tabsStore.syncWithRoute(id);
		}
	});

	onDestroy(() => tabsStore.leaveTabs());
</script>

<!-- the tab bar's height with its padding, so the chat column still fits the viewport; in the
     title bar strip, only what of the bar the strip can't hold -->
<div
	class={[
		showTabs && 'md:[--chat-tabs-offset:var(--chat-tabs-height)]',
		showTabs &&
			(deviceStore.isWindowControlsOverlay
				? 'md:[--chat-tabs-height:max(0px,calc(var(--chat-tabs-bar-height)-var(--titlebar-area-height)))]'
				: 'md:[--chat-tabs-height:calc(var(--chat-tabs-padding-top)+var(--chat-tabs-bar-height))]')
	]}
>
	{#if showTabs}
		<ChatTabs />
	{/if}

	<ChatScreen {showCenteredEmpty} />

	<!-- side sections in the empty space beside the chat; measures this wrapper -->
	<ChatGutters />
</div>

{@render children?.()}
