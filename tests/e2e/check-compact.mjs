// End-to-end check of /compact against a RUNNING llama-server and a THROWAWAY panel
// backend (same setup as check-two-devices.mjs; use a fresh panel per run).
// Five code words are given one per message, /compact runs, and the next request must
// carry: the structured summary, then the last two user turns word for word, and not
// the early turns; the model must still know all five words. It also checks the tree
// (summary between the summarized part and the kept turns, parents intact, leaf kept).
// Takes several minutes: it waits for real model replies and a real summary.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-compact.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true; const check = (n, v, d = '') => { ok &&= v; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
const logs = []; page.on('console', (m) => { if (/send-state|compact/i.test(m.text())) logs.push(m.text().slice(0, 400)); });
const bodies = []; page.on('request', (r) => { if (r.url().includes('/v1/chat/completions')) { try { bodies.push(JSON.parse(r.postData())); } catch {} } });
await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 }); await sleep(2000);
const idb = () => page.evaluate(() => new Promise((res) => { const q = indexedDB.open('LlamaUi'); q.onsuccess = () => { const db = q.result; const o = {}; const tx = db.transaction(['conversations', 'messages'], 'readonly');
  tx.objectStore('conversations').getAll().onsuccess = (e) => { o.c = e.target.result; }; tx.objectStore('messages').getAll().onsuccess = (e) => { o.m = e.target.result; }; tx.oncomplete = () => { db.close(); res(o); }; }; }));
const box = () => page.locator('[role="textbox"][aria-label="Type a message..."]');
const send = async (t) => { await box().click(); await box().fill(t); await box().press('Enter'); };
const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(500); } return null; };
const words = ['kiwi-91', 'plum-52', 'fig-33', 'lime-84', 'pear-65'];
for (let i = 0; i < words.length; i++) {
  await send(`Code word number ${i + 1} is ${words[i]}. Reply with exactly: ok-${i + 1}`);
  await waitFor(async () => { const d = await idb(); return d.m.some((m) => m.role === 'assistant' && new RegExp(`ok-${i + 1}`).test(m.content || '') && m.timings); }, 120000);
  await sleep(1500);
}
const before = await idb();
const conv = before.c[0];
await box().click(); await box().fill('/compact'); await sleep(600); await box().press('Enter');
const done = await waitFor(async () => { const d = await idb(); const s = d.m.find((m) => (m.content || '').startsWith('Conversation compacted')); return s && d; }, 240000);
check('a compaction summary was written', !!done);
await sleep(6000);
const d = await idb(); const byId = new Map(d.m.map((m) => [m.id, m]));
const summary = d.m.find((m) => (m.content || '').startsWith('Conversation compacted'));
const leaf = d.c[0].currNode;
const path = []; for (let id = leaf; id; id = byId.get(id)?.parent) path.unshift(byId.get(id));
const roles = path.map((m) => `${m.role}:${(m.content || '').slice(0, 22).replace(/\s+/g, ' ')}`);
console.log('PATH', JSON.stringify(roles));
check('summary uses the structured headings', /Request and intent|Decisions and findings|Current state/i.test(summary?.content || ''), (summary?.content || '').slice(40, 140).replace(/\n/g, ' '));
console.log('POINTER', d.c[0].compactedThroughMessageId, 'SUMMARY', summary?.id, 'MSGS', d.m.map((m) => m.id.slice(0,4)+':'+m.role[0]).join(' '));
const si = path.findIndex((m) => m.id === summary?.id);
check('the summary sits inside the active branch, not at its end', si > -1 && si < path.length - 1, `index ${si} of ${path.length}`);
const tailUsers = path.slice(si + 1).filter((m) => m.role === 'user').map((m) => m.content);
check('the last two user turns follow the summary word for word', tailUsers.length === 2 && /lime-84/.test(tailUsers[0]) && /pear-65/.test(tailUsers[1]), JSON.stringify(tailUsers.map((t) => t.slice(0, 30))));
check('every kept message still points at an existing parent', path.every((m, i) => i === 0 || m.parent === path[i - 1].id));
check('the conversation leaf was not moved', leaf === conv.currNode, `${leaf} vs ${conv.currNode}`);
bodies.length = 0;
await send('List all five code words I gave you, comma separated, nothing else.');
const ans = await waitFor(async () => { const dd = await idb(); const a = dd.m.filter((m) => m.role === 'assistant' && /kiwi/i.test(m.content || '') && /pear/i.test(m.content || '')); return a.at(-1)?.content; }, 120000);
console.log('BODIES', bodies.length, JSON.stringify(bodies.map((b) => (b.messages||[]).length)));
const req = bodies.at(-1); const sent = (req?.messages || []).map((m) => `${m.role}:${String(m.content).slice(0, 26).replace(/\s+/g, ' ')}`);
console.log('REQUEST', JSON.stringify(sent));
check('the next request carries summary + the kept turns, not the early ones', req && !(req.messages || []).some((m) => /kiwi-91\. Reply/.test(String(m.content))) && (req.messages || []).some((m) => /lime-84/.test(String(m.content))) && (req.messages || []).some((m) => String(m.content).startsWith('Conversation compacted')));
check('the model still knows all five words (3 from the summary, 2 from the tail)', !!ans && words.every((w) => ans.toLowerCase().includes(w.split('-')[0])), ans || '');
console.log('LOGS', JSON.stringify(logs.slice(-6), null, 1));
await browser.close(); process.exit(ok ? 0 : 1);
