<script lang="ts">
	// Providers: the four remote providers this setup can talk to, one row each. Lives outside llama.cpp's tree (see ../README.md); the route file is ui/apps/chat/src/routes/panel/providers/+page.svelte, reached from the right bar's Providers row.
	// These rows used to sit in RightBar.svelte, which made the panel look like it navigated to OpenRouter, not Providers. They moved here unchanged; the panel keeps one row that counts the keys. The key editor is on each provider's page: an index with a key field is one more place to get wrong.
	import { PANEL_ORIGIN } from './panel-origin';
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Boxes, Cpu, Route, Terminal, Activity, Gauge, Server } from '#lib/utils/panel-command-runtime.ts';
	import type { Component } from 'svelte';
	import { onDestroy, onMount } from 'svelte';
	import { Sparkles } from '#lib/utils/panel-command-runtime.ts';
	import SectionRow from './SectionRow.svelte';

	const USAGE_SUMMARY_URL = `${PANEL_ORIGIN}/api/usage-summary`;
	// Live OpenCode Go plan allowance (rolling 5h / weekly / monthly), proxied
	// by the panel backend so the key never reaches the browser.
	const OPENCODE_PLAN_URL = `${PANEL_ORIGIN}/api/opencode/plan-usage`;
	// Which keys exist, never their values: /api/secrets answers one boolean per key, for the four wired providers only. The nine catalog providers have their key state in /api/providers, so the page's rows and the panel's key count describe the four this chat can reach.
	const SECRETS_URL = `${PANEL_ORIGIN}/api/secrets`;
	// The nine catalog providers, as data (label, vendor, endpoint, has_key).
	const OTHER_PROVIDERS_URL = `${PANEL_ORIGIN}/api/providers`;

	// Usage changes only when a request completes, so this is a page-level poll, not the panel's 4 s one: cheap, yet not showing yesterday's numbers.
	const POLL_MS = 15000;

	type ProviderUsage =
		| { kind: 'spend'; cost: number; requests: number; tokens: number; pinned: number }
		| {
				kind: 'requests';
				count_5h: number;
				count_24h: number;
				count_total: number;
				total_window: string;
				limit_known: boolean;
				pinned: number;
		  }
		// a provider that publishes no usage figure (Evren, Z.ai, ...): the
		// backend says so instead of inventing counters
		| { kind: 'none'; why: string; pinned: number };

	type UsageSummary = {
		providers: Record<string, ProviderUsage | undefined>;
		openrouter_account: { total_credits: number; total_usage: number } | null;
	};

	// The four providers speak different protocols, so no one glyph covers them: a terminal (coding agent), a route (model router), a chip (hosted NVIDIA microservice), a box (the page holding nine more). Chosen to tell apart at a glance, not as logos.
	// The fourth row was Z.ai GLM's and is now that page; Z.ai GLM sits on the Other Models page and is reached as before.
	// `key: null` marks a row with no single provider behind it: its figure and key chip come from the nine as a group (see otherKeyed), not from /api/usage-summary and /api/secrets.
	const PROVIDER_ITEMS: {
		key: string | null;
		label: string;
		href: string;
		icon: Component;
		note: string;
		other?: boolean;
		/** a catalog provider listed here: its page and key state come from /api/providers */
		catalog?: string;
	}[] = [
		{
			key: 'opencode',
			label: 'OpenCode',
			href: '#/opencode',
			icon: Terminal,
			note: 'Coding agent on the Go plan - the one provider publishing a real allowance'
		},
		{
			key: 'openrouter',
			label: 'OpenRouter',
			href: '#/openrouter',
			icon: Route,
			note: 'Model router with account-wide credits'
		},
		{
			key: 'evren',
			label: 'Evren',
			href: '#/evren',
			icon: Sparkles,
			note: 'OpenAI-compatible endpoint - base URL from ~/.config/mcp-secrets/evren.url'
		},
		{
			key: 'nim',
			label: 'NVIDIA NIM',
			href: '#/nim',
			icon: Cpu,
			note: 'Hosted NVIDIA microservice; its API publishes no usage figure at all'
		},
		{
			key: null,
			catalog: 'groq',
			label: 'Groq',
			href: '#/panel/other-models/groq',
			icon: Gauge,
			note: 'Open-weight models on Groq chips; the free tier has a small tokens-per-minute limit'
		},
		{
			key: null,
			catalog: 'sambanova',
			label: 'SambaNova',
			href: '#/panel/other-models/sambanova',
			icon: Server,
			note: 'Open-weight models on SambaNova chips; the free tier allows few requests a day'
		},
		{
			key: null,
			catalog: 'cerebras',
			label: 'Cerebras',
			href: '#/panel/other-models/cerebras',
			icon: Activity,
			note: 'Open-weight models on Cerebras chips; paid, with a time-limited trial credit'
		},
		{
			key: null,
			label: 'Other Models',
			href: '#/panel/other-models',
			icon: Boxes,
			note:
				'Further APIs - Claude, ChatGPT, Gemini, Muse, Grok, MiMo, Qwen, Kimi and DeepSeek - ' +
				'each with its own endpoint, its own key file and its own live catalogue. Pins from Z.ai GLM, ' +
				'which is on that page too, appear in the chat model list.',
			other: true
		}
	];

	let usage = $state<UsageSummary | null>(null);
	let opencodePlan = $state<{
		keys: { window: string; status: string; percent: number; resets_at: string }[];
	} | null>(null);
	let keys = $state<Record<string, boolean> | null>(null);
	/** How many of the nine catalog providers have a key saved, or null when
	 *  /api/providers could not be read. */
	let otherKeyed = $state<number | null>(null);
	/** has_key of each catalog provider, for the ones with a row of their own */
	let catalogKeys = $state<Record<string, boolean>>({});
	let otherTotal = $state(9);
	let usageFailed = $state(false);
	let timer: ReturnType<typeof setInterval> | undefined;
	let refreshInFlight = false;

	/** The Other Models row's figure: a count of keys, not usage, because none of the nine publishes a per-account figure this panel can read, and an empty right side would read as a failed measurement. */
	function otherModelsValue(): string {
		if (otherKeyed === null) return '';
		return `${otherKeyed} of ${otherTotal} keys`;
	}

	function usageValue(key: string): string {
		const p = usage?.providers[key];
		const acct = usage?.openrouter_account;

		// OpenCode is the one provider with a real allowance figure: its Go plan answers GET /usage with three windows. The monthly binds (5h and weekly reset sooner), so the row shows it; a request count said nothing about the plan left.
		if (key === 'opencode' && opencodePlan) {
			const monthly = opencodePlan.keys.find((k) => k.window === 'monthly');
			if (monthly) return `${monthly.percent.toFixed(0)}% - month`;
		}

		if (!p) return '-';
		if (p.kind === 'spend') {
			// OpenRouter is the one provider with a real denominator: account-wide usage out of total credits. The per-model spend accumulated locally stays in the tooltip.
			if (acct && acct.total_credits > 0) {
				return `$${acct.total_usage.toFixed(2)} / $${acct.total_credits.toFixed(0)}`;
			}
			if (p.cost === 0) return '$0';

			return p.cost < 0.01 ? `$${p.cost.toFixed(4)}` : `$${p.cost.toFixed(2)}`;
		}
		if (p.kind !== 'requests') return '-';
		// NIM has no published denominator at all, so its row still says how many
		// requests, not a proportion.
		return `${p.count_5h} req - 5h`;
	}

	function usageTooltip(key: string): string {
		const p = usage?.providers[key];

		// OpenCode Go plan windows, when the live read worked. Each carries its reset instant, so the tooltip says when usage frees up instead of "66% used" looking permanent.
		if (key === 'opencode' && opencodePlan) {
			const LABELS: Record<string, string> = {
				rolling: 'Rolling 5h',
				weekly: 'Weekly',
				monthly: 'Monthly'
			};
			const lines = opencodePlan.keys.map((k) => {
				const reset = k.resets_at ? ` - resets ${new Date(k.resets_at).toLocaleString()}` : '';
				return `${LABELS[k.window] ?? k.window}: ${k.percent.toFixed(0)}% used (${k.status})${reset}`;
			});
			// Only the "requests" shape carries these counters; a spend-shaped
			// provider has no such fields.
			if (p && p.kind === 'requests') {
				lines.push(`\nThis box: ${p.count_5h} requests in the last 5h - ${p.count_total} counted total`);
			}
			return lines.join('\n');
		}

		if (!p) return '';
		if (p.kind === 'spend') {
			const acct = usage?.openrouter_account;
			return [
				`${p.requests} requests - ${p.tokens} tokens\nsummed from every response's own usage block`,
				acct
					? `OpenRouter account: $${acct.total_usage.toFixed(4)} of\n$${acct.total_credits.toFixed(2)} (account-wide, from openrouter.ai)`
					: '',
				'Per-model detail: /openrouter-usage on the panel backend'
			]
				.filter(Boolean)
				.join('\n');
		}
		if (p.kind !== 'requests') return p.why ?? '';
		return [
			`${p.count_5h} requests in the last 5h - ${p.count_24h} in 24h`,
			`${p.count_total} since counting started (${p.total_window} retention)`,
			p.limit_known
				? 'Each model caps separately - its own fraction shows in the chat badge'
				: 'NVIDIA publishes no usage figure through its API, so no cap exists'
		]
			.filter(Boolean)
			.join('\n');
	}

	/** One round of all four reads. It swallows its own failure like the panel's other readouts: a provider that reports nothing shows no figure, not an error box on an index page. */
	async function refresh() {
		if (refreshInFlight) return;
		refreshInFlight = true;
		try {
			const [usageRes, planRes, secretsRes, otherRes] = await Promise.allSettled([
				fetch(USAGE_SUMMARY_URL, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()),
				fetch(OPENCODE_PLAN_URL, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()),
				fetch(SECRETS_URL, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()),
				fetch(OTHER_PROVIDERS_URL, { signal: AbortSignal.timeout(6000) }).then((r) => r.json())
			]);

			if (usageRes.status === 'fulfilled') {
				usage = usageRes.value;
				usageFailed = false;
			} else {
				usage = null;
				usageFailed = true;
			}

			// A null plan leaves OpenCode on its request-count fallback rather
			// than showing a fabricated percent.
			opencodePlan =
				planRes.status === 'fulfilled' && Array.isArray(planRes.value?.keys) ? planRes.value : null;
			keys = secretsRes.status === 'fulfilled' ? secretsRes.value : null;

			// The nine's own key state, which /api/secrets deliberately does not
			// carry (see this file's SECRETS_URL comment).
			const nine: { id: string; has_key: boolean }[] | null =
				otherRes.status === 'fulfilled' && Array.isArray(otherRes.value?.providers)
					? otherRes.value.providers
					: null;
			// those with a row of their own here are not counted under Other Models
			const listed = new Set(PROVIDER_ITEMS.map((item) => item.catalog));
			const behind = nine?.filter((p) => !listed.has(p.id)) ?? null;
			otherKeyed = behind ? behind.filter((p) => p.has_key).length : null;
			if (behind) otherTotal = behind.length;
			catalogKeys = Object.fromEntries((nine ?? []).map((p) => [p.id, p.has_key]));
		} finally {
			refreshInFlight = false;
		}
	}

	onMount(() => {
		void refresh();
		timer = setInterval(() => void refresh(), POLL_MS);
	});

	onDestroy(() => {
		if (timer) clearInterval(timer);
	});
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16">
	<div>
		<h1 class="text-lg font-medium text-foreground">Providers</h1>
		<p class="text-sm text-muted-foreground">
			Remote providers this setup talks to. Each page holds that provider's model catalog, its API
			key editor and its usage figure. The last row opens further APIs, whose pins mostly do not
			reach the chat yet.
		</p>
	</div>

	{#if usageFailed}
		<Badge variant="destructive">
			Usage figures unavailable - the panel backend did not answer
		</Badge>
	{/if}

	<div class="flex flex-col gap-1">
		{#each PROVIDER_ITEMS as item (item.label)}
			{@const figure = item.key ? usageValue(item.key) : item.other ? otherModelsValue() : ''}
			{@const detail = item.key ? usageTooltip(item.key) : ''}
			<!-- The key chip is red and rare on purpose: a provider with a key is
			     the normal case and saying so on every row is noise. The Other
			     Models row carries none - its figure already counts the nine's
			     keys, and nine red chips behind one row would say nothing more. -->
			<SectionRow
				icon={item.icon}
				label={item.label}
				href={item.href}
				value={figure === '-' ? '' : figure}
				badge={(item.key && keys && !keys[item.key]) ||
				(item.catalog && catalogKeys[item.catalog] === false)
					? 'no key'
					: ''}
				tooltip={detail ? `${item.note}\n\n${detail}` : item.note}
			/>
		{/each}
	</div>

	<p class="text-muted-foreground px-2 text-xs leading-relaxed">
		Keys are written straight to disk by the panel backend and are never echoed back into this
		page - the status read above is only whether each file exists.
	</p>
</div>
