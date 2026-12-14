<script lang="ts">
	// Usage dashboard at the top of each provider page. One component, not three copies: the pages are near-identical and their usage blocks would diverge. What differs is which figures exist, expressed through `kind`:
	//   kind: "windows"  allowance windows with a percent and a reset instant (OpenCode Go, the only provider publishing one)
	//   kind: "spend"    USD amounts, optionally against a real credit total (OpenRouter: account-wide credits only)
	//   kind: "counts"   local request counts over two windows, no denominator (NIM: no usage figure in its API)
	//   kind: "balance"  an account balance the vendor publishes (DeepSeek, Kimi: the only two of the nine)
	//   kind: "none"     no figure exists and the reason is the content (the seven APIs that publish nothing; zeros would read as "measured, none used")
	// None is shown as a proportion when it is not one.
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { onMount } from 'svelte';

	export type UsageWindow = {
		window: string;
		status: string;
		percent: number;
		resets_at: string | null;
	};

	export type UsageData = {
		kind: 'windows' | 'spend' | 'counts' | 'balance' | 'quota' | 'none';
		/** quota */ dailyLimit?: number;
		dailyUsed?: number;
		dailyRemaining?: number;
		dailyResetAt?: string | null;
		/** windows */ windows?: UsageWindow[];
		/** spend */ cost?: number;
		requests?: number;
		tokens?: number;
		creditTotal?: number;
		creditUsed?: number;
		/** counts */ count5h?: number;
		count24h?: number;
		countTotal?: number;
		limitKnown?: boolean;
		/** balance */ amount?: number;
		currency?: string;
		available?: boolean | null;
		/** none */ why?: string;
		/** every kind */ fetchedAt?: number;
		note?: string;
	};

	interface Props {
		title: string;
		/** Endpoint returning UsageData, or the shapes the backend already
		 *  returns for a given provider - see the loader functions below. */
		url: string;
		/** Which provider's fields to pick from the response, for endpoints that answer for all four wired providers (/api/usage-summary). Omitted for per-provider endpoints (/api/{provider}/balance). */
		provider?: string;
		/** Shown when the fetch fails; some providers have no endpoint yet. */
		unavailableNote?: string;
	}

	let { title, url, provider, unavailableNote = '' }: Props = $props();

	let data = $state<UsageData | null>(null);
	let error = $state('');
	let loading = $state(true);

	const WINDOW_LABELS: Record<string, string> = {
		rolling: 'Rolling 5h',
		weekly: 'Weekly',
		monthly: 'Monthly'
	};

	/** A duration until reset, not a timestamp: it is shorter and free of locale/clock disagreement between the panel and the browser. */
	function untilReset(iso: string | null): string {
		if (!iso) return '';
		const ms = new Date(iso).getTime() - Date.now();
		if (!Number.isFinite(ms) || ms <= 0) return 'resetting...';
		const m = Math.round(ms / 60000);
		if (m < 60) return `in ${m}m`;
		const h = Math.floor(m / 60);
		if (h < 48) return `in ${h}h ${m % 60}m`;
		return `in ${Math.round(h / 24)}d`;
	}

	/** Green under 60%, amber to 85%, red above - the same three-step
	 *  vocabulary the panel's badges use for fine / watch / act. */
	function barClass(percent: number): string {
		if (percent >= 85) return 'bg-destructive';
		if (percent >= 60) return 'bg-amber-500';
		return 'bg-emerald-500';
	}

	function money(v: number): string {
		if (v === 0) return '$0';
		return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
	}

	/** A balance in the vendor's currency. DeepSeek answers in CNY and USD at once, so a bare "$" would claim more than the response says; the code is carried through unless there is a symbol. */
	const CURRENCY_SYMBOLS: Record<string, string> = { USD: '$', CNY: 'CNY ', EUR: 'EUR ' };

	function amount(v: number, currency: string): string {
		const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()] ?? '';
		if (symbol) return `${symbol}${money(v).slice(1)}`;
		return `${v.toFixed(2)}${currency ? ` ${currency}` : ''}`;
	}

	async function load() {
		loading = true;
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
			const body = await res.json();
			if (!res.ok && !body?.providers) throw new Error(body?.error ?? `HTTP ${res.status}`);
			data = normalise(body);
			error = '';
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to load';
		} finally {
			loading = false;
		}
	}

	/** Map each endpoint's response shape onto UsageData. Per-provider endpoints (/api/opencode/plan-usage, /api/nim/usage, /api/{provider}/balance) answer in their own shape; /api/usage-summary returns all four wired providers and is picked apart by `provider`. The markup never needs to know which endpoint it got. */
	function normalise(body: any): UsageData {
		// OpenCode Go plan: { keys: [{window, status, percent, resets_at}] }
		if (Array.isArray(body?.keys)) {
			return {
				kind: 'windows',
				windows: body.keys,
				fetchedAt: (body.fetched_at ?? 0) * 1000,
				note:
					"Live from OpenCode's own /usage - not a local estimate. " +
					'The monthly window is the binding one; 5h and weekly reset far sooner.'
			};
		}

		// Evren: a real daily token allowance with a used / remaining split.
		if (body?.kind === 'quota') {
			return {
				kind: 'quota',
				dailyLimit: body.daily_limit ?? 0,
				dailyUsed: body.daily_used ?? 0,
				dailyRemaining: body.daily_remaining ?? 0,
				dailyResetAt: body.daily_reset_at ?? null,
				fetchedAt: (body.fetched_at ?? 0) * 1000,
				note:
					"Live from Evren's own /v1/quota. The daily total covers every model and every API key on the account."
			};
		}

		// /api/{provider}/balance answers for one provider with no `providers` map: a balance or the reason there is none. Read before the split below.
		if (body?.kind === 'balance') {
			const primary = body.primary ?? (body.balances ?? [])[0];
			return {
				kind: 'balance',
				amount: primary?.amount ?? 0,
				currency: primary?.currency ?? '',
				available: body.available ?? null,
				note: body.note
			};
		}
		if (body?.kind === 'none') {
			return { kind: 'none', why: body.why ?? '' };
		}

		// /api/usage-summary: pick this provider out of the combined answer.
		const p = provider ? body?.providers?.[provider] : body;
		if (!p) return { kind: 'counts', note: 'No usage fields in response.' };

		if (p.kind === 'none') {
			// A provider the panel counts nothing for says why instead of showing zeros; without this arm the counts markup would render "undefined" three times.
			return { kind: 'none', why: p.why ?? '' };
		}

		if (p.kind === 'spend') {
			const acct = body?.openrouter_account;
			return {
				kind: 'spend',
				cost: p.cost ?? 0,
				requests: p.requests ?? 0,
				tokens: p.tokens ?? 0,
				creditTotal: acct?.total_credits,
				creditUsed: acct?.total_usage,
				fetchedAt: (acct?.fetched_at ?? 0) * 1000,
				note:
					acct?.total_credits > 0
						? 'Credit figures are account-wide and come from OpenRouter itself; the per-model spend is summed locally from each response\'s usage block.'
						: 'Summed locally from each response\'s usage block - OpenRouter publishes no per-key spend.'
			};
		}

		return {
			kind: 'counts',
			count5h: p.count_5h ?? 0,
			count24h: p.count_24h ?? 0,
			countTotal: p.count_total ?? 0,
			limitKnown: p.limit_known ?? false,
			note: p.limit_known
				? 'Accepted requests this box sent, counted locally. Each model caps separately.'
				: 'NVIDIA publishes no usage or credit figure through its API (checked live), so these are the requests this box sent - all that is obtainable programmatically.'
		};
	}

	onMount(() => {
		void load();
	});
</script>

<section class="rounded-lg border border-border bg-muted/30 p-3">
	<div class="mb-2 flex items-baseline justify-between gap-2">
		<h2 class="text-sm font-medium text-foreground">{title}</h2>
		<div class="flex items-center gap-2">
			{#if data?.fetchedAt}
				<span class="text-[11px] text-muted-foreground"
					>updated {new Date(data.fetchedAt).toLocaleTimeString()}</span
				>
			{/if}
			<button
				type="button"
				class="text-[11px] text-muted-foreground underline hover:text-foreground max-md:px-2 max-md:py-1.5"
				onclick={() => load()}>refresh</button
			>
		</div>
	</div>

	{#if error}
		<div class="flex items-center gap-2">
			<Badge variant="destructive" class="text-[10px]">{error}</Badge>
			{#if unavailableNote}
				<span class="text-[11px] text-muted-foreground">{unavailableNote}</span>
			{/if}
		</div>
	{:else if loading && !data}
		<p class="text-xs text-muted-foreground">Loading...</p>
	{:else if data?.kind === 'windows'}
		<div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
			{#each data.windows ?? [] as w (w.window)}
				<div class="flex flex-col gap-1">
					<div class="flex items-baseline justify-between gap-2">
						<span class="text-[11px] text-muted-foreground"
							>{WINDOW_LABELS[w.window] ?? w.window}</span
						>
						<!-- Percent USED, matching the provider's own API and the
						     right bar's row. A remaining figure here would
						     disagree with the sidebar two clicks away. -->
						<span class="text-sm tabular-nums text-foreground">{w.percent.toFixed(0)}%</span>
					</div>
					<div class="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
						<div
							class="h-full rounded-full {barClass(w.percent)}"
							style="width: {Math.min(100, Math.max(2, w.percent))}%"
						></div>
					</div>
					<div class="flex items-baseline justify-between gap-2">
						<span class="text-[10px] text-muted-foreground"
							>used - resets {untilReset(w.resets_at)}</span
						>
						{#if w.status && w.status !== 'ok'}
							<Badge variant="secondary" class="text-[10px]">{w.status}</Badge>
						{/if}
					</div>
				</div>
			{/each}
		</div>
	{:else if data?.kind === 'spend'}
		<div class="flex flex-wrap items-baseline gap-x-6 gap-y-2">
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Account credits</span>
				<span class="text-lg tabular-nums text-foreground">
					{#if data.creditTotal && data.creditTotal > 0}
						{money(data.creditUsed ?? 0)}<span class="text-sm text-muted-foreground"
							> / {money(data.creditTotal)}</span
						>
					{:else}
						{money(data.cost ?? 0)}
					{/if}
				</span>
			</div>
			{#if data.creditTotal && data.creditTotal > 0}
				{@const left = Math.max(0, data.creditTotal - (data.creditUsed ?? 0))}
				<div class="flex min-w-[12rem] flex-1 flex-col gap-1">
					<div class="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
						<div
							class="h-full rounded-full {barClass(
								((data.creditUsed ?? 0) / data.creditTotal) * 100
							)}"
							style="width: {Math.min(
								100,
								Math.max(2, ((data.creditUsed ?? 0) / data.creditTotal) * 100)
							)}%"
						></div>
					</div>
					<span class="text-[10px] text-muted-foreground">{money(left)} remaining</span>
				</div>
			{/if}
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">This box</span>
				<span class="text-sm tabular-nums text-foreground"
					>{data.requests ?? 0} req - {((data.tokens ?? 0) / 1000).toFixed(0)}k tok</span
				>
			</div>
		</div>
	{:else if data?.kind === 'quota'}
		{@const limit = data.dailyLimit ?? 0}
		{@const used = data.dailyUsed ?? 0}
		{@const pct = limit > 0 ? (used / limit) * 100 : 0}
		<div class="flex flex-wrap items-baseline gap-x-6 gap-y-2">
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Daily quota</span>
				<span class="text-lg tabular-nums text-foreground">{limit.toLocaleString()}</span>
			</div>
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Used today</span>
				<span class="text-lg tabular-nums text-foreground">{used.toLocaleString()}</span>
			</div>
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Remaining</span>
				<span class="text-lg tabular-nums text-foreground"
					>{(data.dailyRemaining ?? 0).toLocaleString()}</span
				>
			</div>
		</div>
		<div class="mt-2 flex flex-col gap-1">
			<div class="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
				<div
					class="h-full rounded-full {barClass(pct)}"
					style="width: {Math.min(100, Math.max(pct > 0 ? 2 : 0, pct))}%"
				></div>
			</div>
			<span class="text-[10px] text-muted-foreground"
				>{pct.toFixed(pct < 1 && pct > 0 ? 2 : 0)}% used - resets {untilReset(data.dailyResetAt ?? null)}</span
			>
		</div>
	{:else if data?.kind === 'balance'}
		<div class="flex flex-wrap items-baseline gap-x-6 gap-y-2">
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Account balance</span>
				<span class="text-lg tabular-nums text-foreground">
					{amount(data.amount ?? 0, data.currency ?? '')}
				</span>
			</div>
			<!-- DeepSeek reports is_available as well as the figure: a zero balance
			     with this false is the state where a chat call answers HTTP 402, and
			     saying so is more use than the number alone. -->
			{#if data.available === false}
				<Badge variant="secondary" class="text-[10px]">not enough credit for a call</Badge>
			{/if}
		</div>
	{:else if data?.kind === 'counts'}
		<div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Requests - 5h</span>
				<span class="text-lg tabular-nums text-foreground">{data.count5h ?? 0}</span>
			</div>
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Requests - 24h</span>
				<span class="text-lg tabular-nums text-foreground">{data.count24h ?? 0}</span>
			</div>
			<div class="flex flex-col">
				<span class="text-[11px] text-muted-foreground">Total counted</span>
				<span class="text-lg tabular-nums text-foreground">{data.countTotal ?? 0}</span>
			</div>
		</div>
	{:else if data?.kind === 'none'}
		<!-- Nothing is broken here: the provider simply publishes no figure, and
		     the backend sends the sentence saying which. No numbers at all, since
		     a zero would read as a measurement. -->
		<p class="text-xs text-muted-foreground">
			{data.why || 'This provider publishes no usage figure through its API.'}
		</p>
	{/if}

	{#if data?.note && !error}
		<p class="mt-2 text-[10px] text-muted-foreground">{data.note}</p>
	{/if}
</section>
