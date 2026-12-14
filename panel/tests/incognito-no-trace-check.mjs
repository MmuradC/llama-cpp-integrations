#!/usr/bin/env node
/**
 * Incognito: does it really leave no trace?
 *
 * The claim used to be true for chat CONTENT only - the conversation and its
 * messages were never written - while two metadata sinks still kept a record
 * of the chat that "leaves nothing behind":
 *   - conversationTabs in localStorage held the incognito conversation id,
 *   - streamResume.<id> held {id, model, timestamp}.
 * Both are guarded now, and this test asserts their absence.
 *
 * Scope note, so this file is not read as more than it proves: it exercises
 * the CREATION flow (start an incognito chat, let it exist, leave it). The
 * stream-resume and tab-list guards it was written alongside only fire during
 * a *streaming* incognito chat, which needs a real model answer; what covers
 * them here is the differential localStorage check - any new key or changed
 * tabs blob during the run fails the suite, so a regression that writes while
 * idle cannot slip through silently.
 *
 * It carries its own NEGATIVE CONTROL: the same flow, without arming
 * incognito, must produce a persisted conversation and tab entry. Without that
 * control a broken probe (or a UI that silently failed to create anything)
 * would "pass" every no-trace assertion while proving nothing.
 *
 * Run: node --experimental-websocket panel/tests/incognito-no-trace-check.mjs
 */
import { spawn } from 'node:child_process';

const PORT = 9342;
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (n, ok, d = '') => {
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`);
	if (!ok) failures++;
};

const chrome = spawn(CHROME, ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
	`--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/inc-${Date.now()}`, '--window-size=1400,900', BASE],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' });

let ws, id = 0;
const pending = new Map();
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (expression) => {
	const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
	if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
	return r.result.value;
};

/** Opens the composer's add-menu and picks "System Message" - the one flow
 *  that creates a conversation without needing a model to answer. */
const CREATE_CHAT = `(async () => {
	const addBtn = [...document.querySelectorAll('button')].find((b) => {
		const hay = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).toLowerCase();
		return hay.includes('add files') || hay.includes('prompts, tools');
	});
	if (!addBtn) return { ok: false, reason: 'no add button' };
	addBtn.click();
	await new Promise((r) => setTimeout(r, 400));
	const item = [...document.querySelectorAll('[role="menuitem"], [data-slot="dropdown-menu-item"]')]
		.find((el) => (el.textContent || '').includes('System Message'));
	if (!item) return { ok: false, reason: 'no System Message item' };
	item.click();
	await new Promise((r) => setTimeout(r, 1800));
	// Success is "the app created a chat", not "the URL moved": a chat made from
	// the start screen is created in memory and may leave the route untouched.
	return { ok: true, hash: location.hash };
})()`;

/** Everything the "no trace" claim covers, as one comparable snapshot.
 *
 * Deliberately id-free: a conversation created here does not change the URL
 * (the chat is created in memory, the route stays where it was), so the test
 * compares the state of every sink before and after instead of chasing an id.
 * That is also the stronger assertion - it covers sinks nobody has thought
 * about yet. */
const SNAPSHOT = `(async () => {
	const db = await new Promise((res, rej) => { const r = indexedDB.open('LlamaUi'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
	const convs = await new Promise((res) => { const r = db.transaction('conversations').objectStore('conversations').getAll(); r.onsuccess = () => res(r.result); });
	const msgs = await new Promise((res) => { const r = db.transaction('messages').objectStore('messages').getAll(); r.onsuccess = () => res(r.result); });
	db.close();
	return {
		conversations: convs.length,
		messages: msgs.length,
		localStorageKeys: Object.keys(localStorage).sort().join(','),
		tabsRaw: localStorage.getItem('conversationTabs') || '',
		streamKeys: Object.keys(localStorage).filter((k) => k.startsWith('streamResume.')).length,
		// the chat the user can see: proves the app really is holding a chat that
		// is not in IndexedDB (otherwise every "no trace" check is vacuous).
		// Rendered messages, not sidebar rows: the sidebar can be collapsed.
		visibleRows: document.querySelectorAll('[data-conversation-row]').length
	};
})()`;


/** The conversation list only renders when the aside is expanded; without this
 *  the "the chat exists on screen" assertion counts zero rows for both runs and
 *  silently proves nothing. */
const EXPAND_SIDEBAR = `(() => {
	const b = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === 'Expand navigation');
	if (!b) return { ok: true, already: true };
	b.click();
	return { ok: true, already: false };
})()`;

const CLICK_INCOGNITO = `(() => {
	const row = [...document.querySelectorAll('button')].find((b) => {
		const hay = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).toLowerCase();
		return hay.includes('incognito');
	});
	if (!row) {
		return { ok: false, reason: 'no incognito row; buttons: ' + [...document.querySelectorAll('button')]
			.map((b) => ((b.getAttribute('aria-label') || b.textContent || '').trim()).slice(0, 22)).filter(Boolean).slice(0, 25).join(' / ') };
	}
	const label = ((row.getAttribute('aria-label') || '') + ' ' + (row.textContent || '')).trim();
	row.click();
	return { ok: true, label };
})()`;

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
	for (let i = 0; i < 80; i++) { if (await ev(`!!document.querySelector('[role="textbox"][aria-label="Type a message..."]')`)) break; await sleep(200); }
	await sleep(1200);
	await ev(EXPAND_SIDEBAR);
	await sleep(800);

	// -- negative control: a NORMAL chat must be persisted --
	console.log('\n-- control: is a normal chat really written --');
	const beforeNormal = await ev(SNAPSHOT);
	const normal = await ev(CREATE_CHAT);
	check('a normal chat could be created', normal.ok, normal.ok ? '' : String(normal.reason));
	const afterNormal = await ev(SNAPSHOT);
	check('a normal chat WAS written to IndexedDB (control)', afterNormal.conversations === beforeNormal.conversations + 1,
		`${beforeNormal.conversations} -> ${afterNormal.conversations}`);
	check('a normal chat is also on screen (control)', afterNormal.visibleRows > beforeNormal.visibleRows,
		`${beforeNormal.visibleRows} -> ${afterNormal.visibleRows}`);

	// -- incognito --
	console.log('\n-- incognito: no trace allowed --');
	const before = await ev(SNAPSHOT);

	const armed = await ev(CLICK_INCOGNITO);
	check('incognito started', armed.ok, armed.ok ? armed.label : armed.reason);
	await sleep(1200);

	const created = await ev(CREATE_CHAT);
	check('an incognito chat could be created', created.ok, created.ok ? '' : String(created.reason));

	const after = await ev(SNAPSHOT);
	check('IndexedDB chat count unchanged', after.conversations === before.conversations,
		`${before.conversations} -> ${after.conversations}`);
	check('IndexedDB message count unchanged', after.messages === before.messages,
		`${before.messages} -> ${after.messages}`);
	check('localStorage key set unchanged', after.localStorageKeys === before.localStorageKeys,
		`${after.localStorageKeys === before.localStorageKeys ? 'same' : after.localStorageKeys}`);
	check('tab list unchanged', after.tabsRaw === before.tabsRaw);
	check('no new stream-resume key', after.streamKeys === before.streamKeys,
		`${before.streamKeys} -> ${after.streamKeys}`);
	// the non-vacuous part: a chat really exists on screen while nothing was stored
	check('the chat is on screen (in memory), not on disk', after.visibleRows > before.visibleRows,
		`visible rows ${before.visibleRows} -> ${after.visibleRows}, DB ${after.conversations}`);

	// -- leaving must not create anything either --
	await ev(CLICK_INCOGNITO);
	await sleep(1400);
	const afterLeave = await ev(SNAPSHOT);
	check('IndexedDB still unchanged after leaving', afterLeave.conversations === before.conversations && afterLeave.messages === before.messages,
		`chats ${afterLeave.conversations}, messages ${afterLeave.messages}`);
	check('localStorage still unchanged after leaving', afterLeave.localStorageKeys === before.localStorageKeys && afterLeave.tabsRaw === before.tabsRaw);
} catch (error) {
	console.error('harness error:', error);
	failures++;
} finally {
	ws?.close();
	chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
