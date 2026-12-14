// Where the right-bar panel's backend lives. server.py serves it on the same host as the UI, so the origin comes from the page. A hardcoded 127.0.0.1 made a phone call its own loopback.
// The scheme follows the page: an HTTPS page cannot fetch an HTTP origin (mixed content). So an HTTPS UI needs an HTTPS panel origin:
//   tailscale serve --tls-terminated-tcp 9010 tcp://127.0.0.1:9010
// A host whose port 9010 must stay plain HTTP can instead mount the panel under the UI's https port:
//   tailscale serve --bg --https=8444 http://127.0.0.1:8080
//   tailscale serve --bg --https=8444 --set-path=/_panel http://127.0.0.1:9010
// An https page on a non-default port therefore uses <its origin>/_panel. Port 9010 is PANEL_PORT in server.py.
import { installPanelAuth } from './panel-token';

const PANEL_PORT = 9010;

function derivePanelOrigin(): string {
	// location is absent during SSR/prerender of the static build.
	if (typeof location !== 'undefined' && location.hostname) {
		if (location.protocol === 'https:' && location.port) return `${location.origin}/_panel`;

		return `${location.protocol}//${location.hostname}:${PANEL_PORT}`;
	}
	return `http://127.0.0.1:${PANEL_PORT}`;
}

export const PANEL_ORIGIN: string = derivePanelOrigin();

installPanelAuth(PANEL_ORIGIN);

/** Absolute URL for a panel backend path, e.g. panelUrl('/api/dashboard'). */
export function panelUrl(path: string): string {
	return `${PANEL_ORIGIN}${path}`;
}
