<script lang="ts">
	import { PANEL_ORIGIN } from './panel-origin';
	// One catalog provider's page: its key, live catalogue, pin list and usage figure. Nine providers, one page: they differ in a table (providers_other.py: endpoint, key header, balance) and not in behaviour, so the alternative was nine copies of ZaiPage.svelte. The id comes from the route (ui/apps/chat/src/routes/panel/other-models/[provider]/+page.svelte); an unknown id renders "no such provider".
	// Two departures from ZaiPage.svelte:
	//   * The header row and its cells are in the same order (ZaiPage's header reads Model / Context while its cells render context / id).
	//   * syncMainFavorites() on pin only where the pin reaches the chat (chat_ready).
	import { syncMainFavorites } from './pinned-favorites';
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { Input } from '@ggml-org/llama-ui/ui/input';
	import * as Table from '@ggml-org/llama-ui/ui/table';
	import { onMount } from 'svelte';
	import { copier, favourites, panelGet, panelPost } from './model-list.svelte';
	import ProviderKeySection from './ProviderKeySection.svelte';
	import ProviderUsagePanel from './ProviderUsagePanel.svelte';

	let { provider }: { provider: string } = $props();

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

	/** The catalogue fields every one of these vendors may or may not send: only
	 *  the id is guaranteed (see providers_other.py's _model_row). */
	type ModelRow = { id: string; name?: string; context?: number; owner?: string };

	let info = $state<CatalogProvider | null>(null);
	let infoLoaded = $state(false);
	let catalogKnown = $state(true);
	let infoError = $state('');
	let models = $state<ModelRow[] | null>(null);
	let loadError = $state('');
	let noKeyNote = $state('');
	let query = $state('');
	let showFavoritesOnly = $state(false);
	let pinnedIds = $state<Set<string>>(new Set());
	let pinBusy = $state<Record<string, boolean>>({});
	let pinError = $state('');
	let pinWarning = $state('');

	const favs = favourites(`other-favorite-models-${provider}`);
	const clip = copier();

	function contextLabel(row: ModelRow): string {
		if (!row.context) return '-';
		return row.context >= 1000 ? `${Math.round(row.context / 1000)}k` : String(row.context);
	}

	async function loadInfo() {
		const res = await panelGet<{ providers: CatalogProvider[] }>('/api/providers');
		infoLoaded = true;
		if (!res.ok) {
			infoError = res.error;
			return;
		}
		infoError = '';
		const hit = (res.data.providers ?? []).find((p) => p.id === provider) ?? null;
		info = hit;
		catalogKnown = hit !== null;
	}

	let refreshing = $state(false);

	async function refresh() {
		refreshing = true;
		await loadModels(true);
		refreshing = false;
	}

	async function loadModels(force = false) {
		const res = await panelGet<{ data?: ModelRow[]; error?: string }>(`/api/${provider}/models${force ? '?refresh=1' : ''}`);
		if (!res.ok) {
			loadError = res.error;
			return;
		}
		const rows = res.data.data ?? [];
		// A provider with no key saved answers 200 with an empty list and guidance in `error` (the same contract as the four wired pages). It is a normal state, shown as a note, not the error badge.
		if (res.data.error && rows.length === 0) {
			noKeyNote = res.data.error;
			models = [];
			loadError = '';
			return;
		}
		noKeyNote = '';
		loadError = '';
		models = rows;
	}

	async function loadPinned() {
		const res = await panelGet<{ id: string }[]>(`/api/${provider}/pinned`);
		if (res.ok && Array.isArray(res.data)) pinnedIds = new Set(res.data.map((e) => e.id));
	}

	async function togglePin(model: ModelRow, e?: Event) {
		e?.stopPropagation();
		const wasPinned = pinnedIds.has(model.id);
		pinBusy = { ...pinBusy, [model.id]: true };
		pinError = '';
		pinWarning = '';
		const res = wasPinned
			? await panelPost<{ pinned: { id: string }[]; warning?: string }>(`/api/${provider}/unpin`, { id: model.id })
			: await panelPost<{ pinned: { id: string }[]; warning?: string }>(`/api/${provider}/pin`, {
					id: model.id,
					name: model.name ?? model.id
				});
		pinBusy = { ...pinBusy, [model.id]: false };
		if (!res.ok) {
			pinError = res.error;
			return;
		}
		const next = new Set(pinnedIds);
		if (wasPinned) next.delete(model.id);
		else next.add(model.id);
		pinnedIds = next;
		// a pin that reaches the chat is a favorite there too (see pinned-favorites)
		if (info?.chat_ready) {
			syncMainFavorites(`${provider}/${model.id.replaceAll('/', '__')}`, !wasPinned);
		}
		// A pin the backend could not confirm against the live catalogue returns a warning (see _validate_pin_request in server.py). Show it: it is about the id the user just picked.
		if (!wasPinned && res.data.warning) pinWarning = res.data.warning;
	}

	const filtered = $derived.by(() => {
		if (!models) return [];
		const q = query.trim().toLowerCase();
		let rows = q
			? models.filter(
					(m) => m.id.toLowerCase().includes(q) || (m.name ?? '').toLowerCase().includes(q)
				)
			: models;
		if (showFavoritesOnly) rows = rows.filter((m) => favs.has(m.id));
		return [...rows].sort((a, b) => {
			const fa = favs.has(a.id);
			const fb = favs.has(b.id);
			if (fa !== fb) return fa ? -1 : 1;
			return a.id.localeCompare(b.id);
		});
	});

	/** "Anthropic. " as one string: in markup `{#if}{info.vendor}.{/if}` Svelte trims the trailing space and the sentence runs into the count ("Anthropic.2 models"). */
	const vendorPrefix = $derived(info?.vendor ? `${info.vendor}. ` : '');

	/** Why a pin here is recorded but not selectable in chat. Claude's note is stronger (its API is Messages-shaped), so it wins where the backend sends one. */
	const pinCaveat = $derived(
		info?.chat_ready
			? 'A model pinned here is offered in the chat model dropdown.'
			: info?.relay_ready
			? 'A pin is recorded and published for the router, but it does not reach the chat model ' +
					'dropdown: llama.cpp registers a remote provider only for the providers it was compiled ' +
					'with - one line per provider and a rebuild, which this panel does not do.'
			: (info?.relay_note ?? '')
	);

	onMount(() => {
		void loadInfo();
		void loadModels();
		void loadPinned();
	});
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16">
	{#if infoError}
		<Badge variant="destructive">The panel backend did not answer - {infoError}</Badge>
	{:else if !infoLoaded}
		<p class="text-sm text-muted-foreground">Loading...</p>
	{:else if !catalogKnown}
		<div>
			<h1 class="text-lg font-medium text-foreground">No such provider</h1>
			<p class="text-sm text-muted-foreground">
				<code class="text-xs">{provider}</code> is not one of the APIs on the
				<a class="underline" href="#/panel/other-models">Other Models</a> page.
			</p>
		</div>
	{:else}
		<ProviderUsagePanel
			title={`${info?.label ?? provider} usage`}
			url={`${PANEL_ORIGIN}/api/${provider}/balance`}
		/>

		<ProviderKeySection {provider} label={info?.label ?? ''} />

		<div>
			<div class="flex items-baseline gap-3">
			<h1 class="text-lg font-medium text-foreground">{info?.label ?? provider} models</h1>
			<button
				class="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-60"
				data-testid="models-refresh"
				disabled={refreshing}
				onclick={refresh}
				title="Fetch the list again now instead of using the copy kept for five minutes"
			>
				{refreshing ? 'Refreshing...' : 'refresh'}
			</button>
		</div>
			<p class="text-sm text-muted-foreground">
				{vendorPrefix}{models
					? `${models.length} models`
					: 'Loading...'} read live from <code class="text-xs">{info?.models_url ?? ''}</code> - click a
				row to copy its id, or pin it to keep it on this page's list.
			</p>
		</div>

		{#if loadError}
			<Badge variant="destructive">{loadError}</Badge>
		{/if}
		{#if pinError}
			<Badge variant="destructive">{pinError}</Badge>
		{/if}
		{#if pinWarning}
			<p class="text-xs text-amber-500">{pinWarning}</p>
		{/if}

		<div class="flex items-center gap-2">
			<Input placeholder="Search by id or name..." class="max-w-sm" bind:value={query} />
			<button
				type="button"
				class="rounded-md px-2 py-1 text-xs {showFavoritesOnly
					? 'bg-foreground/10 text-foreground'
					: 'text-muted-foreground hover:bg-foreground/5'}"
				onclick={() => (showFavoritesOnly = !showFavoritesOnly)}
			>
				Favorites
			</button>
		</div>

		{#if noKeyNote}
			<p class="text-sm text-muted-foreground">{noKeyNote}</p>
		{/if}

		{#if models && models.length > 0}
			<!-- long real ids: let the table scroll on a phone instead of squishing -->
			<div class="w-full overflow-x-auto">
				<Table.Root class="min-w-[40rem]">
					<Table.Header>
						<Table.Row>
							<Table.Head class="w-8"></Table.Head>
							<Table.Head>Model</Table.Head>
							<Table.Head class="text-right">Context</Table.Head>
							<Table.Head></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each filtered.slice(0, 200) as model (model.id)}
							<Table.Row
								class="cursor-pointer"
								onclick={() => clip.copy(model.id)}
								title="Click to copy: {model.id}"
							>
								<Table.Cell class="w-8">
									<button
										type="button"
										class="text-base leading-none max-md:-m-1.5 max-md:p-2.5 {favs.has(model.id)
											? 'text-amber-500'
											: 'text-muted-foreground/40 hover:text-muted-foreground'}"
										title={favs.has(model.id) ? 'Remove from favorites' : 'Add to favorites'}
										onclick={(e) => favs.toggle(model.id, e)}
									>
										{favs.has(model.id) ? 'Unfav' : 'Fav'}
									</button>
								</Table.Cell>
								<Table.Cell>
									<span class="text-sm text-foreground"
										>{clip.copiedId === model.id ? 'Copied!' : model.id}</span
									>
									{#if model.name}
										<span class="ml-2 text-xs text-muted-foreground">{model.name}</span>
									{/if}
								</Table.Cell>
								<Table.Cell class="text-right text-sm tabular-nums text-muted-foreground">
									{contextLabel(model)}
								</Table.Cell>
								<Table.Cell class="text-right">
									<Button
										size="sm"
										variant={pinnedIds.has(model.id) ? 'default' : 'secondary'}
										class="h-7 px-2 text-[11px]"
										disabled={pinBusy[model.id]}
										title={pinnedIds.has(model.id)
											? "Remove from this page's pinned list"
											: info?.chat_ready ? 'Pin to the chat model list' : 'Pin - recorded here and published for the router'}
										onclick={(e) => togglePin(model, e)}
									>
										{pinBusy[model.id] ? '...' : pinnedIds.has(model.id) ? 'Pinned' : 'Pin'}
									</Button>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			</div>

			{#if filtered.length > 200}
				<p class="text-center text-xs text-muted-foreground">
					Showing 200 of {filtered.length} matches - narrow the search to see more.
				</p>
			{:else if filtered.length === 0}
				<p class="text-center text-xs text-muted-foreground">No models match "{query}".</p>
			{/if}
		{/if}

		<div class="text-muted-foreground flex flex-col gap-1 px-2 text-xs leading-relaxed">
			{#if pinCaveat}
				<p>{pinCaveat}</p>
			{/if}
			{#if pinnedIds.size > 0}
				<p>
					{pinnedIds.size} pinned - held on this page's own list and written to the same
					pinned-models file the four wired providers use.
				</p>
			{/if}
			<p>
				{info?.usage_kind === 'balance'
					? 'The balance above is read live from the vendor; that and the catalogue are the only two figures this API publishes.'
					: 'This API publishes no usage, spend or balance figure at all - hence the note above rather than a number.'}
			</p>
		</div>
	{/if}
</div>
