// End-to-end check against a RUNNING llama-server + a THROWAWAY panel backend.
//
// The browser maps a.test / b.test to 127.0.0.1 and the panel port 9010 to the
// throwaway panel (PANEL_CONFIG_DIR=<tmp> PANEL_PORT=9099 ALLOW_ORIGINS=http://a.test:8080,http://b.test:8080),
// so the chats written here never reach a real store. Two contexts = two devices.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-two-devices.mjs
//
// It sends a few short prompts to the model the UI has selected.
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Math.random().toString(36).slice(2, 7);
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP b.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1, MAP b.test 127.0.0.1']
});

async function device(host) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${host}] pageerror`, String(e).slice(0, 160)));
  await page.goto(`http://${host}:8080/`, { waitUntil: 'load' });
  await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 });
  return { host, ctx, page };
}

async function idb(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('LlamaUi');
    req.onerror = () => resolve({ error: 'open failed' });
    req.onsuccess = () => {
      const db = req.result;
      const out = { conversations: [], messages: [] };
      const tx = db.transaction(['conversations', 'messages'], 'readonly');
      tx.objectStore('conversations').getAll().onsuccess = (e) => { out.conversations = e.target.result; };
      tx.objectStore('messages').getAll().onsuccess = (e) => { out.messages = e.target.result; };
      tx.oncomplete = () => { db.close(); resolve(out); };
    };
  }));
}

async function send(d, text) {
  const box = d.page.locator('[role="textbox"][aria-label="Type a message..."]');
  await box.click();
  await box.fill(text);
  await box.press('Enter');
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return { ok: true, ms: Date.now() - t0, v }; await sleep(300); }
  return { ok: false, ms: Date.now() - t0 };
}

const lastAssistant = (d) => d.messages.filter((m) => m.role === 'assistant').sort((a, b) => a.timestamp - b.timestamp).at(-1);

const A = await device('a.test');
const B = await device('b.test');
console.log('both devices loaded');

// 1. A creates a chat and gets a reply
await send(A, `Reply with exactly the word: zebra-${RUN}`);
let r = await waitFor(async () => { const d = await idb(A.page); const m = lastAssistant(d); return m && new RegExp('zebra-' + RUN).test(m.content || '') && d; }, 90000);
check('A: reply arrived', r.ok, `${r.ms} ms`);
const chatId = r.ok ? r.v.messages.find((m) => m.role === 'user' && (m.content || '').includes('zebra-' + RUN))?.convId : null;
console.log('chatId', chatId);

// 2. B receives the chat without any action
r = await waitFor(async () => { const d = await idb(B.page); return d.conversations.some((c) => c.id === chatId) && d.messages.filter((m) => m.convId === chatId).length >= 2 && d; }, 40000);
check('B: chat and messages arrived on their own', r.ok, `${r.ms} ms`);

// 3. a longer streamed reply on A must end up IDENTICAL on B (the edit-propagation bug)
await send(A, 'Count from 1 to 40, numbers separated by commas, nothing else.');
r = await waitFor(async () => {
  const d = await idb(A.page); const m = lastAssistant(d);
  return m && /40/.test(m.content || '') && m.content;
}, 90000);
check('A: streamed reply finished', r.ok, r.ok ? `${r.v.length} chars` : '');
const finalA = r.ok ? r.v : null;
await sleep(1500);
r = await waitFor(async () => { const d = await idb(B.page); const m = lastAssistant(d); return m && finalA && m.content === finalA; }, 40000);
check('B: final assistant text equals A\'s (edited row propagated)', r.ok, `${r.ms} ms`);

// 4. B writes, A receives
await B.page.goto(`http://b.test:8080/#/chat/${chatId}`);
await B.page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 30000 });
await sleep(2500);
const takeover = B.page.locator('button:has-text("Take over")');
const sawBanner = await takeover.count() > 0;
check('B: read-only banner shown while A holds the chat', sawBanner);
if (sawBanner) { await takeover.first().click(); await sleep(1500); }
await send(B, `Reply with exactly the word: from-b-${RUN}`);
r = await waitFor(async () => { const d = await idb(A.page); return d.messages.some((m) => m.convId === chatId && m.role === 'assistant' && new RegExp('from-b-' + RUN).test(m.content || '')) && d; }, 90000);
check('A: receives B\'s reply in the SAME chat', r.ok, `${r.ms} ms`);

// 5. message counts agree
await sleep(2500);
const da = await idb(A.page), db = await idb(B.page);
const ca = da.messages.filter((m) => m.convId === chatId).length, cb = db.messages.filter((m) => m.convId === chatId).length;
check('both devices hold the same number of messages', ca === cb && ca > 0, `A=${ca} B=${cb}`);
const ida = new Set(da.messages.map((m) => m.id)), idbs = new Set(db.messages.map((m) => m.id));
check('same message ids on both', [...ida].every((x) => idbs.has(x)) && [...idbs].every((x) => ida.has(x)));
const na = da.conversations.find((c) => c.id === chatId), nb = db.conversations.find((c) => c.id === chatId);
check('conversation record (name, currNode) matches', na && nb && na.currNode === nb.currNode && !!na.name, `A.currNode=${na?.currNode} B.currNode=${nb?.currNode} name=${JSON.stringify(na?.name)}`);

const full = da.messages.filter((m)=>m.convId===chatId && m.role==='assistant').sort((a,b)=>a.timestamp-b.timestamp).map((m)=>[(m.content||'').length,(m.content||'').slice(-30)]);
console.log('assistant lengths/tails:', JSON.stringify(full));
console.log('A messages:', JSON.stringify(da.messages.filter((m)=>m.convId===chatId).sort((a,b)=>a.timestamp-b.timestamp).map((m)=>[m.role,(m.content||'').slice(0,70)])));
await browser.close();
const pass = results.filter(Boolean).length;
console.log(`\n${pass}/${results.length} checks passed`);
process.exit(pass === results.length ? 0 : 1);
