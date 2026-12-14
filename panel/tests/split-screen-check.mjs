#!/usr/bin/env node
/**
 * Split screen regression check - real browser, real clicks, real drags.
 *
 * What it keeps dead:
 *   1. the row is opt-in: no column is reserved until /split is picked;
 *   2. every pane is a SECOND DOCUMENT (an iframe carrying its own pane id) -
 *      two ChatScreens in one document would share the singleton chat store
 *      and show the same conversation, which is why this is an iframe at all;
 *   3. panes multiply up to the cap and are individually closable, and closing
 *      one does not remount the others (their ids are in the iframe URL);
 *   4. dragging a boundary moves only the two columns either side of it, and
 *      the layout survives a reload of the outer page;
 *   5. an unsent draft survives the pane: closing asks the document to flush
 *      it to sessionStorage, and reopening restores it into the composer;
 *   6. the embedded document drops the shell's chrome and never nests a split;
 *   7. under the stack breakpoint the columns stack instead of squeezing.
 *
 * No Playwright here on purpose, same as glance-check.mjs: this box has no
 * system browser deps and no sudo, so it drives the Playwright-downloaded
 * chrome-headless-shell over raw CDP with Node's built-in WebSocket + fetch.
 *
 * Usage:  node panel/tests/split-screen-check.mjs [url]
 *         (default http://127.0.0.1:8080/ - any llama-server serving this UI)
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const PORT = 9300 + Math.floor(Math.random() * 400);
const HOME = process.env.HOME;

const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;

import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForTarget(timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
			const targets = await res.json();
			const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
			if (page) return page;
		} catch {
			/* server not up yet */
		}
		await sleep(150);
	}
	throw new Error('no CDP page target appeared');
}

function connect(url) {
	const ws = new WebSocket(url);
	let id = 0;
	const pending = new Map();
	const events = [];

	ws.addEventListener('message', (event) => {
		const msg = JSON.parse(event.data);
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
		} else if (msg.method) {
			events.push(msg);
		}
	});

	const ready = new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve);
		ws.addEventListener('error', reject);
	});

	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const messageId = ++id;
			pending.set(messageId, { resolve, reject });
			ws.send(JSON.stringify({ id: messageId, method, params }));
		});

	return { ready, send, events, close: () => ws.close() };
}

// -- assertions ---------------------------------------------------------------
let failures = 0;
function check(name, ok, detail = '') {
	console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
	if (!ok) failures++;
}

async function evaluate(cdp, expression, contextId) {
	const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: true,
		...(contextId ? { contextId } : {})
	});
	if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'eval failed');
	return result.value;
}

/**
 * Execution context of the frame whose URL carries this pane id. Contexts are
 * recreated on every navigation, so the newest match wins - that is the one
 * the live document is using.
 */
async function paneContext(cdp, paneId) {
	const { frameTree } = await cdp.send('Page.getFrameTree');

	const flat = [];
	const walk = (node) => {
		flat.push(node.frame);
		for (const child of node.childFrames ?? []) walk(child);
	};
	walk(frameTree);

	const frame = flat.find((f) => (f.url ?? '').includes(`panelPane=${paneId}`));
	if (!frame) return null;

	const contexts = cdp.events
		.filter((e) => e.method === 'Runtime.executionContextCreated')
		.map((e) => e.params.context)
		.filter((c) => c.auxData?.frameId === frame.id && c.auxData?.isDefault);

	return contexts.length ? contexts[contexts.length - 1].id : null;
}

/** Everything the assertions read, in one round trip. */
const SNAPSHOT = `(() => {
	const row = document.querySelector('[data-testid="split-row"]');
	const panes = [...document.querySelectorAll('[data-testid="split-pane"]')].map((pane) => ({
		id: pane.getAttribute('data-pane-id'),
		src: pane.querySelector('iframe')?.getAttribute('src') ?? null,
		width: Math.round(pane.getBoundingClientRect().width)
	}));
	const chat = document.querySelector('[data-testid="chat-column"]');
	const layout = localStorage.getItem('llama-cpp-integrations.split.layout');
	return {
		hasRow: !!row,
		rowDirection: row ? getComputedStyle(row).flexDirection : null,
		panes,
		chatWidth: chat ? Math.round(chat.getBoundingClientRect().width) : 0,
		asides: document.querySelectorAll('aside').length,
		layout: layout ? JSON.parse(layout) : null,
		draftKeys: Object.keys(sessionStorage).filter((k) => k.startsWith('llama-cpp-integrations.split.draft.')),
		viewport: innerWidth
	};
})()`;

const TYPE_SPLIT = `(() => {
	const input = document.querySelector('[role="textbox"][aria-label="Type a message..."]');
	if (!input) return { ok: false, reason: 'no composer' };
	input.focus();
	return { ok: true };
})()`;

/** Clicks the /split row once the picker has filtered down to it. */
const CLICK_SPLIT_ROW = `(async () => {
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
		const row = [...document.querySelectorAll('button, [role="option"]')].find((el) =>
			(el.textContent || '').includes('Open another chat pane')
		);
		if (row) {
			row.click();
			return { ok: true };
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	return { ok: false, reason: 'no /split row in the picker' };
})()`;

const closePane = (paneId) => `(() => {
	const pane = document.querySelector('[data-testid="split-pane"][data-pane-id="${paneId}"]');
	const btn = pane?.querySelector('[aria-label="Close split"]');
	if (!btn) return { ok: false, reason: 'no close button for ${paneId}' };
	btn.click();
	return { ok: true };
})()`;

/** Types into a pane's composer and fires the input event the bridge listens
 *  for - the same event a keystroke produces. */
const typeInPane = (text) => `(() => {
	const input = document.querySelector('[role="textbox"][aria-label="Type a message..."]');
	if (!input) return { ok: false, reason: 'no composer in pane' };
	input.focus();
	// the composer is a CodeMirror editor (v1.1.1), not a textarea: type into it
	document.execCommand('insertText', false, ${JSON.stringify(text)});
	return { ok: true, value: input.textContent };
})()`;

const composerValue = `(() => document.querySelector('[role="textbox"][aria-label="Type a message..."]')?.textContent ?? null)()`;

// -- run ----------------------------------------------------------------------
const profile = `/tmp/split-check-${Date.now()}`;
const chrome = spawn(
	CHROME,
	[
		'--no-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		`--remote-debugging-port=${PORT}`,
		`--user-data-dir=${profile}`,
		'--window-size=1440,900',
		BASE
	],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' }
);

let cdp;

async function boot() {
	for (let i = 0; i < 120; i++) {
		const ok = await evaluate(
			cdp,
			`!!document.querySelector('aside') && !!document.querySelector('[role="textbox"][aria-label="Type a message..."]')`
		);
		if (ok) return true;
		await sleep(250);
	}
	return false;
}

async function typeSplit() {
	await evaluate(cdp, TYPE_SPLIT);
	for (const char of '/split') {
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: char });
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp' });
	}
	return evaluate(cdp, CLICK_SPLIT_ROW);
}

/** Opens panes until the row holds exactly `target` of them - a missed
 *  keystroke must not turn the rest of the run into a false failure. */
async function openUntilPanes(target, maxClicks = 5) {
	for (let click = 0; click < maxClicks; click++) {
		await sleep(400);
		const snap = await evaluate(cdp, SNAPSHOT);
		if (snap.panes.length >= target) return snap;
		await typeSplit();
	}
	return evaluate(cdp, SNAPSHOT);
}

async function dragBoundary(boundaryIndex, deltaX) {
	const box = await evaluate(
		cdp,
		`(() => {
			const el = document.querySelectorAll('[role="separator"][aria-label="Resize split"]')[${boundaryIndex}];
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		})()`
	);

	if (!box) return false;

	await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + deltaX, y: box.y, button: 'left' });
	await sleep(120);
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x + deltaX, y: box.y, button: 'left' });
	await sleep(250);

	return true;
}

try {
	const target = await waitForTarget();
	cdp = connect(target.webSocketDebuggerUrl);
	await cdp.ready;
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');

	console.log(`split screen check @ ${BASE}\n`);

	const booted = await boot();
	check('app boots', booted);
	if (!booted) throw new Error('app never booted');

	// 1. opt-in
	let snap = await evaluate(cdp, SNAPSHOT);
	const fullWidth = snap.chatWidth;
	check('no row until asked for', !snap.hasRow, `asides=${snap.asides}`);
	check('chat column is full width', fullWidth > 600, `${fullWidth}px`);

	// 2. one pane
	check('/split command exists in the picker', (await typeSplit()).ok);
	await sleep(2500);
	snap = await evaluate(cdp, SNAPSHOT);
	check('first pane opens', snap.hasRow && snap.panes.length === 1, `${snap.panes.length} pane(s)`);
	check(
		'pane is its own document, with its own id',
		/[?&]panelPane=pane-1/.test(snap.panes[0]?.src ?? ''),
		snap.panes[0]?.src ?? 'null'
	);
	check('row splits side by side', snap.rowDirection === 'row', snap.rowDirection ?? '');
	check('layout persisted', Array.isArray(snap.layout?.widths) && snap.layout.widths.length === 2);
	check(
		'pane has no panel-made header bar',
		(await evaluate(
			cdp,
			`document.querySelectorAll('[data-testid="split-pane"] header, [data-testid="split-pane"] select').length`
		)) === 0
	);

	// ONE tab band above every column, acting on the focused column; the
	// per-column strips are suppressed so there is never a second tab bar.
	const band = await evaluate(
		cdp,
		`(() => {
			const bar = document.querySelector('[data-testid="split-tab-bar"]');
			const row = document.querySelector('[data-testid="split-row"]');
			return {
				bands: document.querySelectorAll('[data-testid="split-tab-bar"]').length,
				barTop: bar ? Math.round(bar.getBoundingClientRect().top) : null,
				rowTop: row ? Math.round(row.getBoundingClientRect().top) : null,
				tabs: bar ? bar.querySelectorAll('button[aria-label="Close tab"]').length : 0,
				stripInColumn: document.querySelectorAll('[data-testid="chat-column"] [data-active-tab]').length,
				target: document.querySelector('[data-testid="split-tab-bar-target"]')?.textContent?.trim() ?? null
			};
		})()`
	);
	check('one tab band, above the columns', band.bands === 1 && band.barTop <= band.rowTop, JSON.stringify(band));
	check('band lists the app\'s tabs', band.tabs >= 1, `${band.tabs} tab(s)`);
	check('no per-column strip beside the band', band.stripInColumn === 0);

	const firstPaneContext = await paneContext(cdp, snap.panes[0].id);
	const paneStrips = firstPaneContext
		? await evaluate(cdp, `document.querySelectorAll('[data-active-tab]').length`, firstPaneContext)
		: -1;
	check('pane draws no strip of its own', paneStrips === 0, String(paneStrips));

	// The band is sticky and full width; a pane's controls sit at its top edge.
	// The first version of this had the band covering them, which made the split
	// impossible to close - so hit-test the point, do not just count elements.
	const hit = await evaluate(
		cdp,
		`(() => {
			const btn = document.querySelector('[data-testid="split-pane"] [aria-label="Close split"]');
			if (!btn) return { ok: false, reason: 'no close button' };
			const r = btn.getBoundingClientRect();
			const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
			return {
				ok: at === btn || btn.contains(at),
				top: Math.round(r.y),
				hitLabel: at?.getAttribute?.('aria-label') ?? at?.getAttribute?.('data-testid') ?? at?.tagName ?? null
			};
		})()`
	);
	check('pane close button is not covered by the tab band', hit.ok, JSON.stringify(hit));

	// The band follows focus: clicking into a pane retargets it.
	const paneBox = await evaluate(
		cdp,
		`(() => {
			const rect = document.querySelector('[data-testid="split-pane"]').getBoundingClientRect();
			return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + 120) };
		})()`
	);
	await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: paneBox.x, y: paneBox.y, button: 'left', clickCount: 1 });
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: paneBox.x, y: paneBox.y, button: 'left', clickCount: 1 });
	await sleep(500);
	const paneTarget = await evaluate(cdp, `document.querySelector('[data-testid="split-tab-bar-target"]')?.textContent?.trim()`);
	check('band retargets to the pane you click into', /pane 1/.test(paneTarget ?? ''), String(paneTarget));

	const chatBox = await evaluate(
		cdp,
		`(() => {
			const rect = document.querySelector('[data-testid="chat-column"]').getBoundingClientRect();
			return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + 200) };
		})()`
	);
	await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: chatBox.x, y: chatBox.y, button: 'left', clickCount: 1 });
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: chatBox.x, y: chatBox.y, button: 'left', clickCount: 1 });
	await sleep(500);
	const mainTarget = await evaluate(cdp, `document.querySelector('[data-testid="split-tab-bar-target"]')?.textContent?.trim()`);
	check('band retargets back to the main column', /main/.test(mainTarget ?? ''), String(mainTarget));

	// Every column is closable, main included - the last one standing becomes
	// the main screen, like closing a browser window.
	check(
		'column close control exists',
		(await evaluate(cdp, `!!document.querySelector('[aria-label="Close this column"]')`))
	);
	await evaluate(cdp, `document.querySelector('[aria-label="Close this column"]').click()`);
	await sleep(900);
	snap = await evaluate(cdp, SNAPSHOT);
	check(
		'closing the main column unwinds the split, last pane into the main screen',
		snap.panes.length === 0 && !snap.hasRow,
		`${snap.panes.length} pane(s)`
	);
	const afterUnwind = await evaluate(
		cdp,
		`(() => ({ composer: !!document.querySelector('[role="textbox"][aria-label="Type a message..."]'), band: document.querySelectorAll('[data-testid="split-tab-bar"]').length }))()`
	);
	check(
		'the main screen survives the unwind',
		afterUnwind.composer && afterUnwind.band === 0,
		JSON.stringify(afterUnwind)
	);
	await sleep(700);

	// 3. more panes, up to the cap
	snap = await openUntilPanes(2);
	check('second pane opens', snap.panes.length === 2, snap.panes.map((p) => p.id).join(', '));
	check(
		'each pane is a distinct document',
		new Set(snap.panes.map((p) => p.src)).size === 2,
		snap.panes.map((p) => p.src).join(' | ')
	);
	check('three columns have widths', snap.layout?.widths.length === 3, JSON.stringify(snap.layout?.widths));

	snap = await openUntilPanes(3);
	check('third pane opens', snap.panes.length === 3, snap.panes.map((p) => p.id).join(', '));

	await typeSplit();
	snap = await openUntilPanes(3);
	const capped = snap;
	check('pane count is capped', capped.panes.length === 3, `${capped.panes.length} pane(s)`);

	// 4. the embedded document keeps its chrome-less shape. Opened here by
	// navigating the same target at it: one page, same assertions, no
	// cross-frame plumbing - and coming back exercises the restore path.
	const childUrl = new URL(capped.panes[0].src, BASE).href;
	await cdp.send('Page.navigate', { url: childUrl });
	await sleep(3000);
	const childShape = await evaluate(
		cdp,
		`(() => ({
			asides: document.querySelectorAll('aside').length,
			row: document.querySelectorAll('[data-testid="split-row"]').length,
			composer: !!document.querySelector('[role="textbox"][aria-label="Type a message..."]')
		}))()`
	);
	check('child document renders', childShape.composer);
	check(
		'child drops sidebar, right bar and nested split',
		childShape.asides === 0 && childShape.row === 0,
		JSON.stringify(childShape)
	);

	await cdp.send('Page.navigate', { url: BASE });
	await sleep(3000);
	await boot();
	await sleep(2000);
	// 5. dragging one boundary leaves the others alone
	const before = await evaluate(cdp, SNAPSHOT);
	const dragged = await dragBoundary(0, -180);
	const after = await evaluate(cdp, SNAPSHOT);
	check('divider is draggable', dragged);
	check(
		'drag moves the boundary without touching the far column',
		after.layout.widths[0] < before.layout.widths[0] &&
			after.layout.widths[1] > before.layout.widths[1] &&
			Math.abs(after.layout.widths[2] - before.layout.widths[2]) < 0.001,
		`${JSON.stringify(before.layout.widths)} -> ${JSON.stringify(after.layout.widths)}`
	);

	// 6. an unsent draft survives the pane
	const victim = after.panes[after.panes.length - 1].id;
	const victimContext = await paneContext(cdp, victim);
	check('pane execution context found', victimContext !== null, String(victimContext));
	if (victimContext !== null) {
		const typed = await evaluate(cdp, typeInPane('unfinished draft'), victimContext);
		check('draft typed into the pane', typed.ok, typed.reason ?? '');
		await sleep(500);
		// The dot is the parent's view of the bridge: it only appears once the
		// pane has posted a state message saying it has an unsent draft.
		const dot = await evaluate(
			cdp,
			`!!document.querySelector('[data-testid="split-pane"][data-pane-id="${victim}"] [aria-label="Unsaved draft in this pane"]')`
		);
		check('pane reports its draft to the parent', dot);
		await sleep(300);
		check('closing a pane flushes its draft', (await evaluate(cdp, closePane(victim))).ok);
		await sleep(900);
		const afterClose = await evaluate(cdp, SNAPSHOT);
		check(
			'pane closed and draft kept',
			afterClose.panes.length === 2 && afterClose.draftKeys.length > 0,
			`${afterClose.panes.length} pane(s), drafts=${afterClose.draftKeys.length}`
		);
		check(
			'surviving panes keep their ids (no remount)',
			afterClose.panes.every((p, i) => p.id === after.panes[i].id),
			afterClose.panes.map((p) => p.id).join(', ')
		);

		// reopening must restore it into the composer
		snap = await openUntilPanes(3);
		const reopened = await evaluate(cdp, SNAPSHOT);
		const restoredId = reopened.panes[reopened.panes.length - 1].id;
		const restoredContext = await paneContext(cdp, restoredId);
		const value = restoredContext ? await evaluate(cdp, composerValue, restoredContext) : null;
		check('reopened pane restores the draft', value === 'unfinished draft', String(value));
	}

	// 7. the layout survives a reload of the outer page
	const beforeReload = await evaluate(cdp, SNAPSHOT);
	await cdp.send('Page.navigate', { url: BASE });
	await sleep(3000);
	await boot();
	await sleep(1200);
	const reloaded = await evaluate(cdp, SNAPSHOT);
	check(
		'panes come back after a reload',
		reloaded.panes.length === beforeReload.panes.length &&
			reloaded.panes.every((p, i) => p.id === beforeReload.panes[i].id),
		`${beforeReload.panes.length} -> ${reloaded.panes.length}`
	);

	// 8. stacked under the breakpoint
	await cdp.send('Emulation.setDeviceMetricsOverride', { width: 850, height: 900, deviceScaleFactor: 1, mobile: false });
	await sleep(600);
	const stacked = await evaluate(cdp, SNAPSHOT);
	check('columns stack on a narrow window', stacked.rowDirection === 'column', stacked.rowDirection ?? '');
	await cdp.send('Emulation.clearDeviceMetricsOverride');
	await sleep(600);
	const unstacked = await evaluate(cdp, SNAPSHOT);
	check('columns sit side by side again', unstacked.rowDirection === 'row', unstacked.rowDirection ?? '');

	// and a focused pane closes only its own column
	const paneOne = await evaluate(
		cdp,
		`(() => {
			const rect = document.querySelector('[data-testid="split-pane"]').getBoundingClientRect();
			return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + 120) };
		})()`
	);
	await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: paneOne.x, y: paneOne.y, button: 'left', clickCount: 1 });
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: paneOne.x, y: paneOne.y, button: 'left', clickCount: 1 });
	await sleep(500);
	await evaluate(cdp, `document.querySelector('[aria-label="Close this column"]').click()`);
	await sleep(900);
	const oneClosed = await evaluate(cdp, SNAPSHOT);
	check(
		'closing a focused pane removes only its column',
		oneClosed.panes.length === 2 && oneClosed.hasRow,
		`${oneClosed.panes.length} pane(s)`
	);

	// 9. /split close clears the row
	await evaluate(cdp, TYPE_SPLIT);
	for (const char of '/split close') {
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: char });
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp' });
	}
	await evaluate(cdp, CLICK_SPLIT_ROW);
	await sleep(900);
	const cleared = await evaluate(cdp, SNAPSHOT);
	check('all panes close', cleared.panes.length === 0 && !cleared.hasRow, `${cleared.panes.length} pane(s)`);
	check('chat column gets the width back', cleared.chatWidth === fullWidth, `${cleared.chatWidth}/${fullWidth}`);
	check(
		'the tab band goes away with the last pane',
		(await evaluate(cdp, `document.querySelectorAll('[data-testid="split-tab-bar"]').length`)) === 0
	);
} catch (error) {
	check('run completed', false, error.message);
} finally {
	chrome.kill('SIGKILL');
}

console.log(`\n${failures === 0 ? 'all checks passed' : failures + ' check(s) failed'}`);
process.exit(failures === 0 ? 0 : 1);
