<script lang="ts">
	// No UI. Runs the two side effects per-chat permission modes need while the app is open (see ./store.svelte.ts). Rendered by RightBar.svelte outside its expanded/collapsed branch, so it is mounted whether or not the panel is open.
	import { conversationsStore } from '#lib/stores/index.ts';
	import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
	import { permissionModeStore } from '#lib/stores/permission-mode.svelte.ts';
	import { chatPermissionStore } from './store.svelte';

	// Load the per-chat modes and hand the app a place to write changes back to.
	$effect(() => {
		void chatPermissionStore.initialize();
	});

	// Keep the panel's global mode file equal to the active chat's mode: the files MCP server can consult only that, and its tool calls carry no conversation id.
	$effect(() => {
		const convId = conversationsStore.activeConversation?.id ?? null;
		const mode = permissionModeStore.getModeFor(convId);

		void mode;
		void chatPermissionStore.mirrorActiveChat();
	});

	// A pending incognito request belongs to the chat about to start. Opening another chat first must not make it incognito, so drop the request when a real conversation becomes active (the creation path consumes it before that).
	$effect(() => {
		const convId = conversationsStore.activeConversation?.id ?? null;

		if (!convId) return;

		queueMicrotask(() => incognitoChatStore.cancelPending());
	});
</script>
