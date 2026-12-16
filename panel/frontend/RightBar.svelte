<script lang="ts">
	// Lives outside llama.cpp's source tree (see ../README.md). Reads from a small local backend (server.py) that does its own MCP handshake per server instead of trusting the bridge's static "configured" flag.
	// Styling and collapse follow SidebarNavigation.svelte (llama.cpp v1.1.1), mirrored to the right: the same glass surface (sidebar-surface), the brand mark in a round key at the outer edge as the toggle (PanelRightOpen/PanelRightClose on hover), and on desktop a collapsed state that shows only the mark, peeks the panel in on hover and pins it on click.
	// The two icons come in as props, not an `@lucide/svelte` import: this file is outside ui/apps/chat, so a bare specifier resolves node_modules from its own path. A path alias "fixes" that but is a global Vite alias and broke @lucide/svelte's subpath icon imports for the whole app. Importing in +layout.svelte (inside ui/apps/chat) and passing the icons down avoids that.
	import type { Component } from 'svelte';
	import { ActionIcon } from '#lib/components/app/index.ts';
	// Dedicated brand mark (llama.cpp integrations PNG), used wherever the left sidebar shows Logo. Not misc/Logo, which is the generic llama mark.
	import IntegrationsMark from './IntegrationsMark.svelte';
	import { page } from '$app/state';
	import { deviceStore, conversationsStore, uiStore } from '#lib/stores/index.ts';
	import { panelBars } from './bars.svelte';
	import { backgroundTasks } from './background-tasks.svelte';

	/** Same start-screen detection as DashboardOnNewChat: on phones there is no room below the composer for the overlay card, so the drawer shows the dashboard inline. */
	const onStartScreen = $derived(
		conversationsStore.activeConversation === null && !page.url.hash.includes('/chat/')
	);
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Button } from '@ggml-org/llama-ui/ui/button';
		import { ScrollArea } from '@ggml-org/llama-ui/ui/scroll-area';
	import * as Tooltip from '@ggml-org/llama-ui/ui/tooltip';
	import { glance } from './glance/store.svelte';
	// The left aside's own icon size, so the two bars cannot drift apart.
	import { ICON_CLASS_DEFAULT } from '#lib/constants/index.ts';
	import { TooltipSide } from '#lib/enums/index.ts';
	// Always-mounted side effects (per-chat permission modes) and the Projects
	// UI: panel-owned, see ./projects/ (group settings).
	// Shared-store engine: write-through, live feed, chat lock, device heartbeat.
	import StoreSync from './store/StoreSync.svelte';
	import AutoReload from './store/AutoReload.svelte';
	// The "Set the device" chip injected next to the app's cwd row.
	// Adds MCP servers the panel knows about but this browser's settings lack.
	import McpConfigMerge from './store/McpConfigMerge.svelte';
	import DashboardOnNewChat from './dashboard/DashboardOnNewChat.svelte';
	import IncognitoStatus from './IncognitoStatus.svelte';
	import { cancelIncognitoChat, leaveIncognitoChat, startIncognitoChat } from './incognito';
	import { startNotificationWatch } from './notifications/watch.svelte';
	import { startDownloadWatch } from './downloads/watch.svelte';
	import {
		Activity,
		Database,
		EyeOff,
		LoaderCircle,
		Plug,
		SlidersHorizontal,
		toast
	} from '#lib/utils/panel-command-runtime.ts';
	import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
	// The panel's section rows and the pages behind them draw the same row; see
	// SectionRow.svelte for why it is not copied per call site.
	import SectionRow from './SectionRow.svelte';
	import { onDestroy, onMount } from 'svelte';

	interface Props {
		iconOpen: Component;
		iconClose: Component;
	}

	let { iconOpen, iconClose }: Props = $props();

	// Bars interlock: when the llama.cpp sidebar's drawer is open on a phone, this panel (mark included) hides; expanding this drawer lets the sidebar hide its logo in turn.
	$effect(() => {
		panelBars.rightExpanded = isExpanded;
	});
	$effect(() => {
		panelBars.rightPeeking = isFloating && isPeeking;
	});
	// The sidebar's own state signals that its button was pressed. Only `panelBars.leftExpanded` was read and nothing wrote it, so on a phone the mark stayed over the open sidebar drawer.
	const hideWhenLeftOpen = $derived(
		deviceStore.isMobile && (uiStore.isSidebarExpanded || panelBars.leftExpanded)
	);

	/** Mirrors the left aside's logo-hover trick: the key shows the mark, and
	 *  hovering it reveals the open or close arrow. */
	let logoHovered = $state(false);
	/** Set while the collapsed panel is revealed by hovering its mark, until the
	 *  pointer leaves the panel (the left aside's peek). */
	let isPeeking = $state(false);
	/** Set after the toggle closes the panel under the pointer, until the pointer
	 *  leaves the mark: closing must not peek it straight back in. */
	let isPeekSuppressed = $state(false);

	// The background task list is one poll shared with the chat's side section (background-tasks.svelte.ts). A null list hides its section instead of marking the whole panel unreachable: it fails independently (journalctl absent, journald rotated).
	const tasks = $derived(backgroundTasks.tasks);

	// A key written here goes straight to disk from server.py; it never passes through the local model's context as asking it in chat would. Submit-once: cleared after a successful save and never re-fetched (the status endpoint returns only whether each key is set).
	// The panel no longer lists the four providers: their pages hang off the Providers row, which reports how many keys exist. Same for the RAG and model sections: a section is one row, its contents on its page.

	/** Same test the left aside's isItemActive makes, against the hash these
	 *  links use instead of route ids. */
	function isRailItemActive(href: string | undefined): boolean {
		return href ? (page.url?.hash ?? '').startsWith(href) : false;
	}

	const fetchFailed = $derived(backgroundTasks.failed);
	let isExpanded = $state(false);

	// Desktop only, as llama.cpp's left sidebar: collapsed, the panel is a rail of round keys
	// that stays on screen (it used to hide until peeked at, so it vanished over a chat).
	const isRail = $derived(!isExpanded && !deviceStore.isMobile);
	const isFloating = $derived(false);
	const isStripHidden = $derived(false);

	// the same keys and hover fill as the left rail (SidebarNavigationActions)
	const RAIL_KEY_CLASS = 'size-9 rounded-full backdrop-blur-none! hover:bg-card! dark:hover:bg-muted-foreground/15!';

	let asideEl: HTMLElement | undefined = $state(undefined);

	function toggleExpanded(): void {
		if (isExpanded) {
			isExpanded = false;
			isPeeking = false;
			isPeekSuppressed = true;

			return;
		}

		isExpanded = true;
	}

	function peek(): void {
		// the rail is always shown: nothing to peek at
	}

	function handleAsideFocusOut(event: FocusEvent): void {
		if (!asideEl?.contains(event.relatedTarget as Node | null)) isPeeking = false;
	}

	// On a phone this drawer is a full-screen sheet. Any destination picked in it (Providers, Data, a group's chat, the new-chat screen an incognito chat starts on) must be visible, so the drawer follows the route: each moves the hash, and closing here covers every row and navigation from elsewhere (back gesture, left drawer).
	let lastHash = page.url.hash;
	$effect(() => {
		const hash = page.url.hash;

		if (hash === lastHash) return;

		lastHash = hash;

		if (deviceStore.isMobile) isExpanded = false;
	});

	/** Whether the chat on screen is incognito, or the next one is about to be. */
	const incognitoState = $derived(
		incognitoChatStore.pending
			? 'pending'
			: incognitoChatStore.isActive(conversationsStore.activeConversation?.id)
				? 'active'
				: 'none'
	);

	async function beginIncognito(): Promise<void> {
		// openNewChat() moves the hash only when not already on the start screen; on a phone the drawer must close either way, as the click is meant to reach the composer.
		if (deviceStore.isMobile) isExpanded = false;

		await startIncognitoChat();
	}

	function cancelIncognito(): void {
		cancelIncognitoChat();
		toast.message('Incognito cancelled', { description: 'The next chat will be saved normally.' });
	}

	async function leaveIncognito(): Promise<void> {
		await leaveIncognitoChat();
		toast.message('Incognito chat ended', { description: 'It was never written to disk.' });
	}

	function shortModelName(id: string): string {
		return id.split('/').pop() ?? id;
	}


	let releaseTasks: (() => void) | undefined;

	onMount(() => {
		startNotificationWatch();
		startDownloadWatch();
		releaseTasks = backgroundTasks.acquire();
	});

	onDestroy(() => releaseTasks?.());
</script>

		<!-- Still a SvelteKit component rendered from +layout.svelte (see
	   the module docstring for the icon-as-prop workaround). -->
{#if !hideWhenLeftOpen}
<!-- Mounted regardless of the panel's expanded state: it drives per-chat
     permission modes, which must work while the panel is closed. -->

<!-- The shared store: every write mirrored out, every remote change applied. -->
<StoreSync />
		<AutoReload />

<McpConfigMerge />

<!-- The incognito state, outside the drawer: with the panel collapsed there is
     nowhere in it to show that the chat on screen is unsaved. Hidden while the
     phone's expanded drawer covers the screen - its own row carries the state
     there (see below). -->
<IncognitoStatus hidden={deviceStore.isMobile && isExpanded} />

<!-- Usage dashboard placement:
     - drawer/inline: removed entirely (2026-10-06) - the expanded right bar
       is navigation, not analytics; the dashboard belongs to the base page.
     - base page: the phone renders it in-flow inside ChatScreen (the
       overlay's fixed card needs ~140px free under a composer that never
       leaves that on a phone), so this instance skips phone+start-screen
       to avoid the duplicate pair. Desktop keeps the overlay. -->
{#if !(deviceStore.isMobile && onStartScreen)}
<DashboardOnNewChat />
{/if}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<aside
	bind:this={asideEl}
	class={[
		'fixed md:sticky top-2 right-2 md:right-0 md:mr-2 md:mt-2 pt-2 z-10 md:z-20 shrink-0',
		// No `md:w-auto` in this array: the generated stylesheet put it after `md:w-72`, so the expanded panel sized to its content (~620 px with a long model name) instead of the left sidebar's 288 px. On desktop the panel is always 288 px; collapsed it floats over the page (the negative margin leaves a 3rem slot) and shows only the mark until peeked. On a phone the collapsed strip is narrow and the expanded drawer full-width.
		isExpanded ? 'w-[calc(100dvw-1rem)]' : 'w-12',
		isExpanded ? 'md:w-(--sidebar-width)' : 'md:w-12',
		'md:h-[calc(100dvh-1.125rem)]',
		isExpanded && 'h-[calc(100dvh-1rem)]',
		'rounded-3xl md:rounded-(--surface-sidebar-radius)',
		'flex flex-col',
		'md:transition-[width,padding,margin,background-color,box-shadow,backdrop-filter] md:duration-200 md:ease-out',
		isExpanded && 'max-md:bg-background max-md:shadow-md',
		isExpanded && 'md:sidebar-surface',
		isStripHidden && 'md:pointer-events-none',
		isExpanded && 'is-expanded',
		// the search page puts its close button where the phone's mark floats
		!isExpanded && page.url.hash.startsWith('#/search') && 'max-md:hidden'
	]}
	onfocusin={peek}
	onfocusout={handleAsideFocusOut}
	onmouseleave={() => (isPeeking = false)}
>
	<!-- The header is the left aside's, mirrored: the mark sits at the outer edge
	     in the same round key as the left logo, 36px and inset 8px (px-2), so
	     the two share one y. It is the toggle in both states, showing the open
	     or close arrow on hover. Collapsed on a desktop the key has no fill and
	     hovering it peeks the panel in, exactly as the left logo does. -->
	<div class="flex items-center justify-end px-2">
		<div
			class="relative"
			onmouseenter={() => {
				logoHovered = true;
				peek();
			}}
			onmouseleave={() => {
				logoHovered = false;
				isPeekSuppressed = false;
			}}
			role="presentation"
		>
			<ActionIcon
				ariaLabel={isExpanded ? 'Collapse panel' : 'Expand panel'}
				class="pointer-events-auto size-10 rounded-full! md:size-9 {isStripHidden
					? 'bg-transparent! hover:bg-transparent!'
					: 'matte-key bg-card! hover:bg-card! dark:bg-muted-foreground/15! dark:hover:bg-muted-foreground/15!'}"
				icon={logoHovered ? (isExpanded ? iconClose : iconOpen) : IntegrationsMark}
				iconSize="size-4 md:size-3.5"
				onclick={toggleExpanded}
				size="lg"
				tooltip={isExpanded ? 'Close panel' : 'Open panel'}
				tooltipSide={TooltipSide.LEFT}
			/>
		</div>
	</div>

	<!-- On a desktop the content stays mounted while collapsed, faded out and
	     inert, so a peek only fades it in (the left aside's strip does the same);
	     a phone mounts it with its drawer. -->
	{#if isRail}
		<!-- collapsed on a desktop: the rail, one round key per destination, as on the left -->
		<div class="mt-2 flex flex-col items-center gap-1.5 pt-1" data-testid="right-rail">
			{#snippet railKey(label: string, Icon: Component, onclick: () => void, active = false)}
				<Tooltip.Root>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								aria-label={label}
								class="{RAIL_KEY_CLASS} {active ? 'selected-row-surface text-accent-foreground' : ''}"
								onclick={onclick}
								size="icon"
								variant="ghost"
							>
								<Icon class={ICON_CLASS_DEFAULT} />
							</Button>
						{/snippet}
					</Tooltip.Trigger>

					<Tooltip.Content side={TooltipSide.LEFT}>
						<p>{label}</p>
					</Tooltip.Content>
				</Tooltip.Root>
			{/snippet}

			{@render railKey(
				incognitoState === 'active'
					? 'End incognito chat'
					: incognitoState === 'pending'
						? 'Cancel incognito chat'
						: 'Start an incognito chat',
				EyeOff,
				incognitoState === 'active' ? leaveIncognito : incognitoState === 'pending' ? cancelIncognito : beginIncognito,
				incognitoState !== 'none'
			)}
			{@render railKey('Providers', Plug, () => glance.toggle('providers'), isRailItemActive('#/panel/providers'))}
			{@render railKey('Data', Database, () => glance.toggle('data'), isRailItemActive('#/panel/data'))}
			{@render railKey('Integrations', SlidersHorizontal, () => glance.toggle('integrations'), isRailItemActive('#/panel/integrations'))}
			{#if tasks && tasks.tasks.length > 0}
				{@render railKey(`${tasks.tasks.length} background task(s)`, LoaderCircle, () => (isExpanded = true))}
			{/if}
		</div>
	{:else if isExpanded || !deviceStore.isMobile}
		<ScrollArea
			class="mt-2 h-full md:transition-opacity md:duration-150 md:ease-out {isStripHidden
				? 'md:invisible md:opacity-0'
				: ''}"
			inert={isStripHidden}
		>
			<div class="flex flex-col gap-1 p-2 pt-3">
				<!-- p-2, not the old p-2 pt-1: the header now sits 8px higher (no
				     doubled top padding), so the extra 4px would put this panel's
				     first row 4px below the left aside's first action instead of
				     on its line. -->
				{#if fetchFailed}
					<Badge variant="destructive" class="mx-2 text-[10px]">panel backend unreachable</Badge>
				{/if}

				<!-- On phones the usage dashboard has no room below the composer,
				     so it leads the expanded drawer on the start screen - above
				     the Incognito row, which is otherwise this drawer's first. -->
				{#if deviceStore.isMobile && onStartScreen}
					<DashboardOnNewChat inline />
				{/if}

				<!-- Incognito leads the panel: it is a way to start a chat, and the
				     badge is the reminder that the open chat is unsaved. It is also
				     the one entry the collapsed rail can reach without expanding. -->
				<!-- One row, three states: start an incognito chat, drop an armed
				     request, or leave the incognito chat that is open. The row name
				     follows the state, so the panel always says which of those a
				     click will do - a permanent "Incognito chat" label while you
				     were inside one was the actual complaint. -->
				<div class="flex flex-row-reverse items-center gap-1">
					<Button
						variant="ghost"
						class="min-w-9 flex-1 justify-end rounded-(--surface-row-radius) px-2 backdrop-blur-none! {incognitoState !==
						'none'
							? 'selected-row-surface text-accent-foreground'
							: ''}"
						aria-label={incognitoState === 'active'
							? 'End incognito chat'
							: incognitoState === 'pending'
								? 'Cancel incognito chat'
								: 'Start an incognito chat'}
						title={incognitoState === 'active'
							? 'This chat is never saved - click to end it and start a normal one'
							: incognitoState === 'pending'
								? 'The next chat is not saved - click to cancel that'
								: 'Start a chat that leaves no trace on this device'}
						onclick={incognitoState === 'active'
							? leaveIncognito
							: incognitoState === 'pending'
								? cancelIncognito
								: beginIncognito}
					>
						<!-- The icon rides inside a span, not as the Button's direct
						     child: the base class sizes a direct-child svg with
						     has-[>svg]:px-3, which would put this row's icon 2px right
						     of every other row's. Row-reverse because the panel is the
						     left aside mirrored: its rows start at the right edge. -->
						<span class="flex min-w-0 flex-row-reverse items-center gap-2 px-0.5">
							<EyeOff class={ICON_CLASS_DEFAULT} />
							<span class="min-w-0 truncate">
								{incognitoState === 'active'
									? 'End incognito chat'
									: incognitoState === 'pending'
										? 'Cancel incognito chat'
										: 'Incognito chat'}
							</span>
						</span>
					</Button>

					{#if incognitoState !== 'none'}
						<Badge variant="secondary" class="shrink-0 text-[10px]">not saved</Badge>
					{:else if incognitoChatStore.activeCount > 0}
						<Badge variant="secondary" class="shrink-0 text-[10px]">
							{incognitoChatStore.activeCount} open
						</Badge>
					{/if}
				</div>

				<!-- Snippet over inline duplication: the background-task group's
				     rows repeat the same glyph-inside-a-row anatomy, and they would
				     drift apart the first time somebody adds a group and
				     copy-pastes only some of the classes. -->
				{#snippet sectionLabel(title: string)}
					<!-- the left aside's section heading ("Recent conversations"), mirrored -->
					<h3
						class="text-foreground mt-2 flex h-8 shrink-0 items-center justify-end px-2 text-body-sm font-semibold"
					>{title}</h3
					>
				{/snippet}

				<!-- The glyph inside one of this panel's readout rows: exactly the
				     left aside's icon size, so the two bars cannot drift apart. -->
				{#snippet rowIcon(IconComponent: Component)}
					<IconComponent class={ICON_CLASS_DEFAULT} />
				{/snippet}

				<!-- Background tasks: what is happening but has not finished - a
				     relay row is the reason a provider's counter is climbing, and
				     the looping flag is the reason it climbs without ever
				     answering. -->
				{#if tasks && tasks.tasks.length > 0}
					{@render sectionLabel('Background tasks')}

					{#each tasks.tasks as task (task.kind === 'relay'
						? `relay:${task.provider}:${task.model}`
						: `load:${task.model}`)}
						<div class="hover:bg-muted-foreground/10 flex min-h-9 items-center gap-2 rounded-(--surface-row-radius) px-2 py-1">
							{#if task.kind === 'relay'}
								{@render rowIcon(Activity)}
							{:else}
								{@render rowIcon(LoaderCircle)}
							{/if}
							<div class="flex min-w-0 flex-1 flex-col">
								{#if task.kind === 'relay'}
									<span class="truncate">{shortModelName(task.model)}</span>
									<span class="text-muted-foreground truncate text-[10px]">
										{task.provider} - {task.messages} messages
										{#if task.tools !== null}- {task.tools} tools{/if}
									</span>
								{:else}
									<span class="truncate">{task.model ?? 'model'}</span>
									<span class="text-muted-foreground truncate text-[10px]">{task.state}</span>
								{/if}
							</div>
							{#if task.kind === 'relay'}
								<!-- rejected: red only when repair is not converging - two or
								     more refusals on the same model. One rejection is routine
								     (the relay repairs and carries on) and gets a neutral
								     count. Deliberately NOT keyed off a growing message
								     count: a healthy multi-turn chat grows identically. -->
								{#if task.looping}
									<Badge
										variant="destructive"
										class="shrink-0 text-[10px]"
										title={task.last_rejection ??
											`${task.rejections} rejections across ${task.turns} requests`}
										>{task.rejections} rejected</Badge
									>
								{:else if task.rejections > 0}
									<Badge variant="secondary" class="shrink-0 text-[10px]"
										title={task.last_rejection ?? 'one rejection, recovered'}
										>{task.turns} - 1 fixed</Badge
									>
								{:else}
									<Badge variant="outline" class="shrink-0 text-[10px]">
										{task.turns > 1 ? `${task.turns} turns` : 'running'}
									</Badge>
								{/if}
							{:else}
								<Badge variant="secondary" class="shrink-0 text-[10px]"
									>{task.progress != null
										? `${Math.round(task.progress * 100)}%`
										: 'loading'}</Badge
								>
							{/if}
						</div>
					{/each}
				{/if}

				<!-- The three sections, one row each: a heading you cannot click was the
				     whole problem with this panel - it labelled groups and then listed
				     their contents as if those were the panel's own destinations. A
				     row is now just the destination and its glyph; the things inside a
				     section live on its page.

				     No label above them, deliberately: three rows do not need to be
				     announced as "Sections" when the left aside's rows are not. -->
				<SectionRow
					icon={Plug}
					label="Providers"
					mirror
					href="#/panel/providers"
					glanceKey="providers"
					tooltip="Every remote provider's models, key and usage"
					active={isRailItemActive('#/panel/providers')}
				/>
				<SectionRow
					icon={Database}
					label="Data"
					mirror
					href="#/panel/data"
					glanceKey="data"
					tooltip="The documents and collections the retrieval tools search"
					active={isRailItemActive('#/panel/data')}
				/>
				<SectionRow
					icon={SlidersHorizontal}
					label="Integrations"
					mirror
					href="#/panel/integrations"
					glanceKey="integrations"
					tooltip="Notifications, the side sections beside the chat, summaries of long chats"
					active={isRailItemActive('#/panel/integrations')}
				/>

			</div>
		</ScrollArea>
	{/if}
</aside>
{/if}

<style>
	/* Mirrors SidebarNavigation.svelte's mobile drawer treatment: collapsed
	   opts back in via pointer-events-auto), expanded shows a full-bleed
	   strip lets taps through to the chat behind it (only the toggle button
	   blurred backdrop so the drawer reads as a modal rather than a stray box. */
	@media (max-width: 768px) {
		aside:not(.is-expanded) {
			pointer-events: none;
		}

		aside.is-expanded::before {
			content: '';
			position: fixed;
			inset: -0.5rem;
			z-index: -1;
			background: var(--background);
			backdrop-filter: blur(1rem);
			pointer-events: none;
		}
	}

	/* Scraping request honored: the drawer keeps scrolling on wheel/swipe,
	   but its bar is never drawn or reserved - the panel looks borderless.

	   [data-scroll-area-viewport], not [data-radix-scroll-area-viewport]: this
	   tree's ScrollArea emits the former (data-slot/data-scroll-area-*), so the
	   radix attribute this rule originally named matched nothing and the bar
	   was drawn after all. */
	aside :global([data-scroll-area-viewport]) {
		scrollbar-width: none;
		-ms-overflow-style: none;
	}
	aside :global([data-scroll-area-viewport])::-webkit-scrollbar {
		display: none;
	}
</style>
