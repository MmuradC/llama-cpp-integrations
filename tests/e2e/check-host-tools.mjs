// End-to-end check of the "folder is on another machine" guard against a RUNNING llama-server
// and a THROWAWAY panel backend (same setup as check-two-devices.mjs; fresh panel per run).
// Its PANEL_STATE_DIR needs a remote-devices.json with the host and one ssh device:
//   {"server": {"local": true, "roots": ["/home"]}, "desktop": {"ssh": "desktop", "roots": ["/home"]}}
// A chat is given a working folder on the ssh device and the model is told to use the shell.
// Approval mode stays manual: a refused call must be answered without any approval card.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome DEVICE=desktop node tests/e2e/check-host-tools.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEVICE = process.env.DEVICE || 'desktop';
const CWD = '/home/nobody/not-on-this-host/';
const PANEL = 'http://127.0.0.1:9099';
let ok = true; const check = (n, v, d = '') => { ok &&= v; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const post = (path, body) => fetch(PANEL + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
const input = '[role="textbox"][aria-label="Type a message..."]';
await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 });
await post('/api/permission-mode', { mode: 'manual' }).catch(() => null);
await page.evaluate(() => localStorage.setItem('llama.permissionMode', 'manual'));
await page.reload(); await page.waitForSelector(input); await sleep(1500);
const idb = () => page.evaluate(() => new Promise((res) => { const q = indexedDB.open('LlamaUi'); q.onsuccess = () => { const db = q.result; const o = {}; const tx = db.transaction(['conversations', 'messages'], 'readonly');
  tx.objectStore('conversations').getAll().onsuccess = (e) => { o.c = e.target.result; }; tx.objectStore('messages').getAll().onsuccess = (e) => { o.m = e.target.result; }; tx.oncomplete = () => { db.close(); res(o); }; }; }));
const send = async (t) => { const b = page.locator(input); await b.click(); await b.fill(t); await b.press('Enter'); };
const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(500); } return null; };

await send('Reply with exactly: ready');
const first = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'assistant' && /ready/i.test(m.content || '') && m.timings) && d; }, 90000);
check('first reply arrived', !!first);
await sleep(3000);
const chatId = first?.c[0]?.id;
await post('/api/store/chat-device', { chat: chatId, device: DEVICE });
await page.evaluate(([id, cwd]) => new Promise((res) => { const q = indexedDB.open('LlamaUi'); q.onsuccess = () => { const db = q.result; const tx = db.transaction('conversations', 'readwrite'); const s = tx.objectStore('conversations');
  s.get(id).onsuccess = (e) => s.put({ ...e.target.result, cwd }); tx.oncomplete = () => { db.close(); res(); }; }; }), [chatId, CWD]);
await page.reload(); await page.waitForSelector(input); await sleep(3000);
const row = (await idb()).c.find((c) => c.id === chatId);
check('the chat has the working folder', row?.cwd === CWD, String(row?.cwd));

await send('Call the exec_shell_command tool once with the command: echo ok . Then report what the tool answered. Call no other tool.');
const result = await waitFor(async () => (await idb()).m.find((m) => m.role === 'tool' && m.convId === chatId), 120000);
check('the tool call was answered without an approval click', !!result);
check('the answer names the machine and the remote tool', !!result && result.content.includes(`"${DEVICE}"`) && result.content.includes('remote_exec'), result?.content?.slice(0, 160).replace(/\n/g, ' '));
check('the shell was not started', !!result && !/\[exit code/.test(result.content));
await sleep(12000);
const after = (await idb()).m.filter((m) => m.convId === chatId && m.role === 'assistant').sort((a, b) => a.timestamp - b.timestamp).at(-1);
console.log('MODEL', (after?.content || '').slice(0, 300).replace(/\n/g, ' '));
console.log('MODEL CALLS', after?.toolCalls?.slice(0, 200) ?? 'none');
if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}.png` });
await browser.close(); process.exit(ok ? 0 : 1);
