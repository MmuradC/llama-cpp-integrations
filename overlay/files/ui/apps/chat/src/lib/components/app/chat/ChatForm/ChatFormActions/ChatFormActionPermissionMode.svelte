<script lang="ts">
	import { ChevronDown, Lock, Pencil, PlayCircle } from '@lucide/svelte';
	import { DialogConfirmation } from '#lib/components/app/index.ts';
	import * as DropdownMenu from '@ggml-org/llama-ui/ui/dropdown-menu';
	import * as Tooltip from '@ggml-org/llama-ui/ui/tooltip';
	import { TOOLTIP_DELAY_DURATION } from '#lib/constants/index.ts';
	import { PERMISSION_MODE_LABELS } from '#lib/constants/agentic.constants.ts';
	import { conversationsStore, permissionModeStore } from '#lib/stores/index.ts';
	import type { PermissionMode } from '#lib/types/agentic.js';
	import type { Component } from 'svelte';

	interface Props {
		/** Show the icon only: the row needs the room for another button. */
		compact?: boolean;
		disabled?: boolean;
	}

	let { compact = false, disabled = false }: Props = $props();

	const MODE_ICONS: Record<PermissionMode, Component> = {
		'accept-edits': Pencil,
		auto: PlayCircle,
		manual: Lock
	};

	const MODE_OPTIONS: PermissionMode[] = ['manual', 'accept-edits', 'auto'];

	/**
	 * The mode this picker shows and sets: the open chat's own mode if it has one, else the global default. The picker used to write only the global mode, so the per-chat layer (panel storage, the gate's getModeFor(), the incognito exemption) was unreachable.
	 * A chat with no entry inherits the global mode, so a pick inside a chat changes only that chat; a pick on the new-chat screen (no conversation) changes the global default.
	 */
	const activeConvId = $derived(conversationsStore.activeConversation?.id ?? null);
	const currentMode = $derived(permissionModeStore.getModeFor(activeConvId));

	const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
		'accept-edits': 'Approve the built-in file edit tools, ask for everything else.',
		auto: 'Run all tools without asking.',
		manual: 'Ask before every tool call.'
	};

	let dropdownOpen = $state(false);

	let confirmOpen = $state(false);
	let pendingMode: PermissionMode | null = null;

	function handleModeClick(newMode: PermissionMode) {
		dropdownOpen = false;

		if (newMode === 'auto' && currentMode !== 'auto') {
			// Auto runs tools without asking, so confirm the switch like Claude's
			// auto-accept dialog does. Cancel keeps the current mode.
			pendingMode = newMode;
			confirmOpen = true;

			return;
		}

		permissionModeStore.setModeFor(activeConvId, newMode);
	}

	function confirmAuto() {
		if (pendingMode) permissionModeStore.setModeFor(activeConvId, pendingMode);

		pendingMode = null;
		confirmOpen = false;
	}

	function cancelAuto() {
		pendingMode = null;
		confirmOpen = false;
	}
</script>

{#snippet Icon(Comp: Component)}
	<Comp class="h-3.5 w-3.5" />
{/snippet}

<DropdownMenu.Root bind:open={dropdownOpen} onOpenChange={(v) => (dropdownOpen = v)}>
	<Tooltip.Root delayDuration={TOOLTIP_DELAY_DURATION} ignoreNonKeyboardFocus>
		<Tooltip.Trigger>
			{#snippet child({ props })}
				<DropdownMenu.Trigger
					{...props}
					class="inline-flex cursor-pointer items-center gap-1.5 rounded-sm bg-background px-1.5 py-1 text-caption shadow-(--elevation-control) transition hover:bg-muted-foreground/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-muted-foreground/15 dark:text-secondary-foreground"
					{disabled}
				>
					{@render Icon(MODE_ICONS[currentMode])}

					<!-- on a narrow phone the icon alone keeps the send button on screen -->
					<span class="truncate font-medium @max-[21rem]:sr-only {compact ? 'sr-only' : ''}">
						{PERMISSION_MODE_LABELS[currentMode]}
					</span>

					<ChevronDown class="h-3 w-3 shrink-0" />
				</DropdownMenu.Trigger>
			{/snippet}
		</Tooltip.Trigger>

		<Tooltip.Content>
			<p>{MODE_DESCRIPTIONS[currentMode]}</p>
		</Tooltip.Content>
	</Tooltip.Root>

	<DropdownMenu.Content align="start" class="w-64">
		<DropdownMenu.Group>
			<DropdownMenu.GroupHeading class="my-1 px-2 text-caption-sm font-semibold text-muted-foreground/70">
				Permission mode
			</DropdownMenu.GroupHeading>

			{#each MODE_OPTIONS as optionMode (optionMode)}
				{@const isCurrent = optionMode === currentMode}

				<DropdownMenu.Item
					class="flex cursor-pointer flex-col items-start gap-0.5 py-1.5 {isCurrent
						? 'bg-muted'
						: ''}"
					onclick={() => handleModeClick(optionMode)}
				>
					<span class="flex w-full items-center gap-2 text-body-sm font-medium">
						{@render Icon(MODE_ICONS[optionMode])}

						{PERMISSION_MODE_LABELS[optionMode]}
					</span>

					<span class="text-caption-sm leading-tight text-muted-foreground">
						{MODE_DESCRIPTIONS[optionMode]}

						{#if isCurrent}
							<span class="ml-1 font-medium">(current)</span>
						{/if}
					</span>
				</DropdownMenu.Item>
			{/each}
		</DropdownMenu.Group>
	</DropdownMenu.Content>
</DropdownMenu.Root>

<DialogConfirmation
	bind:open={confirmOpen}
	title="Switch to Auto?"
	description="Auto lets the model run every tool call without asking - including shell commands. You can switch back at any time."
	confirmText="Switch to Auto"
	onConfirm={confirmAuto}
	onCancel={cancelAuto}
/>
