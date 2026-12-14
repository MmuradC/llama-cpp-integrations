/**
 * Copy text from a click handler.
 * navigator.clipboard exists only in secure contexts, and the panel is often opened over plain HTTP on a tailnet or LAN, so writeText() threw and the button looked dead. Fall back to execCommand with an offscreen textarea, removed afterwards.
 */
export async function copyText(text: string): Promise<void> {
	if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
		try {
			await navigator.clipboard.writeText(text);

			return;
		} catch {
			// Permission denied or the document is not focused; try the legacy path.
		}
	}

	const area = document.createElement('textarea');

	area.value = text;
	area.setAttribute('readonly', '');
	area.style.position = 'fixed';
	area.style.top = '-1000px';
	document.body.appendChild(area);
	area.select();

	try {
		document.execCommand('copy');
	} catch {
		// Nothing else to try; the caller still shows its transient "copied" state.
	} finally {
		area.remove();
	}
}
