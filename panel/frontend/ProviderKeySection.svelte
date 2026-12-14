<script lang="ts">
import { PANEL_ORIGIN } from './panel-origin';
	// The API key editor for one remote provider, on that provider's own page (not the right bar, which stays a list of links). The key POSTs to disk through the backend and is never echoed back: a status badge plus a submit-once input that clears on save.
	// The provider id matches the backend's SECRET_FILES keys ('opencode' | 'openrouter' | 'nim' | 'zai' plus the nine in providers_other.py) and the file names in ~/.config/mcp-secrets.
	import { Badge } from '@ggml-org/llama-ui/ui/badge';
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { Input } from '@ggml-org/llama-ui/ui/input';

	const SECRETS_BASE = `${PANEL_ORIGIN}/api/secrets`;
	// ?all=1 because /api/secrets answers only for the four wired providers by default (which keeps the "4 of 4 keys" row meaningful); without it the nine would read as unset. The POST below does not carry the query string.
	const SECRETS_STATUS_URL = `${SECRETS_BASE}?all=1`;

	// `label` because a display name is not derivable from the id ("chatgpt" is ChatGPT, "mimo" is MiMo); the page that knows it passes it in.
	let { provider, label = '' }: { provider: string; label?: string } = $props();

	const LABELS: Record<string, string> = {
		opencode: 'OpenCode',
		openrouter: 'OpenRouter',
		nim: 'NVIDIA NIM'
	};

	let set = $state(false);
	let draft = $state('');
	let busy = $state(false);
	let message = $state('');

	async function refreshStatus() {
		try {
			const res = await fetch(SECRETS_STATUS_URL, { signal: AbortSignal.timeout(6000) });
			const status: Record<string, boolean> = await res.json();
			set = Boolean(status[provider]);
		} catch {
			// backend unreachable: show the unset badge and let Save surface
			// the real error if the user still tries
		}
	}

	async function save() {
		const value = draft.trim();
		if (!value) return;

		busy = true;
		message = '';
		try {
			const res = await fetch(`${SECRETS_BASE}/${provider}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ value }),
				signal: AbortSignal.timeout(6000)
			});
			if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);

			draft = '';
			message = 'Saved';
			await refreshStatus();
		} catch (err) {
			message = err instanceof Error ? err.message : 'Failed';
		} finally {
			busy = false;
		}
	}

	refreshStatus();
</script>

<div>
	<h2 class="text-sm font-medium text-foreground">{label || LABELS[provider] || provider} API key</h2>
	<p class="text-sm text-muted-foreground">
		Stored on this machine via the panel backend - the value is never read back to the browser.
	</p>
	<div class="mt-2 flex items-center gap-2">
		{#if set}
			<Badge variant="secondary" class="shrink-0">configured</Badge>
		{:else}
			<Badge variant="outline" class="shrink-0">not set</Badge>
		{/if}
		<Input
			type="password"
			autocomplete="new-password"
			placeholder="sk-..."
			class="max-w-sm"
			bind:value={draft}
			onkeydown={(e) => e.key === 'Enter' && save()}
		/>
		<Button size="sm" variant="secondary" disabled={!draft.trim() || busy} onclick={() => save()}>
			{busy ? '...' : 'Save'}
		</Button>
	</div>
	{#if message}
		<p class="mt-1 text-xs {message === 'Saved' ? 'text-emerald-500' : 'text-destructive'}">
			{message}
		</p>
	{/if}
</div>
