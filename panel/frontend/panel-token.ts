// The panel token for a browser not on the panel's machine.
// auth_guard.py answers the machine's own browser without a token; any other browser must send `Authorization: Bearer <token>`. The token is in the host's `mcp-secrets/panel-token` (or PANEL_TOKEN).
// Open the UI once as `http://host:8080/#panel-token=<token>`: it is kept in localStorage and the fragment is removed. Otherwise the first refused call asks for it once.

const STORAGE_KEY = 'llama-panel-token';
const FRAGMENT_KEY = 'panel-token';

export function panelToken(): string {
	try {
		return (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY)) || '';
	} catch {
		return '';
	}
}

export function setPanelToken(token: string): void {
	try {
		localStorage.setItem(STORAGE_KEY, token.trim());
	} catch {
		// private mode: the token then lasts until the next reload
	}
}

/** Take `#panel-token=...` from the address, keep it, and hide it. */
function captureFromFragment(): void {
	if (typeof location === 'undefined' || !location.hash) return;

	const params = new URLSearchParams(location.hash.slice(1));
	const token = params.get(FRAGMENT_KEY);

	if (!token) return;

	setPanelToken(token);
	params.delete(FRAGMENT_KEY);

	const rest = params.toString();

	history.replaceState(null, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
}

/** `url` with the token for a stream that cannot set headers (EventSource). */
export function withPanelToken(url: string): string {
	const token = panelToken();

	return token ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url;
}

let asked = false;

/** Make every fetch to the panel carry the token, and ask for it once on a 401. Called by panel-origin.ts, so no call site changes. */
export function installPanelAuth(panelOrigin: string): void {
	if (typeof window === 'undefined' || (window as { __panelAuth?: boolean }).__panelAuth) return;

	(window as { __panelAuth?: boolean }).__panelAuth = true;
	captureFromFragment();

	const original = window.fetch.bind(window);

	const urlOf = (input: RequestInfo | URL): string =>
		typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

	const send = (input: RequestInfo | URL, init: RequestInit | undefined): Promise<Response> => {
		const token = panelToken();

		if (!token) return original(input, init);

		const request = new Request(input, init);

		request.headers.set('Authorization', `Bearer ${token}`);

		return original(request);
	};

	window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		if (!urlOf(input).startsWith(panelOrigin)) return original(input, init);

		// a streamed body cannot be replayed, so keep a copy for the one retry
		const retry = input instanceof Request ? input.clone() : input;
		const response = await send(input, init);

		if (response.status !== 401 || asked) return response;

		asked = true;

		const given = window.prompt('This panel needs its access token (see mcp-secrets/panel-token on the panel host):');

		if (!given?.trim()) return response;

		setPanelToken(given);

		return send(retry, init);
	};
}
