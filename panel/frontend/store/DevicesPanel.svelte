<script lang="ts">
	// One list of machines: which have the UI open in a browser and which the tools reach over SSH. They are the same machine when the names match, which is also how a chat's device finds its tools.
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { devicesStore, type RemoteDevice, type StoreDevice } from './devices.svelte';
	import { deviceId } from './device';
	import { onMount } from 'svelte';

	const REFRESH_MS = 10_000;

	type Machine = { name: string; browsers: StoreDevice[]; remote: RemoteDevice | null };

	let renaming = $state(false);
	let draft = $state('');
	let adding = $state(false);
	let form = $state({ name: '', ssh: '', folders: '' });
	let message = $state('');
	let busy = $state(false);
	/** the row whose removal waits for a second click */
	let confirming = $state('');

	const machines = $derived.by(() => {
		const byName = new Map<string, Machine>();
		const entry = (name: string): Machine => {
			const known = byName.get(name) ?? { browsers: [], name, remote: null };

			byName.set(name, known);

			return known;
		};

		for (const remote of devicesStore.remote) entry(remote.name).remote = remote;
		for (const browser of devicesStore.devices) entry(browser.name).browsers.push(browser);

		return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	});

	function refresh(): void {
		void devicesStore.refresh();
		void devicesStore.refreshRemote();
	}

	onMount(() => {
		refresh();

		const timer = setInterval(refresh, REFRESH_MS);

		return () => clearInterval(timer);
	});

	function commitRename(): void {
		devicesStore.rename(draft);
		renaming = false;
	}

	function openForm(name = '', remote: RemoteDevice | null = null): void {
		form = { folders: remote?.roots?.join(', ') ?? '', name, ssh: remote?.ssh ?? '' };
		message = '';
		adding = true;
	}

	async function run(work: () => Promise<void>): Promise<void> {
		busy = true;
		message = '';

		try {
			await work();
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		} finally {
			busy = false;
			confirming = '';
		}
	}

	function save(): void {
		void run(async () => {
			const folders = form.folders.split(',').map((folder) => folder.trim()).filter(Boolean);

			message = await devicesStore.saveRemote(form.name.trim(), form.ssh.trim(), folders);
			adding = false;
		});
	}

	function remove(machine: Machine): void {
		if (confirming !== machine.name) {
			confirming = machine.name;

			return;
		}

		void run(async () => {
			if (machine.remote) await devicesStore.removeRemote(machine.name);
			for (const browser of machine.browsers) {
				if (browser.id !== deviceId()) await devicesStore.forget(browser.id);
			}
		});
	}

	function describe(machine: Machine): string {
		const parts: string[] = [];
		const open = machine.browsers.filter((browser) => browser.online);

		if (open.length > 0) {
			const model = open.find((browser) => browser.model)?.model?.split('/').pop();

			parts.push(open.some((browser) => browser.chat) ? 'chat open' : 'UI open');
			if (model) parts.push(model);
		}

		if (machine.remote?.kind === 'local') parts.push('tools: this server');
		else if (machine.remote) parts.push(machine.remote.online ? 'tools: SSH' : 'tools: SSH, offline');
		else parts.push('no tools access');

		return parts.join(' - ');
	}
</script>

<div class="flex flex-col gap-1">
	<div class="flex items-center justify-between gap-2 px-2">
		<h2 class="text-muted-foreground inline-flex h-8 items-center text-xs font-medium">Devices</h2>
		<div class="flex items-center gap-1">
			{#if renaming}
				<input
					class="h-6 w-36 rounded border bg-background px-1.5 text-[11px]"
					bind:value={draft}
					placeholder="device name"
					onkeydown={(event) => event.key === 'Enter' && commitRename()}
				/>
				<Button size="sm" variant="ghost" class="h-6 px-2 text-[11px]" onclick={commitRename}>Save</Button>
			{:else}
				<Button
					size="sm"
					variant="ghost"
					class="h-6 px-2 text-[11px]"
					onclick={() => {
						draft = devicesStore.mine;
						renaming = true;
					}}
				>
					Rename this device
				</Button>
				<Button size="sm" variant="ghost" class="h-6 px-2 text-[11px]" onclick={() => openForm()}>
					Add machine
				</Button>
			{/if}
		</div>
	</div>

	{#if devicesStore.error}
		<span class="text-muted-foreground px-2 text-[11px]">{devicesStore.error}</span>
	{/if}

	{#each machines as machine (machine.name)}
		{@const online = machine.browsers.some((b) => b.online) || (machine.remote?.online ?? false)}
		{@const mine = machine.browsers.some((b) => b.id === deviceId())}
		<div class="hover:bg-muted-foreground/10 flex min-h-9 items-center gap-2 rounded-md px-2 py-1">
			<span
				class="h-2 w-2 shrink-0 rounded-full {online ? 'bg-emerald-500' : 'bg-muted-foreground/40'}"
				title={online ? 'online' : 'offline'}
			></span>
			<span class="min-w-0 flex-1 truncate text-sm">
				{machine.name}
				{#if mine}<span class="text-muted-foreground text-[10px]"> - this device</span>{/if}
			</span>
			<span
				class="text-muted-foreground min-w-0 truncate text-[11px]"
				title={machine.remote?.roots?.join(', ') ?? ''}
			>
				{describe(machine)}
			</span>
			{#if machine.remote?.kind !== 'local'}
				<Button
					size="sm"
					variant="ghost"
					class="h-6 px-2 text-[11px]"
					onclick={() => openForm(machine.name, machine.remote)}
				>
					{machine.remote ? 'Edit' : 'Allow tools'}
				</Button>
				<!-- this browser's own row has nothing to remove unless tools reach it -->
				{#if machine.remote || !mine}
					<Button
						size="sm"
						variant="ghost"
						class="h-6 px-2 text-[11px] {confirming === machine.name ? 'text-destructive' : ''}"
						disabled={busy}
						onclick={() => remove(machine)}
					>
						{confirming === machine.name ? 'Confirm' : 'Remove'}
					</Button>
				{/if}
			{/if}
		</div>
	{/each}

	{#if adding}
		<form
			class="flex flex-col gap-1.5 rounded-md border p-2"
			onsubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<input class="h-7 rounded border bg-background px-2 text-xs" bind:value={form.name}
				placeholder="Name (the same as in the list, e.g. laptop)" required />
			<input class="h-7 rounded border bg-background px-2 text-xs" bind:value={form.ssh}
				placeholder="SSH host: host or user@host (empty = the name)" />
			<input class="h-7 rounded border bg-background px-2 text-xs" bind:value={form.folders}
				placeholder="Folders the tools may use, comma separated: /home/me" required />
			<p class="text-muted-foreground text-[11px]">
				The server must already be able to log in there with an SSH key, without a password.
			</p>
			<div class="flex justify-end gap-1">
				<Button type="button" size="sm" variant="ghost" class="h-6 px-2 text-[11px]" onclick={() => (adding = false)}>
					Cancel
				</Button>
				<Button type="submit" size="sm" class="h-6 px-2 text-[11px]" disabled={busy}>
					{busy ? 'Checking...' : 'Save'}
				</Button>
			</div>
		</form>
	{/if}

	{#if message}
		<span class="text-muted-foreground px-2 text-[11px]">{message}</span>
	{/if}
</div>
