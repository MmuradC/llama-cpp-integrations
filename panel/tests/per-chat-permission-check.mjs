#!/usr/bin/env node
/**
 * Per-chat permission modes - the layer that existed but was unreachable.
 *
 * The store, the panel's own IndexedDB and the incognito exemption were all
 * written; nothing in the app ever called setModeFor(), so every pick wrote the
 * GLOBAL mode and "chat A Manual while chat B is Auto" was impossible. The
 * composer's picker is now scoped to the open chat, and this checks the three
 * things that makes it true:
 *
 *   1. a pick inside a chat writes a per-chat row (panel DB) and NOT the
 *      global mode (localStorage),
 *   2. another chat still shows the global mode - the override is isolated,
 *   3. coming back to the first chat shows its own mode again.
 *
 * Run: node --experimental-websocket panel/tests/per-chat-permission-check.mjs
 */
import { spawn } from 'node:child_process';

const PORT = 9341;
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const PANEL = process.env.PANEL_URL ?? 'http://127.0.0.1:9011';
const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;
const A = 'permchat-a', B = 'permchat-b';
const LABELS = ['Manual', 'Accept Edits', 'Auto'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (n, ok, d = '') => {
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`);
	if (!ok) failures++;
};

const chrome = spawn(CHROME, ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
	`--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/pc-${Date.now()}`, '--window-size=1280,900', BASE],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' });

let ws, id = 0;
const pending = new Map();
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (expression) => {
	const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
	if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
	return r.result.value;
};

const LABEL = `(() => {
	const b = [...document.querySelectorAll('button')].find((x) => ${JSON.stringify(LABELS)}.includes((x.textContent || '').trim()));
	return { label: b ? (b.textContent || '').trim() : null, stored: localStorage.getItem('llama.permissionMode') };
})()`;

const OPEN_MENU = `(() => {
	const t = [...document.querySelectorAll('button')].find((x) => ${JSON.stringify(LABELS)}.includes((x.textContent || '').trim()));
	if (!t) return { ok: false };
	t.click(); return { ok: true };
})()`;

const PICK = (label) => `(() => {
	const item = [...document.querySelectorAll('[role="menuitem"], [data-slot="dropdown-menu-item"]')]
		.find((el) => (el.textContent || '').includes(${JSON.stringify(label)}));
	if (!item) return { ok: false };
	item.click(); return { ok: true };
})()`;

/** Reads the panel's per-chat rows straight out of IndexedDB. */
const CHAT_ROWS = `(async () => {
	const db = await new Promise((res, rej) => { const r = indexedDB.open('LlamaPanelChatState'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
	if (!db.objectStoreNames.contains('permissionModes')) return {};
	const rows = await new Promise((res) => { const r = db.transaction('permissionModes').objectStore('permissionModes').getAll(); r.onsuccess = () => res(r.result); });
	db.close();
	const out = {}; for (const row of rows) out[row.convId] = row.mode; return out;
})()`;

async function openChat(conv) {
	await send('Page.navigate', { url: `${BASE}#/chat/${conv}` });
	await sleep(2200);
	for (let i = 0; i < 40; i++) {
		if (await ev(`!!document.documentElement && !!document.querySelector('[role="textbox"][aria-label="Type a message..."]')`)) break;
		await sleep(250);
	}
	await sleep(1200);
}

try {
	let target;
	for (let i = 0; i < 100; i++) {
		try {
			target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
			if (target) break;
		} catch { /* not up */ }
		await sleep(150);
	}
	ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener('open', r));
	ws.addEventListener('message', (e) => {
		const m = JSON.parse(e.data);
		if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
	});
	await send('Runtime.enable');
	await send('Page.enable');
	for (let i = 0; i < 80; i++) { if (await ev(`!!document.querySelector('[role="textbox"][aria-label="Type a message..."]')`)) break; await sleep(200); }

	// known global baseline
	await fetch(`${PANEL}/api/permission-mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'auto' }) });
	await ev(`localStorage.setItem('llama.permissionMode', 'auto'); 'ok'`);

	// seed two conversations
	await ev(`(async () => {
		const db = await new Promise((res, rej) => { const r = indexedDB.open('LlamaUi'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
		const tx = db.transaction(['conversations', 'messages'], 'readwrite');
		for (const [cid, name] of [['${A}', 'Chat A'], ['${B}', 'Chat B']]) {
			tx.objectStore('conversations').put({ id: cid, name, lastModified: Date.now(), currNode: null });
			tx.objectStore('messages').put({ id: cid + '-m0', convId: cid, type: 'text', role: 'user', content: 'merhaba', timestamp: Date.now(), parent: null, children: [] });
		}
		await new Promise((r) => { tx.oncomplete = r });
		db.close(); return 'ok';
	})()`);

	// -- chat A: pick Manual, scoped to this chat --
	await openChat(A);
	const base = await ev(LABEL);
	check('chat A shows the global mode (Auto)', base.label === 'Auto', String(base.label));

	await ev(OPEN_MENU); await sleep(400);
	await ev(PICK('Manual')); await sleep(900);

	const aLabel = await ev(LABEL);
	check('A sohbetinde etiket Manual', aLabel.label === 'Manual', String(aLabel.label));
	check('global localStorage UNCHANGED (still auto)', aLabel.stored === 'auto', String(aLabel.stored));

	const rows = await ev(CHAT_ROWS);
	check('panel DB has a row for A', rows[A] === 'manual', JSON.stringify(rows));
	check('no row for B', !(B in rows), JSON.stringify(rows));

	const mirrored = await (await fetch(`${PANEL}/api/permission-mode/active`)).json();
	check('active-mode file mirrors the mode of A (for the files server)', mirrored.mode === 'manual', String(mirrored.mode));

	const globalFile = await (await fetch(`${PANEL}/api/permission-mode`)).json();
	check('global preference file NOT overwritten (still auto)', globalFile.mode === 'auto', String(globalFile.mode));

	// -- chat B: still the global mode --
	await openChat(B);
	const bLabel = await ev(LABEL);
	check('chat B still shows the global mode (Auto)', bLabel.label === 'Auto', String(bLabel.label));

	// -- back to A: its own mode persisted --
	await openChat(A);
	const backLabel = await ev(LABEL);
	check('back in A, its own mode returns (Manual)', backLabel.label === 'Manual', String(backLabel.label));

	// restore
	await fetch(`${PANEL}/api/permission-mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'auto' }) });
} catch (error) {
	console.error('harness error:', error);
	failures++;
} finally {
	ws?.close();
	chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
