<script lang="ts">
	// Memory: the notes the model keeps between chats (memory_save and friends), listed like the skills so a wrong note can be seen, edited or removed. The backend (memory_store.py) owns the files; this reads and writes through /api/memory.
	import { onMount } from 'svelte';
	import { PANEL_ORIGIN } from './panel-origin';

	const API = `${PANEL_ORIGIN}/api/memory`;
	const TYPES = ['user', 'feedback', 'project', 'reference'] as const;

	interface NoteRow {
		bytes: number;
		description: string;
		name: string;
		snippet?: string;
		type: string;
		updated: number;
	}

	interface Draft {
		body: string;
		description: string;
		isNew: boolean;
		name: string;
		type: string;
	}

	let notes = $state<NoteRow[]>([]);
	let error = $state('');
	let loading = $state(false);
	let draft = $state<Draft | null>(null);
	let draftError = $state('');
	let saving = $state(false);

	async function refresh() {
		loading = true;
		error = '';

		try {
			const response = await fetch(API, { signal: AbortSignal.timeout(6000) });
			const data = (await response.json()) as { error?: string; memories?: NoteRow[] };

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			notes = data.memories ?? [];
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			loading = false;
		}
	}

	onMount(refresh);

	function startNew() {
		draftError = '';
		draft = { body: '', description: '', isNew: true, name: '', type: 'user' };
	}

	async function startEdit(name: string) {
		draftError = '';

		try {
			const response = await fetch(`${API}/${encodeURIComponent(name)}`, {
				signal: AbortSignal.timeout(6000)
			});
			const data = (await response.json()) as {
				body?: string;
				description?: string;
				error?: string;
				type?: string;
			};

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			draft = {
				body: data.body ?? '',
				description: data.description ?? '',
				isNew: false,
				name,
				type: data.type ?? 'user'
			};
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		}
	}

	async function save() {
		if (!draft || saving) return;

		saving = true;
		draftError = '';

		try {
			const response = await fetch(API, {
				body: JSON.stringify({
					body: draft.body,
					description: draft.description,
					name: draft.name.trim().toLowerCase(),
					type: draft.type
				}),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST',
				signal: AbortSignal.timeout(8000)
			});
			const data = (await response.json()) as { error?: string };

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			draft = null;
			await refresh();
		} catch (cause) {
			draftError = cause instanceof Error ? cause.message : String(cause);
		} finally {
			saving = false;
		}
	}

	async function forget(note: NoteRow) {
		if (!window.confirm(`Forget the note "${note.name}"?\n\nThe model will no longer see it.`)) {
			return;
		}

		try {
			const response = await fetch(`${API}/${encodeURIComponent(note.name)}`, {
				method: 'DELETE',
				signal: AbortSignal.timeout(8000)
			});
			const data = (await response.json()) as { error?: string };

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			await refresh();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		}
	}
</script>

<section class="flex flex-col gap-1 rounded-xl border border-border/60 p-4" data-testid="settings-memory">
	<h2 class="text-sm font-medium text-foreground">Memory</h2>
	<p class="mb-1 text-xs text-muted-foreground">
		Notes the model keeps between chats. Their names and one line reach every chat; the full text is read when
		it matters. Incognito chats neither read nor write them.
	</p>

	{#if error}
		<p class="text-xs text-destructive" data-testid="memory-error">Could not read the notes: {error}</p>
	{:else if notes.length === 0}
		<p class="text-xs text-muted-foreground" data-testid="memory-empty">
			No notes yet. Ask the model to remember something, or add one here.
		</p>
	{:else}
		<div class="@container">
			<ul class="grid grid-cols-1 gap-2 py-1 @sm:grid-cols-2 @2xl:grid-cols-4" data-testid="memory-list">
				{#each notes as note (note.name)}
					<li class="flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 p-3">
						<code class="truncate text-sm text-foreground" title={note.name}>{note.name}</code>
						<span class="self-start rounded-full border border-border/60 px-1.5 text-[10px] text-muted-foreground">
							{note.type}
						</span>
						<span class="line-clamp-4 text-xs text-muted-foreground" title={note.description}>
							{note.description || 'No description'}
						</span>
						<span class="mt-auto flex items-baseline gap-2 pt-1 text-xs text-muted-foreground">
							<span class="mr-auto">{note.bytes} B</span>
							<button
								class="underline-offset-2 hover:text-foreground hover:underline"
								data-testid="memory-edit"
								onclick={() => startEdit(note.name)}
								type="button"
							>
								Edit
							</button>
							<button
								class="underline-offset-2 hover:text-destructive hover:underline"
								data-testid="memory-forget"
								onclick={() => forget(note)}
								type="button"
							>
								Forget
							</button>
						</span>
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if draft}
		<form
			class="mt-2 flex flex-col gap-2 rounded-lg border border-border/60 p-3"
			data-testid="memory-form"
			{@attach (form: HTMLFormElement) => form.scrollIntoView({ block: 'nearest' })}
			onsubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<label class="flex flex-col gap-1 text-xs text-muted-foreground">
				Name (lowercase letters, digits, - and _)
				<input
					class="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground disabled:opacity-60"
					data-testid="memory-name"
					disabled={!draft.isNew}
					bind:value={draft.name}
					placeholder="user-prefers-short-answers"
				/>
			</label>
			<label class="flex flex-col gap-1 text-xs text-muted-foreground">
				Kind
				<select
					class="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
					data-testid="memory-type"
					bind:value={draft.type}
				>
					{#each TYPES as kind (kind)}
						<option class="bg-background" value={kind}>{kind}</option>
					{/each}
				</select>
			</label>
			<label class="flex flex-col gap-1 text-xs text-muted-foreground">
				One line: what this note is for
				<input
					class="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
					data-testid="memory-description"
					bind:value={draft.description}
					maxlength="300"
				/>
			</label>
			<label class="flex flex-col gap-1 text-xs text-muted-foreground">
				Note
				<textarea
					class="min-h-24 rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs text-foreground"
					data-testid="memory-body"
					bind:value={draft.body}
				></textarea>
			</label>
			{#if draftError}
				<p class="text-xs text-destructive" data-testid="memory-form-error">{draftError}</p>
			{/if}
			<div class="flex gap-3">
				<button
					class="rounded-md bg-foreground px-3 py-1 text-xs text-background disabled:opacity-60"
					data-testid="memory-save"
					disabled={saving}
					type="submit"
				>
					{saving ? 'Saving...' : 'Save'}
				</button>
				<button
					class="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
					onclick={() => (draft = null)}
					type="button"
				>
					Cancel
				</button>
			</div>
		</form>
	{/if}

	<div class="flex gap-4">
		<button
			class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
			data-testid="memory-new"
			disabled={draft !== null}
			onclick={startNew}
			type="button"
		>
			New note
		</button>
		<button
			class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
			data-testid="memory-refresh"
			disabled={loading}
			onclick={refresh}
			type="button"
		>
			{loading ? 'Reading...' : 'Refresh'}
		</button>
	</div>
</section>
