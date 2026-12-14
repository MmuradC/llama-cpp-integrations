<script lang="ts">
	import { PANEL_ORIGIN } from './panel-origin';
	// The nine further APIs this panel catalogs, one row each, plus Z.ai GLM, which keeps its page. Lives outside llama.cpp's tree (see ../README.md); the route files are ui/apps/chat/src/routes/panel/other-models/+page.svelte and .../[provider]/+page.svelte, reached from the Providers page.
	// Rows come from /api/providers, not a list kept here: the backend table (providers_other.py) holds each provider's label, vendor, endpoint, key file and whether a usage figure exists, and a second copy drifts. `has_key` comes from the same answer, so this page never reads /api/secrets (which covers only the four wired providers, keeping the panel's key count meaningful).
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Plug } from '#lib/utils/panel-command-runtime.ts';
	import { onMount } from 'svelte';
	import SectionRow from './SectionRow.svelte';

	type CatalogProvider = {
		id: string;
		label: string;
		vendor: string;
		note: string;
		has_key: boolean;
		key_env: string;
		models_url: string;
		relay_ready: boolean;
		chat_ready?: boolean;
		relay_note: string;
		usage_kind: 'balance' | 'none';
		usage_note: string;
	};

	// One glyph for all nine on purpose: they are the same kind of thing (an API with an endpoint, a key file and a catalogue), and different icons would dress identical rows as features. The label tells them apart.
	const CATALOG_ICON = Plug;

	/** Why a pin for one of these is recorded but not selectable in chat. The backend gives it per provider (`relay_note`); this is the sentence for the eight where llama.cpp simply does not know the provider. Claude's row has its own. */
	const PIN_WORKS = 'A model pinned here is offered in the chat model dropdown.';

	const PIN_CAVEAT =
		'A pin is recorded on this page and published for the router, but it does not reach the chat ' +
		'model dropdown: llama.cpp registers a remote provider only for the providers it was compiled ' +
		'with. That is one line per provider and a rebuild, which this panel does not do.';

	const CURRENCY_SYMBOLS: Record<string, string> = { USD: '$', CNY: 'CNY ', EUR: 'EUR ' };

	let providers = $state<CatalogProvider[] | null>(null);
	let balances = $state<Record<string, { amount: number; currency: string }>>({});
	let failed = $state(false);

	/** One figure as a row can show it: a symbol where the currency has one, the
	 *  code otherwise - never a bare number that would read as dollars. */
	function amountLabel(value: number, currency: string): string {
		const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()] ?? '';
		const digits = value !== 0 && Math.abs(value) < 0.01 ? 4 : 2;
		return symbol ? `${symbol}${value.toFixed(digits)}` : `${value.toFixed(digits)} ${currency}`.trim();
	}

	async function load() {
		try {
			const res = await fetch(`${PANEL_ORIGIN}/api/providers`, {
				signal: AbortSignal.timeout(8000)
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body: { providers: CatalogProvider[] } = await res.json();
			// the ones whose pins reach the chat have their rows on the Providers page
			const list = (body.providers ?? []).filter((p) => !p.chat_ready);
			providers = list;
			failed = false;

			// A balance is the only figure any vendor publishes, and only two do. Ask per provider, only where one exists and only with a key: two extra reads at most.
			const wanted = list.filter((p) => p.usage_kind === 'balance' && p.has_key);
			await Promise.all(
				wanted.map(async (p) => {
					try {
						const bres = await fetch(`${PANEL_ORIGIN}/api/${p.id}/balance`, {
							signal: AbortSignal.timeout(8000)
						});
						const bbody: { kind?: string; primary?: { amount: number; currency: string } } =
							await bres.json();
						if (bbody?.kind === 'balance' && bbody.primary) {
							balances = { ...balances, [p.id]: bbody.primary };
						}
					} catch {
						// A balance that cannot be read just leaves its row without a
						// figure - every row here is a way in, first of all.
					}
				})
			);
		} catch {
			providers = null;
			failed = true;
		}
	}

	const keyed = $derived((providers ?? []).filter((p) => p.has_key).length);

	function tooltip(p: CatalogProvider): string {
		const balance = balances[p.id]?.amount;
		return [
			`${p.vendor} - ${p.note}`,
			balance != null ? `Balance: ${amountLabel(balance, balances[p.id].currency)}` : '',
			`Catalogue: ${p.models_url}`,
			`Key file: ~/.config/mcp-secrets/${p.id}.key (${p.key_env})`,
			p.chat_ready ? PIN_WORKS : p.relay_ready ? PIN_CAVEAT : p.relay_note
		]
			.filter(Boolean)
			.join('\n\n');
	}

	onMount(() => {
		void load();
	});
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16">
	<div>
		<h1 class="text-lg font-medium text-foreground">Other Models</h1>
		<p class="text-sm text-muted-foreground">
			Further APIs, each with its own endpoint and its own key file{providers
				? '' : ' - loading...'}:
			{providers ? `${keyed} of ${providers.length} keyed` : ''}. Save a key and that provider's live
			catalogue, pin list and - where the vendor publishes one - balance appear on its page.
		</p>
	</div>

	{#if failed}
		<Badge variant="destructive">
			The panel backend did not answer - /api/providers is what lists these providers
		</Badge>
	{:else if !providers}
		<p class="text-sm text-muted-foreground">Loading...</p>
	{:else}
		<div class="flex flex-col gap-1">
			{#each providers as p (p.id)}
				{@const balance = balances[p.id]}
				<SectionRow
					icon={CATALOG_ICON}
					label={p.label}
					href={`#/panel/other-models/${p.id}`}
					value={balance ? amountLabel(balance.amount, balance.currency) : ''}
					badge={p.has_key ? '' : 'no key'}
					tooltip={tooltip(p)}
				/>
			{/each}

			<!-- Z.ai GLM lives on its own page and always has: it is the one provider
			     in this list that is wired end to end - key, catalogue, pins and a
			     line in llama.cpp - so it keeps the working page rather than being
			     rewritten into the generic one to look consistent. -->
			<SectionRow
				icon={CATALOG_ICON}
				label="Z.ai GLM"
				href="#/zai"
				tooltip={'Z.ai GLM - the one provider on this page that is wired end to end: its key, its ' +
					'catalogue, its pins and its place in the chat model dropdown all work today. It keeps ' +
					'its own page.'}
			/>
		</div>

		<div class="text-muted-foreground flex flex-col gap-1 px-2 text-xs leading-relaxed">
			<p>
				Models pinned from Z.ai GLM appear in the chat model dropdown. For the others a pin is only
				recorded: llama.cpp does not know those providers.
			</p>
			<p>
				Claude is the stronger case: Anthropic's API is Messages-shaped, so no llama.cpp line could
				serve it without a translation layer this setup does not have.
			</p>
			<p>
				Keys are written straight to disk by the panel backend and are never echoed back into this
				page - the chips above say only whether each key file exists.
			</p>
			<p>
				Only DeepSeek and Kimi publish a usage figure (an account balance). The others say so on
				their pages rather than showing zeros that would read as "measured, and you used nothing".
			</p>
		</div>
	{/if}
</div>
