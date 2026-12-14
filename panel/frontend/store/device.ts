/**
 * Who this browser is, for the shared store.
 * The server needs a stable id per device (locks, "which device wrote this", the Devices list) and a human name the user can change in the Devices panel. The default is guessed from the browser.
 */
const ID_KEY = 'llama-cpp-integrations.device.id';
const NAME_KEY = 'llama-cpp-integrations.device.name';

function randomId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));

	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function deviceId(): string {
	let id = localStorage.getItem(ID_KEY);

	if (!id) {
		id = `dev-${randomId()}`;
		localStorage.setItem(ID_KEY, id);
	}

	return id;
}

export function platformLabel(): string {
	const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform;

	return (platform || navigator.platform || 'browser').slice(0, 40);
}

/** "linux-chromium-df12" style default, stable per browser profile. */
export function defaultDeviceName(): string {
	const hint = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform
		|| navigator.platform
		|| 'browser';
	const brand = /Edg\//.test(navigator.userAgent)
		? 'edge'
		: /Firefox\//.test(navigator.userAgent)
			? 'firefox'
			: /Chrome\//.test(navigator.userAgent)
				? 'chrome'
				: 'browser';

	return `${hint.toLowerCase().replace(/\s+/g, '-')}-${brand}-${deviceId().slice(-4)}`;
}

export function deviceName(): string {
	return localStorage.getItem(NAME_KEY) || defaultDeviceName();
}

export function setDeviceName(name: string): void {
	const trimmed = name.trim().slice(0, 60);

	if (trimmed) localStorage.setItem(NAME_KEY, trimmed);
}

/** Which bundle is this tab running? The heartbeat carries the bundle file name, so a stale tab is visible at a glance (AutoReload only helps a tab that already has it). */
export function buildLabel(): string {
	const script = document.querySelector('script[type="module"][src*="_app/immutable/"]') as HTMLScriptElement | null;

	return script?.src.split('/').pop() ?? 'inline';
}
