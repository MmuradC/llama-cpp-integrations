#!/usr/bin/env node
/**
 * Auto-scroll regression check - "it follows, then stops at a random moment".
 *
 * The failure this guards against: scroll anchoring moves scrollTop upward by
 * itself when content ABOVE the viewport changes height (code highlighting,
 * reasoning blocks settling, images decoding). The controller read that as the
 * user dragging the scrollbar up and stopped following - mid-reply, with no
 * input at all. The fix requires the document to be quiet before an upward
 * shift counts as user intent.
 *
 * Both directions are asserted, because a fix that simply never detaches would
 * break "let me scroll up and read":
 *   1. reflow above the viewport  -> keep following
 *   2. real wheel up (trusted CDP input) -> detach (and stay detached)
 *   3. wheel back to the bottom  -> resume following
 *
 * Run: node --experimental-websocket panel/tests/auto-scroll-check.mjs
 */
import { spawn } from 'node:child_process';

const PORT = 9340;
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080/';
const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;
const CONV = 'autoscroll-check-1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (n, ok, d = '') => {
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`);
	if (!ok) failures++;
};

const chrome = spawn(
	CHROME,
	['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', `--remote-debugging-port=${PORT}`,
		`--user-data-dir=/tmp/as-${Date.now()}`, '--window-size=1280,800', BASE],
	{ env: { ...process.env, LD_LIBRARY_PATH: `${LIBDIR}:${process.env.LD_LIBRARY_PATH ?? ''}` }, stdio: 'ignore' }
);

let ws, id = 0;
const pending = new Map();
const send = (m, p = {}) =>
	new Promise((res, rej) => {
		const i = ++id;
		pending.set(i, { res, rej });
		ws.send(JSON.stringify({ id: i, method: m, params: p }));
	});
const ev = async (expression) => {
	const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
	if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
	return r.result.value;
};

const METRICS = `(() => { const d = document.documentElement; return {
	dist: Math.round(d.scrollHeight - d.clientHeight - d.scrollTop),
	top: Math.round(d.scrollTop), h: d.scrollHeight }; })()`;

/** Appends a tall assistant block the way a streamed reply would. */
const APPEND = `(() => {
	const host = [...document.querySelectorAll('.chat-message')].pop()?.parentElement;
	if (!host) return { ok: false };
	const div = document.createElement('div');
	div.className = 'chat-message';
	div.innerHTML = '<div>Stream ' + Date.now() + ': ' + ('line filler '.repeat(120)) + '</div>';
	host.appendChild(div);
	return { ok: true };
})()`;

/** Emulates scroll anchoring itself: the browser moves scrollTop UP by itself
 *  when content above the viewport changes height, with no input event.
 *  Shrinking a message in this headless browser does not always trigger the
 *  anchoring pass, so the shift is applied directly - that IS the signal the
 *  controller misread, and applying it here tests the decision, not Chrome's
 *  anchoring heuristics. */
const anchorShiftUp = (px) => `(() => {
	const d = document.documentElement;
	const before = d.scrollTop;
	d.scrollTop = before - ${px};
	return { moved: Math.round(before - d.scrollTop) };
})()`;

const wheel = (deltaY) =>
	send('Input.dispatchMouseEvent', {
		type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY, pointerType: 'mouse'
	});

try {
	let target;
	for (let i = 0; i < 100; i++) {
		try {
			target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(
				(x) => x.type === 'page' && x.webSocketDebuggerUrl
			);
			if (target) break;
		} catch { /* not up */ }
		await sleep(150);
	}
	ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener('open', r));
	ws.addEventListener('message', (e) => {
		const m = JSON.parse(e.data);
		if (m.id && pending.has(m.id)) {
			const { res, rej } = pending.get(m.id);
			pending.delete(m.id);
			m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
		}
	});
	await send('Runtime.enable');
	await send('Page.enable');

	for (let i = 0; i < 80; i++) {
		if (await ev(`!!document.querySelector('[role="textbox"][aria-label="Type a message..."]')`)) break;
		await sleep(200);
	}

	// seed a long conversation, then open it
	await ev(`(async () => {
		const db = await new Promise((res, rej) => { const r = indexedDB.open('LlamaUi');
			r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
		const tx = db.transaction(['conversations', 'messages'], 'readwrite');
		const long = 'Long test message. '.repeat(35);
		tx.objectStore('conversations').put({ id: '${CONV}', name: 'Auto-scroll', lastModified: Date.now(), currNode: null });
		for (let i = 0; i < 12; i++) {
			tx.objectStore('messages').put({ id: '${CONV}-m' + i, convId: '${CONV}', type: 'text',
				role: i % 2 ? 'assistant' : 'user', content: long, timestamp: Date.now() + i,
				parent: i ? '${CONV}-m' + (i - 1) : null, children: [] });
		}
		await new Promise((r) => { tx.oncomplete = r });
		db.close();
		return 'ok';
	})()`);
	await send('Page.navigate', { url: `${BASE}#/chat/${CONV}` });
	await sleep(3000);
	for (let i = 0; i < 40; i++) {
		if (await ev(`!!document.documentElement && !!document.querySelector('.chat-message')`)) break;
		await sleep(250);
	}
	await sleep(2500);

	const start = await ev(METRICS);
	check('chat opened at the bottom', start.dist <= 10, `dist=${start.dist} h=${start.h}`);

	// 1. an anchoring-style upward shift WHILE content is changing must not
	//    detach following - this is the "stops at a random moment" bug
	await ev(APPEND);                     // content mutates -> not quiet
	await sleep(80);
	const shifted = await ev(anchorShiftUp(200));
	check('simulated scroll up applied', Math.abs(shifted.moved) > 100, `moved=${shifted.moved}px`);
	await sleep(600);
	await ev(APPEND);
	await sleep(700);
	const afterReflow = await ev(METRICS);
	check('content reflow does not break follow mode', afterReflow.dist <= 10, `dist=${afterReflow.dist}`);

	// 2. a real wheel up MUST detach (the designed behaviour)
	for (let i = 0; i < 3; i++) { await wheel(-400); await sleep(120); }
	await sleep(500);
	await ev(APPEND);
	await sleep(700);
	const afterWheelUp = await ev(METRICS);
	check('a real scroll up stops following', afterWheelUp.dist > 100, `dist=${afterWheelUp.dist}`);

	// 3. scrolling back to the bottom resumes following
	for (let i = 0; i < 12; i++) { await wheel(500); await sleep(120); }
	await sleep(600);
	await ev(APPEND);
	await sleep(700);
	const afterWheelDown = await ev(METRICS);
	check('following resumes at the bottom', afterWheelDown.dist <= 10, `dist=${afterWheelDown.dist}`);
} catch (error) {
	console.error('harness error:', error);
	failures++;
} finally {
	ws?.close();
	chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
