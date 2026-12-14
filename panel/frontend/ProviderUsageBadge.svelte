<script lang="ts">
import { PANEL_ORIGIN } from './panel-origin';
	// Lives in panel/frontend, not the fork's UI tree (see OpenRouterPage.svelte): the only in-tree addition is a two-line import in ChatFormActions.svelte; the rest is reached through the @mcp-panel Vite alias.
	// Sits left of the context gauge and shows how much of a remote allowance is gone for the selected model, which the gauge cannot say (a remote model's limits live at the provider, not in n_ctx). Renders nothing for a local model.
	import { onMount } from 'svelte';
	import { useContextGauge } from '#lib/hooks/use-context-gauge.svelte.ts';

	type ProviderUsage =
		| {
				provider: 'opencode' | 'nim';
				kind: 'requests';
				real_id: string;
				count_5h: number;
				count_24h: number;
				count_total: number;
				limit_5h: number | null;
				limit_is_estimate: boolean;
				limit_known: boolean;
		  }
		| {
				provider: 'openrouter';
				kind: 'spend';
				real_id: string;
				cost: number;
				last_cost: number | null;
				requests: number;
				prompt_tokens: number;
				completion_tokens: number;
		  };

	const PANEL_URL = PANEL_ORIGIN;
	// One detail page per provider, served by the backend as plain HTML. Clicking the badge opens the full table instead of growing a popup in the chat form, and works without a rebuilt UI bundle.
	const DETAIL_PAGES: Record<string, string> = {
		opencode: `${PANEL_URL}/opencode-usage`,
		nim: `${PANEL_URL}/nim-usage`,
		openrouter: `${PANEL_URL}/openrouter-usage`
	};

	// Matches the router's registered-id prefixes (see load_remote_model_presets_for in server-models.cpp); a local model's id is never one of these.
	// zai/ and the nine catalog providers are here because the badge decides whether an id is remote at all, and each writes a `<provider>/...` id. It then shows nothing for them (see refresh): none has a figure, and the panel says kind:"none", not zeros.
	const REMOTE_PREFIXES = [
		'openrouter/',
		'nim/',
		'opencode/',
		'zai/',
		'claude/',
		'chatgpt/',
		'gemini/',
		'muse/',
		'grok/',
		'mimo/',
		'qwen/',
		'kimi/',
		'deepseek/',
		'groq/',
		'sambanova/',
		'cerebras/'
	];

	const gauge = useContextGauge();

	let usage = $state<ProviderUsage | null>(null);
	let failed = $state(false);

	const modelId = $derived(gauge.activeModelId ?? '');
	const isRemote = $derived(REMOTE_PREFIXES.some((p) => modelId.startsWith(p)));

	async function refresh() {
		if (!isRemote || !modelId) {
			usage = null;

			return;
		}
		try {
			const res = await fetch(
				`${PANEL_URL}/api/provider-usage?model=${encodeURIComponent(modelId)}`,
				{ signal: AbortSignal.timeout(6000) }
			);
			if (!res.ok) throw new Error(String(res.status));
			// The panel answers kind:"none" with a reason for every provider it counts nothing for (now most of what this is handed). All three shapes below render a number, so the readout is the same as a local model's: no badge.
			const body: ProviderUsage | { kind: 'none'; why?: string } = await res.json();
			usage = body.kind === 'none' ? null : body;
			failed = false;
		} catch {
			// Panel backend down is a normal state, not an error worth a
			// dialog - the badge just disappears (see the {#if} below).
			usage = null;
			failed = true;
		}
	}

	// Refetch on model switch, not every token: the counter changes only when a request completes, which the interval below catches.
	$effect(() => {
		void modelId;
		void refresh();
	});

	onMount(() => {
		const timer = setInterval(() => void refresh(), 15000);

		return () => clearInterval(timer);
	});

	// Fraction of the window's allowance used, 0..1; meaningful only for providers that publish a denominator (OpenCode's console estimate). null means no ring (unlimited or unknown).
	const fraction = $derived.by(() => {
		if (!usage || usage.kind !== 'requests') return null;
		if (!usage.limit_5h || usage.limit_5h <= 0) return null;

		return Math.min(1, usage.count_5h / usage.limit_5h);
	});

	// Green under half, amber past it, red past four fifths: the context gauge's three-step language, so the two read consistently side by side.
	const ringColor = $derived(
		fraction === null
			? 'text-muted-foreground/40'
			: fraction >= 0.8
				? 'text-red-500'
				: fraction >= 0.5
					? 'text-amber-500'
					: 'text-emerald-500'
	);

	const label = $derived.by(() => {
		if (!usage) return '';
		if (usage.kind === 'spend') {
			// Sub-cent spend is the normal case on a cheap model, so
			// toFixed(2) would read as a flat "$0.00" and look broken.
			if (usage.cost === 0) return '$0';
			if (usage.cost < 0.01) return `$${usage.cost.toFixed(4)}`;

			return `$${usage.cost.toFixed(2)}`;
		}
		if (usage.limit_5h) return `${usage.count_5h}/${usage.limit_5h}`;

		return `${usage.count_5h} req`;
	});

	const tooltip = $derived.by(() => {
		if (!usage) return '';
		if (usage.kind === 'spend') {
			return [
				`OpenRouter - ${usage.real_id}`,
				`Spent on this model: $${usage.cost.toFixed(6)}`,
				usage.last_cost != null ? `Last message: $${usage.last_cost.toFixed(6)}` : '',
				`${usage.requests} requests - ${usage.prompt_tokens + usage.completion_tokens} tokens`,
				'Counted locally from each response\'s usage block; OpenRouter only reports account-wide totals.'
			]
				.filter(Boolean)
				.join('\n');
		}
		const lines = [
			`${usage.provider === 'nim' ? 'NVIDIA NIM' : 'OpenCode Go'} - ${usage.real_id}`,
			`${usage.count_5h} requests in the last 5h - ${usage.count_24h} in 24h`
		];
		if (usage.limit_5h) {
			lines.push(
				`Estimated 5h cap: ${usage.limit_5h}`,
				'Cap is an estimate read off the provider console, not a live limit.'
			);
		} else {
			lines.push('NVIDIA publishes no usage figure through its API, so no cap is shown.');
		}

		return lines.join('\n');
	});

	// Circumference of the r=5.5 ring below, for the dasharray trick.
	const RING_CIRCUMFERENCE = 2 * Math.PI * 5.5;
</script>

{#if usage}
	{@const provider = usage.provider}
	{@const detailPage = DETAIL_PAGES[provider]}
	<button
		type="button"
		class="flex h-5 cursor-pointer items-center gap-1 rounded-full px-1 transition-colors hover:bg-foreground/5"
		title={tooltip}
		aria-label="{provider} usage: {label}"
		onclick={() => window.open(detailPage, '_blank', 'noopener')}
	>
		{#if fraction !== null}
			<svg viewBox="0 0 14 14" class="h-3.5 w-3.5 -rotate-90" aria-hidden="true">
				<circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5"
					class="text-foreground/15" />
				<circle
					cx="7"
					cy="7"
					r="5.5"
					fill="none"
					stroke="currentColor"
					stroke-width="1.5"
					stroke-linecap="round"
					class={ringColor}
					stroke-dasharray="{RING_CIRCUMFERENCE}"
					stroke-dashoffset="{RING_CIRCUMFERENCE * (1 - fraction)}"
				/>
			</svg>
		{:else}
			<!-- No denominator to draw, so a plain dot carries the state
			     instead of a ring that would imply a fraction it doesn't have. -->
			<span class="h-1.5 w-1.5 rounded-full bg-foreground/30" aria-hidden="true"></span>
		{/if}
		<span class="text-[10px] font-medium tabular-nums text-muted-foreground">{label}</span>
	</button>
{/if}
