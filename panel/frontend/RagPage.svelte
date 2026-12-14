<script lang="ts">
import { PANEL_ORIGIN } from './panel-origin';
import { panelToken } from './panel-token';
	// Lives outside llama.cpp's source tree (see ../README.md). Reached from the "RAG Editor" button in RightBar.svelte; the route file is ui/apps/chat/src/routes/rag/+page.svelte (same stub pattern as OpenRouterPage).
	// Upload-only: create or pick a collection, drop or pick files, watch them ingest. Browsing a collection is RagCollectionsPage.svelte's job (left sidebar).
	// No @lucide/svelte import: this file is outside ui/apps/chat, where a bare specifier resolves node_modules from its own path (see RightBar.svelte). Plain glyphs instead, like OpenRouterPage.
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { Input } from '@ggml-org/llama-ui/ui/input';
	import { onDestroy, onMount } from 'svelte';
	import RagModelHint from './RagModelHint.svelte';

	const COLLECTIONS_URL = `${PANEL_ORIGIN}/api/rag/collections`;
	const POLL_MS = 2000;

	type RagDocument = {
		doc_id: string;
		filename: string;
		bytes: number;
		status: 'processing' | 'ready' | 'error';
		error: string | null;
		chunk_count: number;
	};

	type RagCollection = {
		id: string;
		name: string;
		description: string;
		chunk_count: number;
		documents: RagDocument[];
	};

	let collections = $state<RagCollection[] | null>(null);
	let loadError = $state('');
	let selectedId = $state('');

	let isCreating = $state(false);
	let newName = $state('');
	let newDescription = $state('');
	let createError = $state('');

	async function loadCollections() {
		try {
			const res = await fetch(COLLECTIONS_URL, { signal: AbortSignal.timeout(10000) });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			collections = await res.json();
			if (!selectedId && collections?.length) selectedId = collections[0].id;
		} catch (err) {
			loadError = err instanceof Error ? err.message : 'Failed to load collections';
		}
	}

	async function createCollection() {
		const name = newName.trim();
		if (!name) return;

		createError = '';
		try {
			const res = await fetch(COLLECTIONS_URL, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, description: newDescription.trim() }),
				signal: AbortSignal.timeout(10000)
			});
			if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);
			const created: RagCollection = await res.json();
			await loadCollections();
			selectedId = created.id;
			isCreating = false;
			newName = '';
			newDescription = '';
		} catch (err) {
			createError = err instanceof Error ? err.message : 'Failed to create collection';
		}
	}

	onMount(() => void loadCollections());

	// Upload/ingestion progress for the current batch, cleared per file when it finishes or fails; the global document list belongs to RagCollectionsPage.
	type UploadRow = {
		filename: string;
		status: 'queued' | 'uploading' | 'processing' | 'ready' | 'error';
		error?: string;
		chunkCount?: number;
		/** share of the file sent so far, 0-100 */
		percent?: number;
	};
	let uploadRows = $state<UploadRow[]>([]);
	let isBusy = $derived(
		uploadRows.some((r) => r.status === 'queued' || r.status === 'uploading' || r.status === 'processing')
	);

	async function pollUntilDone(collectionId: string, filename: string, rowIndex: number) {
		for (;;) {
			await new Promise((r) => setTimeout(r, POLL_MS));
			try {
				const res = await fetch(`${COLLECTIONS_URL}/${collectionId}`, {
					signal: AbortSignal.timeout(8000)
				});
				const collection: RagCollection = await res.json();
				const doc = [...collection.documents].reverse().find((d) => d.filename === filename);
				if (!doc) continue;

				if (doc.status === 'ready') {
					uploadRows[rowIndex] = { filename, status: 'ready', chunkCount: doc.chunk_count };
					return;
				}
				if (doc.status === 'error') {
					uploadRows[rowIndex] = { filename, status: 'error', error: doc.error ?? 'ingestion failed' };
					return;
				}
			} catch {
				// transient poll failure - keep trying, the collection GET is cheap
			}
		}
	}

	// XMLHttpRequest, not fetch: fetch cannot report how much of a large file has been sent, so a book-sized PDF would sit on "uploading" with nothing moving.
	function postFile(url: string, body: FormData, onProgress: (percent: number) => void) {
		return new Promise<{ ok: boolean; statusText: string; json: () => unknown }>((resolve, reject) => {
			const xhr = new XMLHttpRequest();

			xhr.open('POST', url);

			const token = panelToken();

			if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

			xhr.upload.onprogress = (e) => {
				if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
			};
			xhr.onerror = () => reject(new Error('Upload failed (connection lost)'));
			xhr.onload = () =>
				resolve({
					ok: xhr.status >= 200 && xhr.status < 300,
					statusText: xhr.statusText || `HTTP ${xhr.status}`,
					json: () => {
						try {
							return JSON.parse(xhr.responseText);
						} catch {
							return null;
						}
					}
				});
			xhr.send(body);
		});
	}

	async function uploadOne(collectionId: string, file: File, rowIndex: number) {
		uploadRows[rowIndex] = { filename: file.name, status: 'uploading', percent: 0 };

		const body = new FormData();

		body.set('file', file);

		try {
			const res = await postFile(`${COLLECTIONS_URL}/${collectionId}/documents`, body, (percent) => {
				uploadRows[rowIndex] = { filename: file.name, status: 'uploading', percent };
			});

			if (!res.ok) throw new Error((res.json() as { error?: string } | null)?.error ?? res.statusText);

			uploadRows[rowIndex] = { filename: file.name, status: 'processing' };
			await pollUntilDone(collectionId, file.name, rowIndex);
			await loadCollections();
		} catch (err) {
			uploadRows[rowIndex] = {
				filename: file.name,
				status: 'error',
				error: err instanceof Error ? err.message : 'Upload failed'
			};
		}
	}

	async function uploadFiles(files: FileList | File[]) {
		if (!selectedId) return;

		const picked = Array.from(files);
		const first = uploadRows.length;

		// every chosen file shows up at once; they are sent one after another
		uploadRows = [
			...uploadRows,
			...picked.map((file) => ({ filename: file.name, status: 'queued' as const }))
		];

		// sequential, not parallel: the router's single embedding slot
		// serializes these anyway, and it keeps this progress list simple
		for (const [offset, file] of picked.entries()) {
			await uploadOne(selectedId, file, first + offset);
		}
	}

	function handleFilePick(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		if (input.files?.length) void uploadFiles(input.files);
		input.value = '';
	}

	// Nesting-counter drag tracking, as in use-chat-screen-drag-and-drop.svelte.ts (not imported: that hook is chat-coupled and inside ui/apps/chat's $lib, unreachable from here).
	let dragDepth = $state(0);
	let isDragging = $derived(dragDepth > 0);

	function handleDragEnter(e: DragEvent) {
		e.preventDefault();
		dragDepth += 1;
	}
	function handleDragLeave(e: DragEvent) {
		e.preventDefault();
		dragDepth = Math.max(0, dragDepth - 1);
	}
	function handleDragOver(e: DragEvent) {
		e.preventDefault();
	}
	function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragDepth = 0;
		if (e.dataTransfer?.files.length) void uploadFiles(e.dataTransfer.files);
	}

	onDestroy(() => {
		uploadRows = [];
	});
</script>

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16">
	<div>
		<h1 class="text-lg font-medium text-foreground">RAG documents</h1>
		<p class="text-sm text-muted-foreground">
			Upload documents into a collection so rag_query can ground answers in them. Browse or delete
			what's already there from the RAG Collections button in the left sidebar.
		</p>
	</div>

	{#if loadError}
		<Badge variant="destructive">{loadError}</Badge>
		<RagModelHint message={loadError} />
	{/if}

	<div class="flex flex-col gap-2">
		<span class="text-xs font-medium text-muted-foreground">Collection</span>
		<div class="flex items-center gap-2">
			<select
				class="h-9 flex-1 rounded-md border border-input bg-transparent px-3 text-sm"
				bind:value={selectedId}
				disabled={!collections?.length}
			>
				{#if !collections?.length}
					<option value="">No collections yet</option>
				{/if}
				{#each collections ?? [] as c (c.id)}
					<option value={c.id}>{c.name} ({c.chunk_count} chunks)</option>
				{/each}
			</select>
			<Button size="sm" variant="secondary" onclick={() => (isCreating = !isCreating)}>
				+ New collection
			</Button>
		</div>

		{#if isCreating}
			<div class="flex flex-col gap-2 rounded-md border border-border p-3">
				<Input placeholder="Collection name" bind:value={newName} />
				<Input placeholder="Description (optional)" bind:value={newDescription} />
				{#if createError}
					<Badge variant="destructive">{createError}</Badge>
					<RagModelHint message={createError} />
				{/if}
				<div class="flex justify-end gap-2">
					<Button size="sm" variant="ghost" onclick={() => (isCreating = false)}>Cancel</Button>
					<Button size="sm" disabled={!newName.trim()} onclick={createCollection}>Create</Button>
				</div>
			</div>
		{/if}
	</div>

	<div
		class="flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-10 text-center {isDragging
			? 'border-primary bg-primary/5'
			: 'border-border'} {!selectedId ? 'pointer-events-none opacity-50' : ''}"
		ondragenter={handleDragEnter}
		ondragleave={handleDragLeave}
		ondragover={handleDragOver}
		ondrop={handleDrop}
	>
		<p class="text-sm text-muted-foreground">Drag and drop files here, or</p>
		<label class="cursor-pointer">
			<span class="inline-flex h-9 items-center rounded-md bg-secondary px-4 text-sm text-secondary-foreground hover:bg-secondary/80">
				Choose files
			</span>
			<input
				type="file"
				multiple
				class="hidden"
				disabled={!selectedId}
				onchange={handleFilePick}
			/>
		</label>
		<p class="text-xs text-muted-foreground">.txt, .md, .pdf, .docx, .pptx, .xlsx, .html</p>
	</div>

	{#if uploadRows.length > 0}
		<div class="flex flex-col gap-1.5">
			{#each uploadRows as row, index (index)}
				<div class="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm">
					<span class="truncate text-foreground">{row.filename}</span>
					{#if row.status === 'queued'}
						<Badge variant="outline">waiting</Badge>
					{:else if row.status === 'uploading'}
						<Badge variant="secondary">uploading... {row.percent ?? 0}%</Badge>
					{:else if row.status === 'processing'}
						<Badge variant="secondary">processing...</Badge>
					{:else if row.status === 'ready'}
						<Badge variant="outline">ready - {row.chunkCount} chunks</Badge>
					{:else}
						<Badge variant="destructive" title={row.error}>error</Badge>
						<RagModelHint message={row.error} />
					{/if}
				</div>
			{/each}
		</div>
	{/if}

	{#if isBusy}
		<p class="text-center text-xs text-muted-foreground">Working...</p>
	{/if}
</div>
