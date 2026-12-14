/**
 * How fast does a write reach another device?
 *
 * Two profiles open the same app. A seeds a chat, B pulls it, then A writes one
 * more message and we time how long B takes to see it. This is the number the
 * user feels when they say "make it instant" - write-through is 40 ms out, SSE
 * push is immediate, so the whole hop should land well under 2 s.
 *
 * Usage:  node --experimental-websocket panel/tests/store-latency-check.mjs
 */
import { spawn } from 'node:child_process';

const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;
const BASE = 'http://127.0.0.1:8080';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(port) {
	const dir = `/tmp/lat-profile-${port}-${Date.now()}`;
	const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-sandbox', '--disable-gpu', 'about:blank'], { env: { ...process.env, LD_LIBRARY_PATH: LIBDIR }, stdio: 'ignore' });

	let target;
	for (let i = 0; i < 120; i++) {
		try {
			const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
			target = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
			if (target) break;
		} catch {}
		await sleep(150);
	}
	if (!target) throw new Error('no target');

	const ws = new WebSocket(target.webSocketDebuggerUrl);
	let id = 0;
	const pending = new Map();
	ws.addEventListener('message', (e) => {
		const m = JSON.parse(e.data);
		if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
	});
	const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
	await new Promise((r) => ws.addEventListener('open', r));
	const ev = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;

	await send('Runtime.enable');
	await send('Page.enable');
	await send('Page.navigate', { url: BASE });
	await sleep(8000);

	return { ev, kill: () => chrome.kill('SIGKILL') };
}

const SEED = `(async()=>{const db=await new Promise(r=>{const q=indexedDB.open('LlamaUi');q.onsuccess=()=>r(q.result)});
const now=Date.now();const tx=db.transaction(['conversations','messages'],'readwrite');
tx.objectStore('conversations').put({id:'lat-1',name:'Latency probe',lastModified:now,currNode:'lm2',reasoningEffort:''});
tx.objectStore('messages').put({id:'lm1',convId:'lat-1',type:'root',role:'system',content:'',timestamp:now});
tx.objectStore('messages').put({id:'lm2',convId:'lat-1',type:'text',role:'user',content:'hello from A',timestamp:now+1,parent:'lm1',children:[]});
await new Promise(r=>{tx.oncomplete=r});return 'ok';})()`;

const HAS = (mid) => `(async()=>{const db=await new Promise(r=>{const q=indexedDB.open('LlamaUi');q.onsuccess=()=>r(q.result)});
const m=await new Promise(r=>{const q=db.transaction('messages').objectStore('messages').get('${mid}');q.onsuccess=()=>r(q.result)});return !!m;})()`;

const WRITE = `(async()=>{const db=await new Promise(r=>{const q=indexedDB.open('LlamaUi');q.onsuccess=()=>r(q.result)});
const tx=db.transaction('messages','readwrite');
tx.objectStore('messages').put({id:'lm3',convId:'lat-1',type:'text',role:'user',content:'instant?',timestamp:Date.now(),parent:'lm2',children:[]});
await new Promise(r=>{tx.oncomplete=r});return 'ok';})()`;

const A = await launch(9601);
const B = await launch(9602);
const a = await A.ev(SEED);
const pulled = await (async () => { for (let i = 0; i < 60; i++) { if (await B.ev(HAS('lm2'))) return true; await sleep(250); } return false; })();

await A.ev(WRITE);
const t0 = Date.now();
let latency = null;
for (let i = 0; i < 120; i++) { if (await B.ev(HAS('lm3'))) { latency = Date.now() - t0; break; } await sleep(25); }

const passes = [];
const check = (name, ok, detail = '') => { passes.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`); };
check('A yazabildi', a === 'ok');
check('B pulled the chat', pulled);
check('B saw the new message within 2 s', latency !== null && latency < 2000, latency === null ? 'never arrived' : `${latency} ms`);

A.kill(); B.kill();
console.log(passes.every(Boolean) ? 'ALL CHECKS PASSED' : 'FAILURES');
process.exit(passes.every(Boolean) ? 0 : 1);
