<script lang="ts">
	/** A tool call as one line in the chat, with the side section on screen: the command and output live in the work section, so the chat keeps only what is still happening or went wrong. A call that finished well leaves no line. The line says what the call is for, typed out while it runs; the tool name shows only when there is nothing else. */
	import { Ban, CircleSlash, Clock, LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import TypedText from '#lib/components/app/chat/TypedText.svelte';
	import { AgenticSectionType } from '#lib/enums/index.ts';
	import { sideSectionsStore } from '#lib/stores/side-sections.svelte.ts';
	import { workPanelStore } from '#lib/stores/work-panel.svelte.ts';
	import type { AgenticSection } from '#lib/types/index.ts';
	import { type ChatWorkStatus, summarizeToolCall, toolResultStatus } from '#lib/utils/chat-work.ts';

	interface Props {
		isExecuting?: boolean;
		isStreaming: boolean;
		section: AgenticSection;
	}

	let { isExecuting = false, isStreaming, section }: Props = $props();

	const name = $derived(section.toolName ?? 'tool');

	const summary = $derived.by(() => {
		try {
			const args = JSON.parse(section.toolArgs || '{}');

			return args && typeof args === 'object' && !Array.isArray(args)
				? summarizeToolCall(name, args)
				: '';
		} catch {
			// arguments still being written: the line just has no summary yet
			return '';
		}
	});

	const result = $derived(section.toolResult ?? '');

	const status = $derived.by((): ChatWorkStatus => {
		if (
			isExecuting ||
			section.type === AgenticSectionType.TOOL_CALL_STREAMING ||
			(section.type === AgenticSectionType.TOOL_CALL_PENDING && isStreaming)
		) {
			return 'running';
		}

		// no result and nothing running: the flow was cut off before the call ran
		if (section.toolResult === undefined) return 'waiting';

		return toolResultStatus(result);
	});

	// a non-zero exit code is often just "grep found nothing"; only a tool that
	// itself reports an error is worth a line once it is over
	const visible = $derived(
		status === 'running' ||
			status === 'waiting' ||
			status === 'interrupted' ||
			status === 'denied' ||
			(status === 'error' && /^Error\b/.test(result))
	);

	// arguments still being written: wait for the description instead of typing
	// the tool's name first and then starting over
	const label = $derived(
		summary || (section.type === AgenticSectionType.TOOL_CALL_STREAMING ? '' : name)
	);

	function open() {
		if (section.toolCallId) workPanelStore.select(section.toolCallId);

		sideSectionsStore.reveal('work');
	}
</script>

{#if visible}
	<button
		aria-label={summary ? `${name}: ${summary}` : name}
		class="text-muted-foreground hover:bg-muted-foreground/10 -mx-1 my-0.5 flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-body"
		data-status={status}
		data-testid="tool-line"
		onclick={open}
		title={name}
		type="button"
	>
		<span class="shrink-0">
			{#if status === 'running'}
				<LoaderCircle class="h-4 w-4 animate-spin" />
			{:else if status === 'error'}
				<TriangleAlert class="text-destructive h-4 w-4" />
			{:else if status === 'denied'}
				<Ban class="h-4 w-4" />
			{:else if status === 'interrupted'}
				<CircleSlash class="h-4 w-4" />
			{:else}
				<Clock class="h-4 w-4" />
			{/if}
		</span>

		<span class="min-w-0 flex-1 truncate">
			{#if status === 'running'}<TypedText text={label} />{:else}{label}{/if}
		</span>
	</button>
{/if}
