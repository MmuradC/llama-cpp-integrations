// End-to-end check of the panel's browser-side tools (memory, ask_user, file undo)
// against a RUNNING llama-server and a THROWAWAY panel backend (same setup as
// check-two-devices.mjs: a.test -> 127.0.0.1, panel port 9010 -> the throwaway panel).
// The model is asked, in plain words, to call each tool; the checks read what the
// tools produced (panel memory API, IndexedDB tool results, the card in the DOM).
// The undo part writes /tmp/undo-e2e-*.txt on the llama-server host and leaves
// backups for those files in ~/.cache/llama-undo.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-client-tools.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Math.random().toString(36).slice(2, 6);
let ok = true; const check = (n, v, d = '') => { ok &&= v; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
const open = async () => { await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 }); await sleep(1500); };
const idb = () => page.evaluate(() => new Promise((res) => { const q = indexedDB.open('LlamaUi'); q.onsuccess = () => { const db = q.result; const o = {}; const tx = db.transaction(['conversations', 'messages'], 'readonly');
  tx.objectStore('conversations').getAll().onsuccess = (e) => { o.c = e.target.result; }; tx.objectStore('messages').getAll().onsuccess = (e) => { o.m = e.target.result; }; tx.oncomplete = () => { db.close(); res(o); }; }; }));
const send = async (t) => { const b = page.locator('[role="textbox"][aria-label="Type a message..."]'); await b.click(); await b.fill(t); await b.press('Enter'); };
const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(500); } return null; };
const panel = (path, init) => page.evaluate(([p, i]) => fetch('http://a.test:9010' + p, i).then((r) => r.json()), [path, init]);

// full permissions so the test does not stop at approval cards
await panel('/api/permission-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'auto' }) }).catch(() => null);
await open();
await page.evaluate(() => localStorage.setItem('llama.permissionMode', 'auto'));
await page.reload(); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]'); await sleep(1500);

// 1. memory_save
const note = `lang-${RUN}`;
await send(`Call the memory_save tool with name "${note}", type "user", description "language preference", body "The user prefers Turkish replies." Then reply with one short sentence.`);
let r = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'tool' && /Saved memory/.test(m.content || '')) && d; }, 120000);
check('memory_save tool ran', !!r);
const listed = await panel('/api/memory');
check('note is in the panel store', (listed.memories || []).some((x) => x.name === note), JSON.stringify((listed.memories || []).map((x) => x.name)));
check('index text is built', (listed.index || '').includes(note));

// 2. a NEW chat sees the note without being told
await sleep(3000);
await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]'); await sleep(2500);
await send('Which language do I prefer for replies? Answer in one sentence from what you already know about me. Do not call any tool.');
r = await waitFor(async () => { const d = await idb(); const conv = d.c.sort((a, b) => b.lastModified - a.lastModified)[0]; const a = d.m.filter((m) => m.convId === conv?.id && m.role === 'assistant' && (m.content || '').trim()); return a.at(-1) && /turk|t\u00fcrk/i.test(a.at(-1).content) && a.at(-1).content; }, 120000);
check('new chat knows the saved preference (memory injected)', !!r, r ? JSON.stringify(r.slice(0, 80)) : '');

// 3. ask_user card
await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]'); await sleep(2000);
await send(`Call the ask_user tool with question "Which colour for ${RUN}?" and options ["Red", "Blue"]. After I answer, reply with exactly: chose-<answer> in lowercase.`);
const card = await waitFor(async () => (await page.locator(`text=Which colour for ${RUN}?`).count()) > 0, 120000);
check('question card appeared', !!card);
if (card) {
  await page.getByRole('button', { name: 'Blue', exact: true }).click();
  r = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'tool' && /The user answered: Blue/.test(m.content || '')) && d; }, 60000);
  check('answer reached the model as a tool result', !!r);
  r = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'assistant' && /chose-blue/i.test(m.content || '')); }, 90000);
  check('model used the answer', !!r);
}

// 4. file backups and restore through the real server tools
const file = `/tmp/undo-e2e-${RUN}.txt`;
await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]'); await sleep(2000);
await send(`Do these steps in order using tools: 1) write_file path "${file}" content "version-one". 2) write_file the same path with content "version-two". 3) file_restore path "${file}". 4) read_file the same path and tell me its exact content in one sentence.`);
r = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'tool' && /restored .* from backup/.test(m.content || '')) && d; }, 180000);
check('file_restore ran', !!r, r ? '' : 'no restore result');
r = await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'assistant' && /version-one/.test(m.content || '')); }, 60000);
check('the model reports the restored content', !!r);

// cleanup of the memory note on the isolated panel (store is throwaway anyway)
await browser.close();
process.exit(ok ? 0 : 1);
