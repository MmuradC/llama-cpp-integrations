<script lang="ts">
	/** The model's task checklist, above the chat form while it works. Drawn from the newest `update_plan` call in the open branch (utils/plan.ts), so nothing is synced or stored. Also shows what the model is doing now and for how long, like the step list in the Claude apps. While a connection to a remote model is retried, that shows at the bottom of the card, or alone when there is no plan. */
	import TypedText from '#lib/components/app/chat/TypedText.svelte';
	import { agenticStore, chatStore, conversationsStore } from '#lib/stores/index.ts';
	import { relayRetryStore } from '#lib/stores/relay-retry.svelte.ts';
	import { deriveChatWork, summarizeToolCall } from '#lib/utils/chat-work.ts';
	import {
		formatElapsed,
		PLAN_TOOL_NAME,
		planFromMessages,
		shouldShowPlan,
		summarizePlan
	} from '#lib/utils/plan.ts';
	import { onDestroy } from 'svelte';

	let collapsed = $state(false);
	let cardHeight = $state(0);
	let now = $state(Date.now());
	let runStart = $state<number | null>(null);
	let timer: ReturnType<typeof setInterval> | null = null;

	const convId = $derived(conversationsStore.activeConversation?.id ?? '');
	const running = $derived(
		Boolean(convId) && (agenticStore.isRunning(convId) || chatStore.isChatLoading(convId))
	);
	const plan = $derived(planFromMessages(conversationsStore.activeMessages));
	const visible = $derived(shouldShowPlan(plan, running));
	const summary = $derived(plan ? summarizePlan(plan.items) : null);
	const retry = $derived(convId ? relayRetryStore.get(convId) : null);
	/** One to three dots, cycling while the card is live. A 1 s tick reads as a frozen label, so the dots get a faster interval. */
	let dots = $state(1);
	const DOT_INTERVAL_MS = 350;

	/** What the call being made right now is for, in the model's words; '' if unknown. */
	const task = $derived.by(() => {
		if (!running || !convId) return '';

		const call = deriveChatWork(conversationsStore.activeMessages, {
			executingToolCallId: agenticStore.getExecutingToolCallId(convId)
		}).find((row) => row.status === 'running');

		if (call) return call.name === PLAN_TOOL_NAME ? '' : call.summary;

		const streaming = agenticStore.getSession(convId).streamingToolCall;

		if (!streaming || streaming.name === PLAN_TOOL_NAME) return '';

		try {
			return summarizeToolCall(streaming.name, JSON.parse(streaming.arguments || '{}'));
		} catch {
			// arguments still being written
			return '';
		}
	});

	const activity = $derived.by(() => {
		if (!running || !convId) return '';

		const tool = agenticStore.getSession(convId).streamingToolCall?.name;

		if (tool) return `Running ${tool}`;

		// A visible checklist means the model is working through tasks, and
		// "Tasking" says that more precisely than "Working" (asked 2026-12-06).
		return (plan ? 'Tasking' : 'Working') + '.'.repeat(dots);
	});

	$effect(() => {
		if (!running) {
			dots = 1;

			return;
		}

		const ticker = setInterval(() => (dots = (dots % 3) + 1), DOT_INTERVAL_MS);

		return () => clearInterval(ticker);
	});

	$effect(() => {
		if (running && runStart === null) {
			runStart = Date.now();
			now = runStart;
			timer = setInterval(() => (now = Date.now()), 1000);
		} else if (!running && runStart !== null) {
			runStart = null;

			if (timer) clearInterval(timer);

			timer = null;
		}
	});

	// the chat leaves this much room under the last message, so the card never covers its actions
	$effect(() => {
		const px = visible && plan ? cardHeight + 8 : 0;

		document.documentElement.style.setProperty('--chat-plan-height', `${px}px`);
	});

	onDestroy(() => {
		if (timer) clearInterval(timer);

		document.documentElement.style.removeProperty('--chat-plan-height');
	});
</script>

{#snippet retryNotice()}
	{#if retry}
		<div
			class="flex items-center gap-2 text-caption text-amber-500"
			data-testid="relay-retry"
			role="status"
		>
			<span class="size-2 shrink-0 animate-pulse rounded-full bg-amber-500"></span>

			<span>
				Connection to {retry.provider}
				{retry.reason.includes('Timeout') ? 'timed out' : 'failed'}, retrying {retry.attempt}/{retry.max}
			</span>
		</div>
	{/if}
{/snippet}

{#if visible && plan && summary}
	<div
		class="pointer-events-auto mx-auto mb-2 w-full max-w-[48rem] rounded-xl border border-border/60 bg-background/80 px-3 py-2 text-body-sm shadow-(--elevation-control) backdrop-blur"
		bind:clientHeight={cardHeight}
		data-testid="plan-card"
	>
		<button
			aria-expanded={!collapsed}
			class="flex w-full items-center gap-2 text-left text-muted-foreground"
			onclick={() => (collapsed = !collapsed)}
			type="button"
		>
			<span class="font-medium text-foreground">Plan</span>

			<span>{summary.done}/{summary.total}</span>

			{#if collapsed && summary.current}
				<span class="truncate text-foreground/80">- {summary.current.content}</span>
			{/if}

			<span class="ml-auto text-caption">{collapsed ? 'Show' : 'Hide'}</span>
		</button>

		{#if !collapsed}
			<ul class="mt-2 flex flex-col gap-1.5 max-md:max-h-[22dvh] max-md:overflow-y-auto">
				{#each plan.items as item, index (index)}
					<li class="flex items-start gap-2.5" data-status={item.status}>
						<span class="mt-0.5 flex size-4 shrink-0 items-center justify-center">
							{#if item.status === 'completed'}
								<svg
									aria-label="done"
									class="size-4 text-emerald-500"
									fill="none"
									viewBox="0 0 16 16"
								>
									<circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5" />

									<path
										d="M4.8 8.2l2.2 2.2 4.2-4.6"
										stroke="currentColor"
										stroke-linecap="round"
										stroke-linejoin="round"
										stroke-width="1.6"
									/>
								</svg>
							{:else if item.status === 'in_progress'}
								<span
									aria-label="in progress"
									class="block size-3.5 animate-spin rounded-full border-2 border-muted-foreground/40 border-t-foreground"
								></span>
							{:else}
								<span
									aria-label="pending"
									class="block size-3.5 rounded-full border-[1.5px] border-dashed border-muted-foreground/60"
								></span>
							{/if}
						</span>

						<span
							class={item.status === 'completed'
								? 'text-muted-foreground'
								: item.status === 'in_progress'
									? 'text-foreground'
									: 'text-muted-foreground'}
						>
							{item.content}
						</span>
					</li>
				{/each}
			</ul>
		{/if}

		{#if running}
			<div
				class="mt-2 flex items-center gap-2 border-t border-border/50 pt-2 text-caption text-muted-foreground"
				data-testid="plan-activity"
			>
				<span class="size-2 animate-pulse rounded-full bg-orange-500"></span>

				<span class="min-w-0 truncate text-body-sm text-foreground/90">
					{#if task}<TypedText text={task} />{:else}{activity}{/if}
				</span>

				<span class="shrink-0">{formatElapsed(runStart === null ? 0 : now - runStart)}</span>
			</div>
		{/if}

		{#if retry}
			<div class="mt-2">{@render retryNotice()}</div>
		{/if}
	</div>
{:else if retry}
	<div
		class="pointer-events-auto mx-auto mb-2 w-full max-w-[48rem] rounded-xl border border-border/60 bg-background/80 px-3 py-2 shadow-(--elevation-control) backdrop-blur"
	>
		{@render retryNotice()}
	</div>
{/if}
