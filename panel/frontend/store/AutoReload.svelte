<script lang="ts">
	// Keeps open tabs on the latest build without a manual refresh. dist/panel-version.json is rewritten by panel/deploy.sh on every ship, so a changed value means stale code. The poll is cheap (a few bytes, no-store) and skipped while the tab is hidden.
	const POLL_MS = 15_000;

	let version: string | null = null;
	let stopped = false;

	async function read(): Promise<string | null> {
		try {
			const res = await fetch(`/panel-version.json?t=${Date.now()}`, { cache: 'no-store' });

			if (!res.ok) return null;

			return ((await res.json()) as { version?: string }).version ?? null;
		} catch {
			return null;
		}
	}

	$effect(() => {
		const timer = setInterval(async () => {
			if (stopped || document.visibilityState !== 'visible') return;

			const next = await read();

			if (!next || !version || next === version) return;

			stopped = true;

			// let the service worker pick up its new manifest before reloading,
			// otherwise the reload can serve the old precache again
			try {
				const registration = await navigator.serviceWorker?.getRegistration();

				await registration?.update();
			} catch {
				/* no service worker: a plain reload is enough */
			}

			console.warn(`[panel] new build ${next} (was ${version}) - reloading`);
			location.reload();
		}, POLL_MS);

		void (async () => {
			version = await read();
		})();

		return () => clearInterval(timer);
	});
</script>
