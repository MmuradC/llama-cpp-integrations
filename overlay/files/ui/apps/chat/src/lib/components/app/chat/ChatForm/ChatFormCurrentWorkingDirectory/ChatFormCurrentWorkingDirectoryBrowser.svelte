<script lang="ts">
	/** A file manager. With no machines configured it browses the folders of the machine the tools run on: click a folder to enter it, then use the one you are in. When the panel knows more machines it adds a machine picker and lists files too; a pick (the current folder or any file) returns the folder and the machine, so directory and device are set together. */
	import { CornerLeftUp, File as FileIcon, Folder, House } from '@lucide/svelte';
	import { BuiltInTool, GlobSearchType } from '#lib/enums/index.ts';
	import { ToolsService } from '#lib/services/tools.service.ts';
	import { conversationsStore } from '#lib/stores/index.ts';
	import type { GlobEntry } from '#lib/types/index.ts';
	import { abbreviateHome, joinPath } from '#lib/utils/index.ts';
	import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';
	import { getChatDevice, getPendingChatDevice } from '@mcp-panel/store/chatDevice';
	import { devicesStore } from '@mcp-panel/store/devices.svelte';

	interface Props {
		/** Where to open: the chat's directory, else the server's home. */
		start: string;
		home: string | null;
		/** The folder to use and, when machines are offered, the machine it is on. */
		onPick: (path: string, device: string | null) => void;
	}

	let { home, onPick, start }: Props = $props();

	/** Machines the panel can list, with their allowed roots; empty means the plain browser. */
	const machines = $derived(devicesStore.remote);
	const hasMachines = $derived(machines.length > 0);

	/** The machine being browsed; null until the chat's own (or the local one) is known. */
	let device = $state<string | null>(null);
	let entries = $state<{ name: string; dir: boolean }[]>([]);
	const chatId = $derived(conversationsStore.activeConversation?.id ?? '');

	void devicesStore.refreshRemote();

	$effect(() => {
		if (!hasMachines || device) return;

		const id = chatId;

		void (async () => {
			const own = id ? await getChatDevice(id) : getPendingChatDevice();
			const fallback = machines.find((machine) => machine.kind === 'local') ?? machines[0];

			// the device chip is where a machine is chosen; without one it is the server
			device = machines.some((machine) => machine.name === own) ? own : (fallback?.name ?? null);
		})();
	});

	const machine = $derived(machines.find((item) => item.name === device) ?? null);
	const roots = $derived(machine?.roots ?? []);

	const LIMIT = 500;

	let chosen = $state<string | null>(null);
	let folders = $state<string[]>([]);
	/** The machine the starting path was written for: the first one opened, nothing after a switch. */
	let startDevice = $state<string | null>(null);

	$effect(() => {
		if (device && startDevice === null) startDevice = device;
	});

	let error = $state<string | null>(null);
	let loading = $state(true);
	let showHidden = $state(false);

	// the starting path may have been written on another machine: use it only where it exists
	const startFits = $derived(
		!hasMachines ||
			(device === startDevice &&
				roots.some((root) => start === root || start.startsWith(`${root.replace(/\/$/, '')}/`)))
	);
	const path = $derived(chosen ?? (startFits ? start : (roots[0] ?? '/')));
	const shown = $derived(folders.filter((name) => showHidden || !name.startsWith('.')));
	const shownFiles = $derived(
		entries.filter((entry) => !entry.dir && (showHidden || !entry.name.startsWith('.')))
	);
	const atTop = $derived(path === '/' || (hasMachines && roots.some((root) => root === path)));
	const parent = $derived(atTop ? null : path.replace(/\/+[^/]+\/*$/, '') || '/');
	const homePath = $derived(hasMachines ? (roots[0] ?? null) : home);

	// With machines, every listing goes through the panel's bridge, which also
	// returns files and refuses anything outside the machine's allowed roots.
	$effect(() => {
		if (!hasMachines || !device) return;

		const dir = path;
		const name = device;
		const abort = new AbortController();

		loading = true;
		error = null;

		void fetch(
			`${PANEL_ORIGIN}/api/remote/list?device=${encodeURIComponent(name)}&path=${encodeURIComponent(dir)}`,
			{ signal: abort.signal }
		)
			.then(async (res) => {
				const data = (await res.json()) as {
					entries?: { name: string; dir: boolean }[];
					error?: string;
				};

				if (abort.signal.aborted) return;
				if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);

				entries = (data.entries ?? []).slice(0, LIMIT);
				folders = entries.filter((entry) => entry.dir).map((entry) => entry.name);
				loading = false;
			})
			.catch((failure) => {
				if (abort.signal.aborted) return;

				entries = [];
				folders = [];
				error = failure instanceof Error ? failure.message : String(failure);
				loading = false;
			});

		return () => abort.abort();
	});

	// Without machines: the old listing of the tool host's folders.
	$effect(() => {
		if (hasMachines) return;

		const dir = path;
		const abort = new AbortController();

		loading = true;
		error = null;

		void ToolsService.executeToolRaw(
			BuiltInTool.SERVER_FILE_GLOB_SEARCH,
			{ include: '*', limit: LIMIT, max_depth: 1, path: dir, type: GlobSearchType.DIR },
			abort.signal
		)
			.then((res) => {
				if (abort.signal.aborted) return;
				if (typeof res.error === 'string') throw new Error(res.error);

				const entries = Array.isArray(res.entries) ? (res.entries as GlobEntry[]) : [];

				folders = entries.map((entry) => entry.path).sort((a, b) => a.localeCompare(b));
				loading = false;
			})
			.catch((failure) => {
				if (abort.signal.aborted) return;

				folders = [];
				error = failure instanceof Error ? failure.message : String(failure);
				loading = false;
			});

		return () => abort.abort();
	});

	const iconButton =
		'hover:bg-accent hover:text-accent-foreground flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md disabled:opacity-30';
</script>

<div class="flex flex-col gap-1 pt-2" data-testid="cwd-browser">
	<div class="flex items-center gap-1">
		<button
			aria-label="Parent folder"
			class={iconButton}
			disabled={!parent}
			onclick={() => (chosen = parent)}
			title="Parent folder"
			type="button"
		>
			<CornerLeftUp class="size-4" />
		</button>
		<button
			aria-label="Home folder"
			class={iconButton}
			disabled={!homePath}
			onclick={() => (chosen = homePath)}
			title="Home folder"
			type="button"
		>
			<House class="size-4" />
		</button>
		<span class="min-w-0 flex-1 truncate font-mono text-caption" data-testid="cwd-browser-path" title={path}>
			{home && !hasMachines ? abbreviateHome(path, home) : path}
		</span>
		<button
			class="bg-primary text-primary-foreground shrink-0 cursor-pointer rounded-md px-2.5 py-1 text-caption"
			data-testid="cwd-browser-use"
			onclick={() => onPick(path, hasMachines ? device : null)}
			type="button"
		>
			{hasMachines && device ? `Use this folder on ${device}` : 'Use this folder'}
		</button>
	</div>

	<div class="max-h-56 overflow-y-auto">
		{#if loading}
			<div class="text-muted-foreground px-2 py-1.5 text-body-sm">Loading...</div>
		{:else if error}
			<div class="text-destructive px-2 py-1.5 text-body-sm">{error}</div>
		{:else if shown.length === 0 && shownFiles.length === 0}
			<div class="text-muted-foreground px-2 py-1.5 text-body-sm">
				{hasMachines ? 'Nothing here' : 'No folders here'}
			</div>
		{:else}
			{#each shown as name (name)}
				<button
					class="hover:bg-accent hover:text-accent-foreground flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-body-sm"
					data-testid="cwd-browser-folder"
					onclick={() => (chosen = joinPath(path, name))}
					type="button"
				>
					<Folder class="text-muted-foreground size-4 shrink-0" />
					<span class="min-w-0 flex-1 truncate font-mono">{name}</span>
				</button>
			{/each}

			{#each shownFiles as file (file.name)}
				<button
					class="text-muted-foreground hover:bg-accent hover:text-accent-foreground flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-body-sm"
					data-testid="cwd-browser-file"
					onclick={() => onPick(path, device)}
					title="Use this file's folder{device ? ` on ${device}` : ''}"
					type="button"
				>
					<FileIcon class="size-4 shrink-0" />
					<span class="min-w-0 flex-1 truncate font-mono">{file.name}</span>
				</button>
			{/each}
		{/if}
	</div>

	<label class="text-muted-foreground flex items-center gap-1.5 px-2 text-caption-sm">
		<input bind:checked={showHidden} type="checkbox" />
		Show hidden
	</label>
</div>
