<script lang="ts">
	// Lives outside llama.cpp's source tree (see ../README.md). The one tab band: browser-style, above every column, present only while a split is open. It is llama.cpp's tab management (the same tabsStore list and conversation names as the app's strip) but acts on whichever column you last touched, which a per-column strip could not. Clicking a tab in a pane navigates it (a message to its document) instead of remounting, so the pane keeps scroll, streams and drafts.
	// Styling is copied from the app's strip (ChatTabs.svelte, ChatTabsItem.svelte, ChatTabsNewChatButton.svelte): same 40 px row, h-8 rounded-lg items with backdrop-blur-xl, same hover pair and close button. A band that looks like a panel widget was the first version's mistake; users already recognise a tab row.
	import { page } from '$app/state';
	import { NEW_CHAT_LABEL, NEW_CHAT_TAB_ID, UNNAMED_CHAT_LABEL } from '#lib/constants/index.ts';
	import { conversationsStore, tabsStore } from '#lib/stores/index.ts';
	import { Plus, SquarePen, X } from '#lib/utils/panel-command-runtime.ts';
	import { splitScreen } from './store.svelte';

	const tabs = $derived(
		tabsStore.openTabs.map((id) => ({
			id,
			isNewChat: id === NEW_CHAT_TAB_ID,
			name:
				id === NEW_CHAT_TAB_ID
					? NEW_CHAT_LABEL
					: (conversationsStore.conversations.find((conversation) => conversation.id === id)?.name ??
						UNNAMED_CHAT_LABEL)
		}))
	);

	/** Conversation the focused column is showing - that is what the band marks
	 *  as the active tab, not the main route. */
	const activeId = $derived.by(() => {
		if (splitScreen.activeColumn === 'main') {
			return page.params.id ?? NEW_CHAT_TAB_ID;
		}

		const pane = splitScreen.panes.find((candidate) => candidate.id === splitScreen.activeColumn);

		return pane ? (splitScreen.conversationOf(pane) ?? NEW_CHAT_TAB_ID) : NEW_CHAT_TAB_ID;
	});

	/** Which column the band drives, and how to label it for the reader. */
	const target = $derived.by(() => {
		if (splitScreen.activeColumn === 'main') {
			return { label: 'main', paneId: null as string | null };
		}

		const index = splitScreen.panes.findIndex((pane) => pane.id === splitScreen.activeColumn);

		return { label: `pane ${index + 1}`, paneId: index === -1 ? null : splitScreen.activeColumn };
	});

	function activate(id: string) {
		if (target.paneId) {
			splitScreen.navigate(target.paneId, id === NEW_CHAT_TAB_ID ? null : id);
		} else {
			void tabsStore.activate(id);
		}
	}

	function closeTab(id: string, event: MouseEvent) {
		event.preventDefault();
		event.stopPropagation();

		// not active: closing a tab must not navigate the main column out from
		// under a pane the user is working in.
		tabsStore.close(id, false);

		if (target.paneId && activeId === id) {
			splitScreen.navigate(target.paneId, null);
		}
	}

	function newChat() {
		if (target.paneId) {
			splitScreen.navigate(target.paneId, null);
		} else {
			void conversationsStore.openNewChat();
		}
	}
	let { insetLeft = 0, insetRight = 0 }: { insetLeft?: number; insetRight?: number } = $props();

	/**
	 * Horizontal insets in px, applied here and not by a wrapper: this element is `sticky top-0`, and a plain wrapper div makes the containing block its own height, so it scrolls away instead of sticking. Margins on the sticky element keep both the inset and the stickiness.
	 * The insets exist because this band has a higher z-index than the two asides and at full width covered the left rail's brand mark and the right bar's integrations mark.
	 */
</script>

<div
	class="bg-background/80 sticky top-0 z-30 flex h-10 shrink-0 items-center gap-1.25 overflow-x-auto border-b border-border/10 px-2 backdrop-blur-xl"
	style="margin-left: {insetLeft}px; margin-right: {insetRight}px;"
	data-testid="split-tab-bar"
>
	{#each tabs as tab (tab.id)}
		<div
			class="relative flex h-8 max-w-52 min-w-0 shrink-0 items-center gap-1 rounded-lg border pr-1 text-sm whitespace-nowrap backdrop-blur-xl {tab.id ===
			activeId
				? 'bg-muted/60 border-border/10 text-accent-foreground shadow-sm hover:bg-primary/15'
				: 'border-transparent hover:border-border/10 hover:bg-primary/10 hover:shadow-sm'}"
		>
			<button
				aria-label={tab.name}
				aria-current={tab.id === activeId ? 'page' : undefined}
				class="absolute inset-0 z-0 cursor-pointer rounded-lg"
				onclick={() => activate(tab.id)}
				title={tab.name}
				type="button"
			></button>

			{#if tab.isNewChat}
				<SquarePen class="pointer-events-none ml-3 size-4 shrink-0" strokeWidth={2} />
			{:else}
				<span class="ml-3"></span>
			{/if}

			<span class="pointer-events-none truncate">{tab.name}</span>

			<button
				aria-label="Close tab"
				class="text-muted-foreground relative z-10 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-sm transition-opacity hover:bg-foreground/10 hover:text-foreground"
				onclick={(event) => closeTab(tab.id, event)}
				title="Close tab"
				type="button"
			>
				<X class="size-4" strokeWidth={2} />
			</button>
		</div>
	{/each}

	<button
		aria-label="New chat"
		class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-foreground/5"
		onclick={newChat}
		title="New chat"
		type="button"
	>
		<Plus class="size-4 opacity-40 transition-opacity hover:opacity-100" strokeWidth={2} />
	</button>

	<!-- Which column the band acts on. Small and muted on purpose: it is a hint,
	     not a control, and the row has to keep reading as llama.cpp's own. -->
	<span
		class="text-muted-foreground/70 ml-auto shrink-0 px-2 text-[11px] tabular-nums"
		data-testid="split-tab-bar-target"
	>
		-> {target.label}
	</span>

	<!-- Close the column the band is aimed at - main included. Closing the main
	     one makes the last pane the main screen, so no column is special. -->
	<button
		aria-label="Close this column"
		class="text-muted-foreground ml-1 inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-destructive/10 hover:text-destructive"
		onclick={() => splitScreen.closeActiveColumn()}
		title="Close this column (the pane beside it becomes the main screen)"
		type="button"
	>
		<X class="size-4" strokeWidth={2} />
	</button>
</div>
