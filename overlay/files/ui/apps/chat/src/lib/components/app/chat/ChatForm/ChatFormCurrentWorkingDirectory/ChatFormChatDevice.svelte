<script lang="ts">
	/**
	 * "Which machine does this chat's paths belong to?", drawn as a sibling of the working-directory chip: same row, button classes, tooltip, hover-to-clear, popover and keyboard handling.
	 * Replaces panel/frontend/store/DeviceChip.svelte, which injected a fixed-position button with a MutationObserver and could only imitate the app's chip (placement by getBoundingClientRect, metrics copied from getComputedStyle, no keyboard support, no aria).
	 * The value is a label: tools still run on the panel host. It makes the cwd message in the transcript say where the path lives.
	 */
	import { Server, X } from '@lucide/svelte';
	import { buttonVariants } from '@ggml-org/llama-ui/ui/button';
	import { ActionIcon } from '#lib/components/app/actions/index.ts';
	import * as Popover from '@ggml-org/llama-ui/ui/popover';
	import * as Tooltip from '@ggml-org/llama-ui/ui/tooltip';
	import { CHAT_FORM_CONTROL_TEXT_CLASS, DEFAULT_MOBILE_BREAKPOINT } from '#lib/constants/index.ts';
	import { KeyboardKey } from '#lib/enums/index.ts';
	import { conversationsStore } from '#lib/stores/index.ts';
	import {
		getChatDevice,
		getPendingChatDevice,
		onPendingChatDevice,
		setChatDevice,
		setPendingChatDevice,
		takePendingChatDevice
	} from '@mcp-panel/store/chatDevice';
	import { onMount } from 'svelte';
	import { OPEN_DEVICE_PICKER_EVENT } from '@mcp-panel/store/chatDevice';
	import { devicesStore } from '@mcp-panel/store/devices.svelte';

	interface Props {
		class?: string;
		customAnchor?: HTMLElement | null;
		disabled?: boolean;
		/** Lets the host refocus the chat input after the popover closes. */
		onClose?: () => void;
		/** Fired when the chip is clicked so the host can mirror the cwd picker. */
		onOpen?: () => void;
	}

	let {
		class: className = '',
		customAnchor = null,
		disabled = false,
		onClose,
		onOpen
	}: Props = $props();

	const LABEL_UNSET = 'Set the device';

	let open = $state(false);
	let current = $state<string | null>(null);
	let hovered = $state(-1);

	/** Devices as tools targets + as browsers, deduped by name, online first. */
	const options = $derived.by(() => {
		const merged = new Map<string, { name: string; online: boolean; note: string }>();

		for (const remote of devicesStore.remote) {
			merged.set(remote.name, {
				name: remote.name,
				note: remote.kind === 'local' ? 'this panel' : remote.kind,
				online: remote.online
			});
		}

		for (const device of devicesStore.devices) {
			const seen = merged.get(device.name);

			const online = device.online || (seen?.online ?? false);

			// a machine the tools reach is not "offline" because no browser is open on it
			merged.set(device.name, {
				name: device.name,
				note: seen?.note === 'this panel' ? seen.note : online ? 'online' : 'offline',
				online
			});
		}

		return [...merged.values()].sort(
			(a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)
		);
	});

	const chatId = $derived(conversationsStore.activeConversation?.id ?? '');
	/** A conversation this young is the one the new-chat screen's pick was made for. */
	const NEW_CHAT_MS = 15_000;
	const displayLabel = $derived(current ?? LABEL_UNSET);
	const tooltipText = $derived(
		current
			? `Paths in this chat belong to ${current} (tools run where the panel runs)`
			: "Say which machine this chat's paths belong to"
	);

	async function refreshCurrent(): Promise<void> {
		current = chatId ? await getChatDevice(chatId) : getPendingChatDevice();
	}

	// The open conversation can change without this component being recreated
	// (the app reuses the composer between chats), so re-read on every id change.
	$effect(() => {
		void chatId;
		void applyPendingThenRefresh();
	});

	async function applyPendingThenRefresh(): Promise<void> {
		const pending = chatId ? takePendingChatDevice() : null;
		const age = Date.now() - (conversationsStore.activeConversation?.lastModified ?? 0);

		// opening an older chat instead of sending drops the pick
		if (pending && age < NEW_CHAT_MS) await setChatDevice(chatId, pending);

		await refreshCurrent();
	}

	async function choose(name: string | null): Promise<void> {
		open = false;

		// no chat yet: keep the pick and hand it to the chat once it exists
		if (!chatId) {
			setPendingChatDevice(name);
			current = name;

			return;
		}

		await setChatDevice(chatId, name);
		await refreshCurrent();
	}

	// the folder picker can pick the machine of a new chat too
	onMount(() =>
		onPendingChatDevice((device) => {
			if (!chatId) current = device;
		})
	);

	// the + menu opens the picker while no device is set and the chip is hidden
	onMount(() => {
		const openPicker = () => handleOpenChange(true);

		window.addEventListener(OPEN_DEVICE_PICKER_EVENT, openPicker);

		return () => window.removeEventListener(OPEN_DEVICE_PICKER_EVENT, openPicker);
	});

	function clearDevice(event?: MouseEvent): void {
		// Stop the click from bubbling into the chip button and re-opening the
		// picker on top of the now-cleared state (same as the cwd chip).
		event?.stopPropagation();
		event?.preventDefault();
		void choose(null);
	}

	function handleOpenChange(next: boolean): void {
		open = next;
		hovered = -1;

		if (next) {
			onOpen?.();
			void devicesStore.refresh();
			void devicesStore.refreshRemote();
		} else {
			onClose?.();
		}
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.key === KeyboardKey.ARROW_DOWN) {
			if (options.length === 0) return;

			event.preventDefault();
			hovered = hovered < 0 ? 0 : (hovered + 1) % options.length;

			return;
		}

		if (event.key === KeyboardKey.ARROW_UP) {
			if (options.length === 0) return;

			event.preventDefault();
			hovered = hovered <= 0 ? options.length - 1 : hovered - 1;

			return;
		}

		if (event.key === KeyboardKey.ENTER) {
			event.preventDefault();

			if (hovered >= 0 && options[hovered]) {
				void choose(options[hovered].name);
			}

			return;
		}

		if (event.key === KeyboardKey.ESCAPE) {
			event.preventDefault();
			handleOpenChange(false);
		}
	}

	let innerWidth = $state(0);
	const showTooltip = $derived(innerWidth > DEFAULT_MOBILE_BREAKPOINT);
</script>

<!-- always shown, like the working directory beside it: "Set the device" until one is chosen -->
<button
	class={[
		buttonVariants({ class: CHAT_FORM_CONTROL_TEXT_CLASS, size: 'xs', variant: 'ghost' }),
		'min-w-0 justify-self-start',
		className
	]}
	{disabled}
	onclick={() => handleOpenChange(!open)}
	type="button"
>
	<span
		class:text-foreground={current}
		class="text-muted-foreground inline-flex items-center gap-1.5 group"
	>
		<div class="flex min-w-0 items-center gap-1.5 cursor-pointer">
			<Server class="size-icon-sm" />

			{#if showTooltip && tooltipText}
				<Tooltip.Root>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<span {...props} class="max-w-64 truncate">{displayLabel}</span>
						{/snippet}
					</Tooltip.Trigger>

					<Tooltip.Content>
						<p>{tooltipText}</p>
					</Tooltip.Content>
				</Tooltip.Root>
			{:else}
				<span class="max-w-64 truncate">{displayLabel}</span>
			{/if}
		</div>

		{#if current}
			<div
				class="w-0 overflow-hidden opacity-0 transition-[width,opacity] duration-200 ease-out group-hover:w-auto group-hover:opacity-100"
			>
				<ActionIcon
					ariaLabel="Clear device"
					class="!h-4 !w-4 shrink-0 text-muted-foreground hover:text-foreground"
					{disabled}
					icon={X}
					iconSize="h-3 w-3"
					onclick={clearDevice}
					stopPropagationOnClick
					tooltip="Clear device"
				/>
			</div>
		{/if}
	</span>
</button>

<Popover.Root onOpenChange={handleOpenChange} {open}>
	<Popover.Trigger
		aria-hidden="true"
		class="pointer-events-none absolute inset-0 opacity-0"
		tabindex={-1}
	>
		<span class="sr-only">Open device picker</span>
	</Popover.Trigger>

	<Popover.Content
		align="start"
		class="w-[var(--bits-popover-anchor-width)] max-w-none rounded-xl border-border/50 p-0 shadow-(--elevation-raised)"
		{customAnchor}
		onCloseAutoFocus={(event) => event.preventDefault()}
		onOpenAutoFocus={(event) => event.preventDefault()}
		onkeydown={handleKeydown}
		preventScroll={false}
		side="top"
		sideOffset={12}
	>
		<div class="p-2 min-h-22 flex flex-col justify-between">
			<div class="text-muted-foreground px-2 py-1 text-caption-sm">This chat's paths are on</div>

			<div role="listbox" aria-label="Device" class="flex flex-col">
				{#each options as device, index (device.name)}
					<button
						aria-selected={current === device.name}
						class="hover:bg-accent flex cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-caption {current ===
						device.name
							? 'bg-accent/60'
							: ''} {hovered === index ? 'bg-accent' : ''} {device.online ? '' : 'opacity-60'}"
						onclick={() => choose(device.name)}
						onmouseenter={() => (hovered = index)}
						role="option"
						type="button"
					>
						<span class="truncate">{device.name}</span>
						<span class="text-muted-foreground text-caption-sm">{device.note}</span>
					</button>
				{:else}
					<p class="text-muted-foreground px-2 py-1.5 text-caption-sm">No device has reported in yet.</p>
				{/each}
			</div>

			{#if current}
				<button
					class="hover:bg-accent text-muted-foreground mt-1 w-full cursor-pointer rounded-sm px-2 py-1.5 text-left text-caption-sm"
					onclick={() => choose(null)}
					type="button"
				>Clear</button>
			{/if}
		</div>
	</Popover.Content>
</Popover.Root>

<svelte:window bind:innerWidth />
