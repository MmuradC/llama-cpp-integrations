<script lang="ts">
	/**
	 * The chat's side sections, drawn in the empty space on either side of the content column: media on the left, reasoning and work on the right. Not part of the left or right bar.
	 * Room decides the form: a side with room gets a card; a narrower one (bars open on a laptop, a tablet) gets a chip that opens the card over the chat; a phone gets chips and a bottom sheet. A hidden card leaves its chip, so it can come back.
	 */
	import { Activity, Images, Lightbulb, LoaderCircle } from '@lucide/svelte';
	import { onMount } from 'svelte';
	import { DialogChatAttachmentsPreview, DialogConfirmation } from '#lib/components/app/index.ts';
	import { agenticStore, chatStore, conversationsStore } from '#lib/stores/index.ts';
	import type { AgenticPhase } from '#lib/types/agentic.js';
	import type { DeleteRequest } from '#lib/utils/chat-delete.ts';
	import { reasoningPanelStore } from '#lib/stores/reasoning-panel.svelte.ts';
	import { sideSectionsStore, type SideSectionId } from '#lib/stores/side-sections.svelte.ts';
	import { collectChatMedia, type ChatMediaItem } from '#lib/utils/chat-media.ts';
	import { workPanelStore } from '#lib/stores/work-panel.svelte.ts';
	import { deriveChatWork, findToolCallDetail, type ChatWorkRow } from '#lib/utils/chat-work.ts';
	import { describePhase } from '#lib/utils/loop-phase.ts';
	import { deriveReasoningTurns } from '#lib/utils/reasoning-turns.ts';
	import { computeGutters, scrollToMessage } from '#lib/utils/side-sections.ts';
	import { backgroundTasks } from '@mcp-panel/background-tasks.svelte';
	import { panelBars } from '@mcp-panel/bars.svelte';
	import { splitScreen } from '@mcp-panel/split-screen/store.svelte';
	import GutterMedia from './GutterMedia.svelte';
	import GutterReasoning from './GutterReasoning.svelte';
	import GutterWork from './GutterWork.svelte';
	import SideSectionCard from './SideSectionCard.svelte';

	// ---- where the room is -------------------------------------------------

	// the chat area is this component's parent: the chat layout's own wrapper
	let sentinel: HTMLElement | undefined = $state();
	let area = $state({ left: 0, width: 0 });
	let viewportWidth = $state(1280);
	let rootFontPx = $state(16);

	function measure() {
		const parent = sentinel?.parentElement;

		if (!parent) return;

		const rect = parent.getBoundingClientRect();

		area = { left: rect.left, width: rect.width };
		viewportWidth = window.innerWidth;
		rootFontPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
	}

	onMount(() => {
		measure();

		const parent = sentinel?.parentElement;
		const observer = new ResizeObserver(measure);

		if (parent) observer.observe(parent);

		window.addEventListener('resize', measure);

		// the system task list is shared with the right bar: one poll for both
		const releaseTasks = backgroundTasks.acquire();

		return () => {
			observer.disconnect();
			window.removeEventListener('resize', measure);
			releaseTasks();
			sideSectionsStore.available = false;
		};
	});

	const geometry = $derived(
		computeGutters({ left: area.left, rootFontPx, viewportWidth, width: area.width })
	);
	// the bars (z-20) cover the cards; on a narrow screen an open drawer slides the page aside instead, so the cards hide
	const behindBars = $derived(viewportWidth < 768 && (panelBars.leftExpanded || panelBars.rightExpanded));
	const active = $derived(!splitScreen.visible && !splitScreen.childPane && area.width > 0);

	// the chat's reasoning rows read these to know whether the text lives here
	$effect(() => {
		sideSectionsStore.available = active;
		sideSectionsStore.mode = geometry.mode;
	});

	// ---- what there is to show ---------------------------------------------

	const convId = $derived(conversationsStore.activeConversation?.id ?? '');
	const messages = $derived(conversationsStore.activeMessages);

	const media = $derived(collectChatMedia(messages));

	const lastAssistantId = $derived(
		[...messages].reverse().find((message) => message.role === 'assistant')?.id ?? null
	);
	const turns = $derived(
		deriveReasoningTurns(
			messages,
			chatStore.isLoading || chatStore.isStreaming() ? lastAssistantId : null
		)
	);
	const shownTurn = $derived(reasoningPanelStore.pick(turns));
	const previousTurn = $derived(reasoningPanelStore.neighbour(turns, -1));
	const nextTurn = $derived(reasoningPanelStore.neighbour(turns, 1));

	const rows = $derived(
		deriveChatWork(messages, {
			executingToolCallId: agenticStore.getExecutingToolCallId(convId),
			limit: 40,
			running: agenticStore.isRunning(convId)
		})
	);

	// the open row's full command and output, looked up for that one call only
	const openDetail = $derived(
		workPanelStore.selectedId ? findToolCallDetail(messages, workPanelStore.selectedId) : null
	);

	const running = $derived(agenticStore.isRunning(convId));
	// what the loop is doing now, read from the loop's own state
	const phase = $derived.by((): { phase: AgenticPhase; since: number } | null => {
		if (!running) return null;

		const executing = agenticStore.getExecutingToolCallId(convId);

		if (executing) {
			return { phase: 'tool', since: agenticStore.getToolCallStartedAt(convId, executing) ?? Date.now() };
		}

		return { phase: 'model', since: agenticStore.getStartedAt(convId) ?? Date.now() };
	});

	// the elapsed time in the phase line moves once a second while something runs
	let now = $state(Date.now());

	$effect(() => {
		if (!running) return;

		const timer = setInterval(() => (now = Date.now()), 1000);

		return () => clearInterval(timer);
	});

	const phaseLine = $derived(
		describePhase(phase?.phase ?? null, {
			elapsedSec: phase ? (now - phase.since) / 1000 : 0,
			executingToolName: rows.find((row) => row.status === 'running')?.name,
			pendingContinue: agenticStore.getPendingContinueRequest(convId),
			pendingPermissionTool: agenticStore.getPendingPermissionRequest(convId)?.toolName,
			pendingQuestion: Boolean(agenticStore.getPendingQuestion(convId))
		})
	);

	// the right bar lists system tasks itself; list them here only while it is closed
	const system = $derived(panelBars.rightExpanded ? null : (backgroundTasks.tasks?.tasks ?? null));

	const runningCount = $derived(rows.filter((row) => row.status === 'running').length);

	// ---- deleting ----------------------------------------------------------

	// deleting changes the chat itself, so nothing is deleted while it is being written
	const busy = $derived(running || chatStore.isLoading || chatStore.isStreaming());

	const finishedRows = () =>
		deriveChatWork(messages, { executingToolCallId: null, limit: Infinity, running }).filter(
			(row) => row.status !== 'running' && row.status !== 'waiting'
		);

	let pendingDelete = $state<{ description: string; run: () => void } | null>(null);

	const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

	function askDelete(what: string, request: DeleteRequest) {
		const chatId = convId;

		pendingDelete = {
			description: `${what} will be permanently deleted from this chat${
				request.calls?.length ? ', together with the results; the model will no longer see them' : ''
			}. This cannot be undone.`,
			run: () => {
				if (request.media?.length || request.reasoning?.length || request.calls?.length) {
					void conversationsStore
						.deleteFromChat(chatId, request)
						.catch((error) => console.warn('[side-sections] delete failed:', error));
				}
			}
		};
	}

	function clearAll(id: SideSectionId) {
		if (id === 'media') {
			askDelete(plural(media.length, 'file'), { media: media.map((item) => item.id) });
		} else if (id === 'reasoning') {
			const ids = turns.filter((turn) => !turn.pending).map((turn) => turn.id);

			askDelete(plural(ids.length, 'reasoning text'), { reasoning: ids });
		} else {
			const calls = finishedRows().map((row) => row.id);

			askDelete(plural(calls.length, 'tool call'), { calls });
		}
	}

	const canClear = (id: SideSectionId) =>
		!busy &&
		(id === 'media'
			? media.length > 0
			: id === 'reasoning'
				? turns.some((turn) => !turn.pending)
				: rows.some((row) => row.status !== 'running' && row.status !== 'waiting'));

	const present = $derived<Record<SideSectionId, boolean>>({
		media: media.length > 0,
		reasoning: turns.length > 0,
		work: rows.length > 0 || phaseLine !== null || (system?.length ?? 0) > 0
	});

	const SIDE: Record<SideSectionId, 'left' | 'right'> = { media: 'left', reasoning: 'right', work: 'right' };
	const ORDER: SideSectionId[] = ['media', 'reasoning', 'work'];
	const TITLE: Record<SideSectionId, string> = { media: 'Media', reasoning: 'Reasoning', work: 'Background tasks' };
	const CHIP: Record<SideSectionId, string> = { media: 'Media', reasoning: 'Reasoning', work: 'Tasks' };

	/** The sections to draw on one side, in order. */
	const onSide = (side: 'left' | 'right') =>
		ORDER.filter((id) => SIDE[id] === side && present[id]);

	/** Reasoning is drawn in the chat when the user switched it back: it is then only a way back. */
	const inlineReasoning = (id: SideSectionId) => id === 'reasoning' && sideSectionsStore.reasoningInline;

	function countOf(id: SideSectionId): number | string | undefined {
		if (id === 'media') return media.length;
		if (id === 'reasoning') return shownTurn ? `${shownTurn.index}/${turns.length}` : undefined;
		if (id === 'work') return runningCount > 0 ? `${runningCount} running` : rows.length || undefined;

		return undefined;
	}

	// ---- actions -----------------------------------------------------------

	let previewOpen = $state(false);
	let previewIndex = $state(0);

	function openPreview(index: number) {
		previewIndex = index;
		previewOpen = true;
	}

	function showMessage(messageId: string) {
		sideSectionsStore.closeCard();

		scrollToMessage(
			messages.map((message) => message.id),
			messageId,
			(id) => document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)
		);
	}

	const showMedia = (item: ChatMediaItem) => showMessage(item.messageId);
	const showRow = (row: ChatWorkRow) => showMessage(row.messageId);

	function chipClicked(id: SideSectionId) {
		if (inlineReasoning(id)) {
			sideSectionsStore.setReasoningInline(false);
		} else if (geometry.mode === 'wide') {
			sideSectionsStore.setHidden(id, false);
		} else {
			sideSectionsStore.toggleCard(id);
		}
	}

	function outsidePress(event: PointerEvent) {
		if (!sideSectionsStore.openCard) return;

		if (!(event.target as HTMLElement | null)?.closest('[data-gutter-root], [role="alertdialog"]')) {
			sideSectionsStore.closeCard();
		}
	}

	const chipClass =
		'border-border/60 bg-background/95 hover:bg-muted pointer-events-auto flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-caption shadow-(--elevation-control) backdrop-blur';
	const TOP = '4.25rem';

	/** Right edge of the chat area as a distance from the window's right edge. */
	const PEEK_WIDTH = 296;
	/** The collapsed right panel slides in over the page while its mark is hovered, so the chat area does not shrink and a card at the chat's edge would sit under it. Keep right-hand cards clear of the peeking panel. */
	const rightInset = $derived(
		Math.max(
			8,
			viewportWidth - (area.left + area.width) + 12,
			panelBars.rightPeeking ? PEEK_WIDTH + 20 : 0
		)
	);
</script>

<svelte:window
	onkeydown={(event) => event.key === 'Escape' && sideSectionsStore.closeCard()}
	onpointerdown={outsidePress}
/>

<div bind:this={sentinel} class="hidden"></div>

{#snippet body(id: SideSectionId)}
	{#if id === 'media'}
		<GutterMedia
			items={media}
			onOpen={openPreview}
			onRemove={(item) => !busy && askDelete(`"${item.name}"`, { media: [item.id] })}
			onShow={showMedia}
		/>
	{:else if id === 'reasoning' && shownTurn}
		<GutterReasoning
			next={nextTurn ? () => reasoningPanelStore.select(nextTurn.id) : null}
			previous={previousTurn ? () => reasoningPanelStore.select(previousTurn.id) : null}
			remove={shownTurn.pending || busy
				? null
				: () => askDelete('This reasoning text', { reasoning: [shownTurn.id] })}
			turn={shownTurn}
		/>
	{:else if id === 'work'}
		<GutterWork
			detail={openDetail}
			onRemove={(call) => !busy && askDelete('This tool call', { calls: [call] })}
			onShow={showRow}
			onToggle={(id) => workPanelStore.toggle(id)}
			{phaseLine}
			{rows}
			selectedId={workPanelStore.selectedId}
			{system}
		/>
	{/if}
{/snippet}

{#snippet card(id: SideSectionId, floating: boolean)}
	<!-- an open card gives way when the column is full, and its body scrolls; reasoning
	     keeps up to half the window, so a long task list cannot squeeze it to a line -->
	<SideSectionCard
		class={!floating && sideSectionsStore.isCollapsed(id)
			? 'shrink-0'
			: !floating && id === 'reasoning'
				? 'max-h-[50vh] shrink-0'
				: 'min-h-0 shrink'}
		collapsed={floating ? false : sideSectionsStore.isCollapsed(id)}
		count={countOf(id)}
		onClear={canClear(id) ? () => clearAll(id) : undefined}
		onHide={() => (floating ? sideSectionsStore.closeCard() : sideSectionsStore.setHidden(id, true))}
		onToggle={() => (floating ? sideSectionsStore.closeCard() : sideSectionsStore.toggleCollapsed(id))}
		testid={`gutter-${id}-card`}
		title={TITLE[id]}
	>
		{@render body(id)}
	</SideSectionCard>
{/snippet}

{#snippet chip(id: SideSectionId)}
	<div data-gutter-root>
		<button
			class={chipClass}
			data-testid={`gutter-${id}-chip`}
			onclick={() => chipClicked(id)}
			type="button"
		>
			{#if id === 'media'}
				<Images class="h-3.5 w-3.5" />
			{:else if id === 'reasoning'}
				<Lightbulb class="h-3.5 w-3.5" />
			{:else if runningCount > 0 || phaseLine}
				<LoaderCircle class="h-3.5 w-3.5 animate-spin" />
			{:else}
				<Activity class="h-3.5 w-3.5" />
			{/if}

			{CHIP[id]}

			{#if countOf(id) !== undefined}
				<span class="text-muted-foreground">{countOf(id)}</span>
			{/if}
		</button>
	</div>
{/snippet}

{#snippet slot(id: SideSectionId)}
	{#if geometry.mode === 'wide' && !sideSectionsStore.isHidden(id) && !inlineReasoning(id)}
		{@render card(id, false)}
	{:else}
		{@render chip(id)}
	{/if}
{/snippet}

{#if active && (present.media || present.reasoning || present.work)}
	{@const left = onSide('left')}
	{@const right = onSide('right')}
	<div
		class="pointer-events-none fixed inset-0 z-10 {behindBars ? 'invisible' : ''}"
		data-mode={geometry.mode}
		data-testid="chat-gutters"
	>
		{#if geometry.mode === 'wide'}
			{#if left.length > 0}
				<div
					class="pointer-events-none fixed flex flex-col gap-2"
					style="left:{geometry.leftX}px; top:{TOP}; width:{geometry.cardWidth}px; max-height:calc(100vh - {TOP} - 1.5rem)"
				>
					{#each left as id (id)}
						{@render slot(id)}
					{/each}
				</div>
			{/if}

			{#if right.length > 0}
				<div
					class="pointer-events-none fixed flex flex-col gap-2"
					style="left:{geometry.rightX}px; top:{TOP}; width:{geometry.cardWidth}px; max-height:calc(100vh - {TOP} - 1.5rem)"
				>
					{#each right as id (id)}
						{@render slot(id)}
					{/each}
				</div>
			{/if}
		{:else}
			{#if left.length > 0}
				<div
					class="pointer-events-none fixed flex flex-col items-start gap-2"
					style="left:{geometry.leftX}px; top:{TOP}"
				>
					{#each left as id (id)}
						{@render chip(id)}
					{/each}
				</div>
			{/if}

			{#if right.length > 0}
				<div
					class="pointer-events-none fixed flex flex-col items-end gap-2"
					style="right:{rightInset}px; top:{TOP}"
				>
					{#each right as id (id)}
						{@render chip(id)}
					{/each}
				</div>
			{/if}

			{#if sideSectionsStore.openCard && present[sideSectionsStore.openCard]}
				{@const id = sideSectionsStore.openCard}
				{@const siblings = onSide(SIDE[id]).length}
				<div
					class="pointer-events-none fixed flex flex-col"
					style={geometry.mode === 'sheet'
						? 'left:0.5rem; right:0.5rem; bottom:0.5rem; max-height:60vh'
						: SIDE[id] === 'left'
							? `left:${geometry.leftX}px; top:calc(${TOP} + ${siblings * 2.75}rem); width:min(340px, calc(100vw - ${geometry.leftX}px - 12px)); max-height:70vh`
							: `right:${rightInset}px; top:calc(${TOP} + ${siblings * 2.75}rem); width:min(340px, calc(100vw - 24px)); max-height:70vh`}
				>
					{@render card(id, true)}
				</div>
			{/if}
		{/if}
	</div>
{/if}

<DialogChatAttachmentsPreview
	attachments={media.map((item) => item.extra)}
	bind:open={previewOpen}
	previewFocusIndex={previewIndex}
/>

<DialogConfirmation
	confirmText="Delete"
	description={pendingDelete?.description ?? ''}
	onCancel={() => (pendingDelete = null)}
	onConfirm={() => {
		pendingDelete?.run();
		pendingDelete = null;
		workPanelStore.selectedId = null;
		reasoningPanelStore.followLatest();
	}}
	open={pendingDelete !== null}
	title="Delete permanently?"
	variant="destructive"
/>
