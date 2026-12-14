#!/usr/bin/env node
/**
 * Shared-store blind-client check.
 *
 * The store's revision can go BACKWARDS: a reset (or a restore from an older
 * copy) restarts it at zero. A device that kept the old high-water mark then
 * asks for "changes since 1039" and receives an empty delta forever - it looks
 * connected and stays blind, which is exactly the "shared db still isn't
 * shared" report this file exists to keep dead.
 *
 * The test boots a profile with a deliberately impossible rev, then asserts the
 * client notices the backwards step, resyncs from zero and stores a sane rev.
 *
 * Usage:  node --experimental-websocket panel/tests/shared-store-check.mjs
 */
const HOME = process.env.HOME;
const CHROME = `${HOME}/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`;
const LIBDIR = `${HOME}/.local/opt/chromelibs/usr/lib/x86_64-linux-gnu`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/blind-profile-${Date.now()}`, '--no-sandbox', '--disable-gpu', 'about:blank'], { env: { ...process.env, LD_LIBRARY_PATH: LIBDIR }, stdio: 'ignore' });
async function target() { for (let i = 0; i < 120; i++) { try { const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); const p = t.find(x => x.type === 'page' && x.webSocketDebuggerUrl); if (p) return p; } catch {} await sleep(150); } throw new Error('no target'); }
function connect(url) { const ws = new WebSocket(url); let id = 0; const pend = new Map(); ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const { res, rej } = pend.get(m.id); pend.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } }); const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, { res, rej }); ws.send(JSON.stringify({ id: n, method, params })); }); return { ready: new Promise(r => ws.addEventListener('open', r)), send, close: () => ws.close() }; }
async function ev(cdp, expression) { const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'eval'); return result.value; }
const t = await target(); const cdp = connect(t.webSocketDebuggerUrl); await cdp.ready;
await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
// Seed a BLIND rev (bigger than anything the server has) before the app boots.
await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('llama-cpp-integrations.store.rev','999999');` });
await cdp.send('Page.navigate', { url: BASE });
await sleep(9000);
const out = await ev(cdp, `(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('LlamaUi'); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
  const count = await new Promise((res) => { if (!db) return res(-1); const q = db.transaction('conversations').objectStore('conversations').count(); q.onsuccess = () => res(q.result); q.onerror = () => res(-2); });
  return { convs: count, rev: localStorage.getItem('llama-cpp-integrations.store.rev') };
})()`);
console.log('result:', JSON.stringify(out));
console.log(out.convs > 50 ? '  PASS  blind client recovered (chats downloaded)' : '  FAIL  still blind');
console.log(Number(out.rev) < 999999 ? '  PASS  rev pulled back to a sane value' : '  FAIL  rev still 999999');
cdp.close(); chrome.kill('SIGKILL');
process.exit(out.convs > 50 ? 0 : 1);
