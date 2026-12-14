#!/usr/bin/env node
/**
 * Permission-mode UI check - does the combobox in the composer really drive
 * the two places the mode lives?
 *
 * The gate itself is browser code with no observable output until a tool call
 * happens, so what is testable end-to-end is the wiring that feeds it:
 *   combobox click -> permissionModeStore.setMode()
 *     -> localStorage (fallback, survives a panel-less server)
 *     -> POST /api/permission-mode (the file the files MCP server reads)
 *
 * If either side silently fails, a user picks "Auto", the UI shows "Auto",
 * and writes still stage - the failure mode this file exists to catch.
 *
 * Run: node --experimental-websocket panel/tests/permission-mode-ui-check.mjs
 */
import { spawn } from 'node:child_process';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const PANEL = process.env.PANEL_URL ?? 'http://127.0.0.1:9011';
const PORT = 9334;
const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;
const MODE_LABELS = ['Manual', 'Accept Edits', 'Auto'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`);
	if (!ok) failures++;
};

async function waitForTarget() {
	for (let i = 0; i < 100; i++) {
		try {
			const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
			const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
			if (page) return page;
		} catch {
			/* not up yet */
		}
		await sleep(150);
	}
	throw new Error('no CDP target');
}

function connect(url) {
	const ws = new WebSocket(url);
	let id = 0;
	const pending = new Map();
	ws.addEventListener('message', (e) => {
		const msg = JSON.parse(e.data);
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
		}
	});
	const ready = new Promise((res, rej) => {
		ws.addEventListener('open', res);
		ws.addEventListener('error', rej);
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const mid = ++id;
			pending.set(mid, { resolve, reject });
			ws.send(JSON.stringify({ id: mid, method, params }));
		});
	return { ready, send, close: () => ws.close() };
}

const evalIn = async (cdp, expression) => {
	const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: true
	});
	if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'eval failed');
	return result.value;
};

/** Opens the mode combobox. Separate from picking: Radix portals the menu,
 *  so the items do not exist in the same tick the trigger is clicked. */
const OPEN_MENU = `(() => {
	const labels = ${JSON.stringify(MODE_LABELS)};
	const trigger = [...document.querySelectorAll('button')].find((b) => labels.includes((b.textContent || '').trim()));
	if (!trigger) return { ok: false, reason: 'no permission-mode combobox found' };
	trigger.click();
	return { ok: true, was: (trigger.textContent || '').trim() };
})()`;

/** Clicks one entry of the already-open menu. */
const pickItem = (label) => `(() => {
	const item = [...document.querySelectorAll('[role="menuitem"], [data-slot="dropdown-menu-item"]')]
		.find((el) => (el.textContent || '').includes(${JSON.stringify(label)}));
	if (!item) {
		return { ok: false, reason: 'no "' + ${JSON.stringify(label)} + '" item; menu had: ' +
			[...document.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent || '').trim().slice(0, 14)).join(' / ') };
	}
	item.click();
	return { ok: true };
})()`;

/** Auto asks for confirmation ("Switch to Auto?") - that dialog is part of the
 *  feature, so the check must accept it the way a user would. */
const CONFIRM_AUTO = `(() => {
	const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Switch to Auto');
	if (!btn) return { ok: false, reason: 'no confirm dialog' };
	btn.click();
	return { ok: true };
})()`;

const STATE = `(() => ({
	label: ([...document.querySelectorAll('button')].find((b) => ${JSON.stringify(MODE_LABELS)}.includes((b.textContent || '').trim())) || {}).textContent?.trim() ?? null,
	stored: localStorage.getItem('llama.permissionMode')
}))()`;

const chrome = spawn(
	CHROME,
	['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', `--remote-debugging-port=${PORT}`,
		`--user-data-dir=/tmp/perm-ui-${Date.now()}`, '--window-size=1512,900', BASE],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' }
);

let cdp;
try {
	const target = await waitForTarget();
	cdp = connect(target.webSocketDebuggerUrl);
	await cdp.ready;
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');

	for (let i = 0; i < 100; i++) {
		if (await evalIn(cdp, `!!document.querySelector('textarea, [contenteditable]')`)) break;
		await sleep(200);
	}

	const before = await evalIn(cdp, STATE);
	console.log(`\nstart: label=${before.label} - localStorage=${before.stored}`);

	for (const [uiLabel, wireValue] of [['Manual', 'manual'], ['Accept Edits', 'accept-edits'], ['Auto', 'auto']]) {
		const current = (await evalIn(cdp, STATE)).label;
		if (current === uiLabel) {
			console.log(`  SKIP  "${uiLabel}" zaten aktif`);
			continue;
		}

		const opened = await evalIn(cdp, OPEN_MENU);
		check(`combobox opened (for ${uiLabel})`, opened.ok, opened.ok ? `current: ${opened.was}` : opened.reason);
		await sleep(400);

		const picked = await evalIn(cdp, pickItem(uiLabel));
		check(`"${uiLabel}" found in the menu and clicked`, picked.ok, picked.ok ? '' : picked.reason);
		await sleep(400);

		if (wireValue === 'auto') {
			const confirmed = await evalIn(cdp, CONFIRM_AUTO);
			check('the Auto confirmation dialog appeared and was accepted', confirmed.ok, confirmed.reason ?? '');
			await sleep(600);
		}

		const after = await evalIn(cdp, STATE);
		check(`UI etiketi "${uiLabel}"`, after.label === uiLabel, String(after.label));
		check(`localStorage = ${wireValue}`, after.stored === wireValue, String(after.stored));

		const remote = await (await fetch(`${PANEL}/api/permission-mode`)).json();
		check(`panel file = ${wireValue}`, remote.mode === wireValue, String(remote.mode));
	}

	// restore whatever the user had
	if (before.stored) {
		await fetch(`${PANEL}/api/permission-mode`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ mode: before.stored })
		});
		console.log(`\n(previous mode restored: ${before.stored})`);
	}
} catch (error) {
	console.error('harness error:', error);
	failures++;
} finally {
	cdp?.close();
	chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
