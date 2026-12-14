<script lang="ts">
	// Keeps the browser's MCP server list in step with the panel's. The app keeps settings in localStorage and pushes them to llama-server as its own copy, so a server added to ui-config.json never appeared in "MCP Servers" on a browser that had saved settings (the local copy won).
	// This merges the missing entries in and reloads. Only entries the browser lacks are added; local ones are kept; the reload happens at most once per tab session.
	import { browser } from '$app/env';
	import { PANEL_ORIGIN } from '../panel-origin';

	const GUARD_KEY = 'llama-cpp-integrations.mcp-merge.done';

	type ServerEntry = { id?: string; url?: string } & Record<string, unknown>;

	function keyOf(entry: ServerEntry): string {
		return String(entry.id ?? entry.url ?? '');
	}

	async function mergeOnce(): Promise<void> {
		if (!browser || sessionStorage.getItem(GUARD_KEY) === '1') return;

		sessionStorage.setItem(GUARD_KEY, '1');

		try {
			// The panel's file, not /props: llama-server caches ui_settings at
			// startup, so a server added afterwards is missing from that answer.
			const fromPanel = await fetch(`${PANEL_ORIGIN}/api/ui-config`, {
				signal: AbortSignal.timeout(8000)
			})
				.then((res) => (res.ok ? res.json() : null))
				.catch(() => null);
			const props = fromPanel
				? null
				: await fetch('/props', { signal: AbortSignal.timeout(8000) }).then((res) => res.json());
			const serverList: ServerEntry[] = fromPanel?.mcpServers ?? props?.ui_settings?.mcpServers ?? [];

			if (!serverList.length) return;

			const raw = localStorage.getItem('LlamaUi.config');
			const config = raw ? (JSON.parse(raw) as { mcpServers?: ServerEntry[] }) : {};
			const local = Array.isArray(config.mcpServers) ? config.mcpServers : [];
			const known = new Set(local.map(keyOf));
			const missing = serverList.filter((entry) => !known.has(keyOf(entry)));

			if (missing.length === 0) return;

			config.mcpServers = [...local, ...missing];
			localStorage.setItem('LlamaUi.config', JSON.stringify(config));
			console.warn(`[mcp] added ${missing.length} server(s) from the panel:`, missing.map(keyOf));

			location.reload();
		} catch (error) {
			console.warn('[mcp] could not merge the panel server list:', error);
		}
	}

	$effect(() => {
		void mergeOnce();
	});
</script>
