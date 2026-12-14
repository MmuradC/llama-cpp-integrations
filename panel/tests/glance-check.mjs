#!/usr/bin/env node
/**
 * Glance regression check - real browser, real clicks, real assertions.
 *
 * These are the two bugs it exists to keep dead:
 *   1. the peek must stay a peek: its box must leave the chat visible around
 *      it on every viewport (it once covered 94vw x 84vh and read as a page);
 *   2. opening and closing it must never move the URL - a glance that
 *      navigates to #/models has destroyed the chat it was meant to preserve.
 *
 * No Playwright here on purpose: this box has no system browser deps and no
 * sudo, so it drives the Playwright-downloaded chrome-headless-shell over raw
 * CDP with Node's built-in WebSocket + fetch.
 *
 * Usage:  node panel/tests/glance-check.mjs [url]
 *         URLS: passes at 1512x900 (desktop) and 420x900 (phone).
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const PORT = 9333;
const HOME = process.env.HOME;

const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;

// -- tiny CDP client over Node's global WebSocket -----------------------------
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

/** Evaluate an expression in the page and return its value. */
async function evaluate(cdp, expression) {
	const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: true
	});
	if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'eval failed');
	return result.value;
}


// -- the click paths ---------------------------------------------------------
/** Which aside is which: the left bar owns the expand/start logo control, the
 *  right bar does not. Scoping matters - a bare "Models" label matches TWO
 *  different rows in this app, and blurring them is exactly how the first
 *  version of this test missed the right bar's navigating row. */
const ASIDE_SCOPE = `
	const asides = [...document.querySelectorAll('aside')];
	const leftBar = asides.find((a) => a.querySelector('[aria-label="Expand navigation"], [aria-label="Go to start"], [aria-label="Open Sidebar"]'));
	const rightBar = asides.find((a) => a !== leftBar);
`;

const clickRow = (side, label) => `(() => {
${ASIDE_SCOPE}
	const scope = ${JSON.stringify(side)} === 'left' ? leftBar : rightBar;
	if (!scope) return { ok: false, reason: 'no ' + ${JSON.stringify(side)} + ' bar found' };
	const all = [...scope.querySelectorAll('button, a')];
	const byText = (el) => (el.textContent || '').trim() === ${JSON.stringify(label)};
	const byLabel = (el) => el.getAttribute('aria-label') === ${JSON.stringify(label)} || el.getAttribute('title') === ${JSON.stringify(label)};
	const row = all.find((el) => byText(el) || byLabel(el));
	if (!row) return { ok: false, reason: 'no ' + ${JSON.stringify(label)} + ' row in ' + ${JSON.stringify(side)} + ' bar (' + all.length + ' buttons)', visible: all.slice(0, 20).map((el) => (el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim()).slice(0, 22)) };
	row.click();
	return { ok: true, how: byText(row) ? 'text' : 'aria-label', tag: row.tagName, href: row.getAttribute('href') };
})()`;

const EXPAND_SIDEBAR = `(() => {
${ASIDE_SCOPE}
	const btn = [...(leftBar?.querySelectorAll('button, a') ?? [])].find((el) => el.getAttribute('aria-label') === 'Expand navigation');
	if (!btn) return { ok: false, reason: 'no Expand navigation button' };
	btn.click();
	return { ok: true };
})()`;

/** Clicks a row INSIDE the open peek (a page's own drill-down row). */
const clickInPeek = (label) => `(() => {
	const peek = document.querySelector('[role="dialog"][aria-label]');
	if (!peek) return { ok: false, reason: 'no open peek' };
	const all = [...peek.querySelectorAll('button, a')];
	const wanted = ${JSON.stringify(label)};
	const row = all.find((el) => (el.textContent || '').trim() === wanted || el.getAttribute('title') === wanted || el.getAttribute('aria-label') === wanted)
		|| all.find((el) => (el.textContent || '').includes(wanted));
	if (!row) return { ok: false, reason: 'no "' + wanted + '" row in peek', visible: all.slice(0, 15).map((el) => (el.textContent || '').trim().slice(0, 22)) };
	row.click();
	return { ok: true };
})()`;

/** Everything the assertions need, in one round trip. */
const SNAPSHOT = `(() => {
	const peek = document.querySelector('[role="dialog"][aria-label]');
	const rect = peek ? peek.getBoundingClientRect() : null;
	return {
		hash: location.hash,
		hasPeek: !!peek,
		peekLabel: peek?.getAttribute('aria-label') ?? null,
		rect: rect ? { w: Math.round(rect.width), h: Math.round(rect.height) } : null,
		viewport: { w: innerWidth, h: innerHeight },
		hasComposer: !!document.querySelector('[role="textbox"][aria-label="Type a message..."]'),
		navCalls: (window.__navStacks || []).slice(-4)
	};
})()`;

/** Records whoever moves the URL while the test clicks. */
const INSTRUMENT_NAV = `(() => {
	window.__navStacks = [];
	const stamp = (kind) => window.__navStacks.push(kind + ' @ ' + (new Error().stack || '').split('\\n').slice(2, 5).join(' | '));
	const push = history.pushState.bind(history);
	const replace = history.replaceState.bind(history);
	history.pushState = (...a) => { stamp('pushState->' + a[2]); return push(...a); };
	history.replaceState = (...a) => { stamp('replaceState->' + a[2]); return replace(...a); };
	window.addEventListener('hashchange', () => stamp('hashchange->' + location.hash));
	return 'instrumented';
})()`;

// -- run ----------------------------------------------------------------------
const profile = `/tmp/glance-check-${Date.now()}`;
const chrome = spawn(
	CHROME,
	[
		'--no-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		`--remote-debugging-port=${PORT}`,
		`--user-data-dir=${profile}`,
		'--window-size=1512,900',
		BASE
	],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' }
);

let cdp;

async function boot() {
	for (let i = 0; i < 120; i++) {
		const ok = await evaluate(cdp, `!!document.querySelector('aside') && !!document.querySelector('textarea, [contenteditable]')`);
		if (ok) return true;
		await sleep(200);
	}
	return false;
}

/**
 * One open/verify/close pass. `row` is {side, label, expectTitle}; the phone
 * pass additionally checks that the peek is still a peek on a 390px screen.
 */
async function scenario({ name, width, height, expand = false, row, drill = null }) {
	console.log(`\n-- ${name} (${width}x${height}${expand ? ', expanded' : ''}) --`);

	await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
	await cdp.send('Page.navigate', { url: BASE });
	await sleep(1200);
	if (!(await boot())) return check('app boots', false, 'no aside/composer');

	await evaluate(cdp, INSTRUMENT_NAV);
	const before = await evaluate(cdp, SNAPSHOT);

	if (expand) {
		const ex = await evaluate(cdp, EXPAND_SIDEBAR);
		check('sidebar expands', ex.ok, ex.reason ?? '');
		await sleep(400);
	}

	let clicked = await evaluate(cdp, clickRow(row.side, row.label));
	if (!clicked.ok) {
		await evaluate(cdp, EXPAND_SIDEBAR);
		await sleep(400);
		clicked = await evaluate(cdp, clickRow(row.side, row.label));
	}
	check(
		`${row.side}-bar "${row.label}" row clickable`,
		clicked.ok,
		clicked.ok ? `via ${clicked.how} <${clicked.tag}${clicked.href ? ` href=${clicked.href}` : ''}>` : `${clicked.reason}: ${(clicked.visible ?? []).join(' / ')}`
	);

	await sleep(700);
	const opened = await evaluate(cdp, SNAPSHOT);
	check('peek opens', opened.hasPeek, opened.peekLabel ?? 'no [role=dialog]');
	check(`peek titled "${row.expectTitle}"`, opened.peekLabel === row.expectTitle, String(opened.peekLabel));
	check(
		'peek leaves the chat visible (<=92% w, <=80% h)',
		!!opened.rect && opened.rect.w <= opened.viewport.w * 0.92 && opened.rect.h <= opened.viewport.h * 0.8,
		opened.rect ? `${opened.rect.w}x${opened.rect.h} of ${opened.viewport.w}x${opened.viewport.h}` : 'no box'
	);
	check('URL unchanged after opening', opened.hash === before.hash, `${before.hash} -> ${opened.hash}`);

	if (drill) {
		const d = await evaluate(cdp, clickInPeek(drill.label));
		await sleep(600);
		const afterDrill = await evaluate(cdp, SNAPSHOT);
		check(`drill-down to "${drill.label}" swaps the peek`, d.ok && afterDrill.peekLabel === drill.expectTitle, d.ok ? String(afterDrill.peekLabel) : `${d.reason}: ${(d.visible ?? []).join(' / ')}`);
		check('drill-down keeps the URL', afterDrill.hash === before.hash, `${before.hash} -> ${afterDrill.hash}`);
	}

	await evaluate(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
	await sleep(400);
	const closed = await evaluate(cdp, SNAPSHOT);
	check('peek closes on Escape', !closed.hasPeek);
	check('URL unchanged after closing', closed.hash === before.hash, `${before.hash} -> ${closed.hash}`);
	check('chat still there after closing', closed.hasComposer);

	const nav = await evaluate(cdp, `(window.__navStacks || [])`);
	check('nothing navigated during the flow', nav.length === 0, `${nav.length} nav event(s)`);
	if (nav.length) nav.forEach((n) => console.log('      ' + n));
}

try {
	const target = await waitForTarget();
	cdp = connect(target.webSocketDebuggerUrl);
	await cdp.ready;
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');

	await scenario({ name: 'desktop - left bar Models', width: 1512, height: 900, row: { side: 'left', label: 'Models', expectTitle: 'Models' } });
	await scenario({ name: 'desktop - left bar Models, expanded', width: 1512, height: 900, expand: true, row: { side: 'left', label: 'Models', expectTitle: 'Models' } });
	await scenario({ name: 'desktop - left bar MCP', width: 1512, height: 900, row: { side: 'left', label: 'MCP', expectTitle: 'MCP Servers' } });
	// the regression that ate your chat: the right bar's Models row navigated
	await scenario({ name: 'desktop - right bar Models (was navigating)', width: 1512, height: 900, row: { side: 'right', label: 'Model sources', expectTitle: 'Model sources' } });
	await scenario({
		name: 'desktop - right bar Providers + drill-down to OpenCode',
		width: 1512,
		height: 900,
		row: { side: 'right', label: 'Providers', expectTitle: 'Providers' },
		drill: { label: 'OpenCode', expectTitle: 'OpenCode' }
	});
	// Evren and the catalogued providers had no peek entry, so their rows navigated to a full page
	await scenario({
		name: 'desktop - right bar Providers + drill-down to Evren (was a full page)',
		width: 1512,
		height: 900,
		row: { side: 'right', label: 'Providers', expectTitle: 'Providers' },
		drill: { label: 'Evren', expectTitle: 'Evren' }
	});
	await scenario({
		name: 'desktop - right bar Providers + drill-down to Other Models',
		width: 1512,
		height: 900,
		row: { side: 'right', label: 'Providers', expectTitle: 'Providers' },
		drill: { label: 'Other Models', expectTitle: 'Other Models' }
	});
	await scenario({ name: 'phone - right bar Models', width: 390, height: 844, row: { side: 'right', label: 'Model sources', expectTitle: 'Model sources' } });
	await scenario({ name: 'phone - right bar Data', width: 390, height: 844, row: { side: 'right', label: 'Data', expectTitle: 'Data' } });
} catch (error) {
	console.error('\nharness error:', error);
	failures++;
} finally {
	cdp?.close();
	chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
