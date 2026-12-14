<script lang="ts">
	/** The chat's work: what the running loop waits for (first line), then one row per tool call, newest first. A row opens to the whole command and its output, which the chat no longer draws. System tasks (relay requests, model loads) follow when the right bar, which also lists them, is closed. */
	import {
		Ban,
		Check,
		CircleSlash,
		Clock,
		LoaderCircle,
		TriangleAlert,
		X
	} from '@lucide/svelte';
	import { tick } from 'svelte';
	import type { BackgroundTasks } from '@mcp-panel/background-tasks.svelte';
	import { sideSectionsStore } from '#lib/stores/side-sections.svelte.ts';
	import type { ChatWorkDetail, ChatWorkRow, ChatWorkStatus } from '#lib/utils/chat-work.ts';

	interface Props {
		/** The open row's command and output; null when none is open or it is gone. */
		detail: ChatWorkDetail | null;
		/** Delete a finished call. */
		onRemove: (id: string) => void;
		onShow: (row: ChatWorkRow) => void;
		onToggle: (id: string) => void;
		/** The line from `describePhase`, or null when nothing is running. */
		phaseLine: string | null;
		rows: ChatWorkRow[];
		/** The tool call whose row is open. */
		selectedId: string | null;
		/** System tasks to list, or null to leave them out. */
		system: BackgroundTasks['tasks'] | null;
	}

	let { detail, onRemove, onShow, onToggle, phaseLine, rows, selectedId, system }: Props = $props();

	let listEl: HTMLUListElement | undefined = $state();

	// a line in the chat opens its row: bring that row into view
	$effect(() => {
		const id = selectedId;

		if (!id) return;

		void tick().then(() =>
			listEl?.querySelector(`[data-row-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' })
		);
	});

	const LABEL: Record<ChatWorkStatus, string> = {
		denied: 'denied',
		done: 'done',
		error: 'failed',
		interrupted: 'cut short',
		running: 'running',
		unknown: 'no result saved',
		waiting: 'waiting'
	};

	const removeButton =
		'text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground shrink-0 rounded p-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100';

	const short = (id: string) => id.split('/').pop() ?? id;
</script>

<div class="flex flex-col gap-2" data-testid="gutter-work">
	{#if phaseLine}
		<p
			class="bg-muted-foreground/10 flex items-center gap-2 rounded-md px-2 py-1.5 text-caption"
			data-testid="gutter-phase"
		>
			<LoaderCircle class="h-3.5 w-3.5 shrink-0 animate-spin" />
			<span class="min-w-0 break-words">{phaseLine}</span>
		</p>
	{/if}

	{#if rows.length === 0 && !phaseLine}
		<p class="text-muted-foreground text-caption">Nothing has run in this chat yet.</p>
	{/if}

	<ul bind:this={listEl} class="flex flex-col gap-0.5">
		{#each rows as row (row.id)}
			<li class="group relative" data-row-id={row.id}>
				{#if row.status !== 'running' && row.status !== 'waiting'}
					<button
						aria-label="Delete"
						class="bg-background absolute top-1 right-1 {removeButton}"
						data-testid="gutter-work-remove"
						onclick={() => onRemove(row.id)}
						title="Delete"
						type="button"
					>
						<X class="h-3 w-3" />
					</button>
				{/if}

				<button
					aria-expanded={selectedId === row.id}
					class="hover:bg-muted-foreground/10 flex w-full items-start gap-2 rounded-md py-1 pr-6 pl-1.5 text-left {selectedId ===
					row.id
						? 'bg-muted-foreground/10'
						: ''}"
					data-status={row.status}
					data-testid="gutter-work-row"
					onclick={() => onToggle(row.id)}
					title={`${row.name}: ${LABEL[row.status]}`}
					type="button"
				>
					<span class="mt-0.5 shrink-0">
						{#if row.status === 'running'}
							<LoaderCircle class="h-3.5 w-3.5 animate-spin" />
						{:else if row.status === 'done'}
							<Check class="h-3.5 w-3.5 text-green-600" />
						{:else if row.status === 'error'}
							<TriangleAlert class="text-destructive h-3.5 w-3.5" />
						{:else if row.status === 'denied'}
							<Ban class="text-muted-foreground h-3.5 w-3.5" />
						{:else if row.status === 'interrupted' || row.status === 'unknown'}
							<CircleSlash class="text-muted-foreground h-3.5 w-3.5" />
						{:else}
							<Clock class="text-muted-foreground h-3.5 w-3.5" />
						{/if}
					</span>

					<span class="flex min-w-0 flex-1 flex-col">
						<span class="flex items-baseline gap-1.5">
							<span class="truncate font-mono text-caption">{row.name}</span>
							<span class="text-muted-foreground shrink-0 text-caption-sm">{LABEL[row.status]}</span>
						</span>

						{#if row.summary}
							<span class="text-muted-foreground truncate text-caption-sm">{row.summary}</span>
						{/if}

						{#if row.tail && selectedId !== row.id}
							<span
								class="text-muted-foreground mt-0.5 line-clamp-2 font-mono text-caption-sm break-all whitespace-pre-wrap"
								>{row.tail}</span
							>
						{/if}
					</span>
				</button>

				{#if selectedId === row.id && detail}
					<div class="mt-1 mb-1.5 ml-6 flex flex-col gap-1.5" data-testid="gutter-work-detail">
						<p class="text-muted-foreground text-caption-sm tracking-wide uppercase">{detail.inputLabel}</p>
						<pre
							class="bg-muted/50 max-h-48 overflow-auto rounded-md p-2 font-mono text-caption-sm break-words whitespace-pre-wrap"
							data-testid="gutter-work-input">{detail.input}</pre>

						{#if detail.output}
							<p class="text-muted-foreground text-caption-sm tracking-wide uppercase">Output</p>
							<pre
								class="bg-muted/50 max-h-56 overflow-auto rounded-md p-2 font-mono text-caption-sm break-words whitespace-pre-wrap"
								data-testid="gutter-work-output">{detail.output}</pre>
						{/if}

						{#if detail.truncated}
							<p class="text-muted-foreground text-caption-sm">Long text: only part of it is shown here.</p>
						{/if}

						<button
							class="text-muted-foreground hover:text-foreground self-start text-caption underline-offset-2 hover:underline"
							onclick={() => onShow(row)}
							type="button"
						>
							Show in chat
						</button>
					</div>
				{/if}
			</li>
		{/each}
	</ul>

	<button
		class="text-muted-foreground hover:text-foreground self-start text-caption underline-offset-2 hover:underline"
		data-testid="gutter-tools-inline"
		onclick={() => sideSectionsStore.setToolsInline(!sideSectionsStore.toolsInline)}
		type="button"
	>
		{sideSectionsStore.toolsInline ? 'Keep tool calls out of the chat' : 'Show tool calls in the chat instead'}
	</button>

	{#if system && system.length > 0}
		<div class="border-border/60 border-t pt-2">
			<p class="text-muted-foreground mb-1 text-caption-sm tracking-wide uppercase">System</p>

			<ul class="flex flex-col gap-1" data-testid="gutter-system">
				{#each system as task (task.kind === 'relay' ? `relay:${task.provider}:${task.model}` : `load:${task.model}`)}
					<li class="flex items-center gap-2 text-caption">
						<LoaderCircle class="h-3.5 w-3.5 shrink-0 animate-spin" />

						<span class="min-w-0 flex-1 truncate">
							{#if task.kind === 'relay'}
								{short(task.model)}
								<span class="text-muted-foreground">
									- {task.provider} - {task.turns > 1 ? `${task.turns} turns` : 'running'}</span
								>
							{:else}
								{task.model ?? 'model'}
								<span class="text-muted-foreground">
									- {task.progress != null ? `${Math.round(task.progress * 100)}%` : task.state}</span
								>
							{/if}
						</span>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</div>
