// Test of /_lib/phone-review.js in headless Chromium. See tests/README.md.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const SP = +(process.env.PHONE_PORT || 8965), CP = +(process.env.PHONE_CDP_PORT || 9365);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = c => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
const until = async (fn, ms = 10000, step = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(step); }
  return null;
};
let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && info ? '  [' + info + ']' : ''}`);
  if (!ok) failed++;
};

// the page under test; a test hook runs the code that the parent sends (the frame has no other way in)
const PAGE = `<!doctype html><meta charset="utf-8"><title>Mount review</title>
<h1>Which mount?</h1><p id="t">The clamp must not scratch the surface of the housing.</p>
<fieldset class="choice"><label><input type="radio" name="variant" value="A"> A</label>
<label><input type="radio" name="variant" value="B"> B</label></fieldset>
<label><input type="checkbox" class="toggle" name="damping"> damping</label>
<textarea name="notes"></textarea>
<script>onmessage = e => { if (e.data && e.data.run) { let r; try { r = eval(e.data.run); } catch (x) { r = 'ERR ' + x; } e.source.postMessage({ res: r, id: e.data.id }, '*'); } };</script>
<script src="/_lib/phone-review.js"></script>`;
const parentPage = attrs => `<!doctype html><title>parent</title><iframe id="f" ${attrs} src="/page" style="width:390px;height:700px"></iframe>
<script>window.got = []; window.pend = {}; let n = 0;
onmessage = e => { if (e.data && e.data.type === 'jd-review') got.push(e.data); else if (e.data && 'id' in e.data) pend[e.data.id](e.data.res); };
window.inFrame = code => new Promise(r => { const id = ++n; pend[id] = r; f.contentWindow.postMessage({ run: code, id }, '*'); });</script>`;
const routes = {
  '/page': ['text/html', PAGE],
  '/plain': ['text/html', PAGE],
  '/sandboxed': ['text/html', parentPage('sandbox="allow-scripts allow-forms"')],
  '/same': ['text/html', parentPage('')],
  '/_lib/phone-review.js': ['text/javascript', readFileSync(join(repo, 'just_doc/web/_lib/phone-review.js'))],
};
const server = createServer((q, s) => {
  const r = routes[q.url.split('?')[0]];
  if (!r) { s.writeHead(404).end(); return; }
  s.writeHead(200, { 'content-type': r[0] + '; charset=utf-8' }).end(r[1]);
});

const tmp = mkdtempSync(join(tmpdir(), 'just-doc-phone-'));
const procs = [];
let ws;
try {
  await new Promise(r => server.listen(SP, '127.0.0.1', r));
  const bin = ['chromium', 'google-chrome-stable', 'google-chrome', 'brave'].find(has);
  if (!bin) throw new Error('no chromium/chrome/brave found');
  procs.push(spawn(bin, ['--headless=new', '--disable-gpu', `--user-data-dir=${join(tmp, 'chr')}`,
    `--remote-debugging-port=${CP}`, '--window-size=420,800', 'about:blank'], { stdio: 'ignore' }));
  const tab = await until(async () => (await (await fetch(`http://127.0.0.1:${CP}/json`)).json()).find(x => x.type === 'page'), 15000);
  if (!tab) throw new Error('chromium did not start');
  ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const waiting = {}; const excs = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id && waiting[d.id]) waiting[d.id](d.result || d);
    if (d.method === 'Runtime.exceptionThrown') excs.push(JSON.stringify(d.params.exceptionDetails).slice(0, 300));
  };
  const cmd = (method, params = {}) => new Promise(r => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  const ev = async e => (await cmd('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result?.value;
  const open = async path => { await cmd('Page.navigate', { url: `http://127.0.0.1:${SP}${path}` }); await sleep(600); };
  const inFrame = code => ev(`inFrame(${JSON.stringify(code)})`);

  // 1. framed in a sandbox without allow-same-origin (the just-chat viewer): active
  await open('/sandboxed');
  check('active in a sandboxed frame', !!(await until(() => inFrame(`!!document.querySelector('#jdpr')`))));
  await inFrame(`(() => { const t = document.getElementById('t').firstChild, r = document.createRange(); r.setStart(t, 4); r.setEnd(t, 9);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()`);
  check('selecting text shows the Comment button', !!(await until(() => inFrame(`!document.querySelector('.pr-float').hidden`))));
  await inFrame(`document.querySelector('.pr-float').click(); 1`);
  await inFrame(`(() => { const t = document.querySelector('.pr-sheet textarea'); t.value = 'say clamp is a bolt'; return 1; })()`);
  await inFrame(`[...document.querySelectorAll('.pr-sheet button')].find(b => b.textContent === 'Save').click(); 1`);
  check('the comment is counted in the bar', (await inFrame(`document.querySelector('.pr-bar button').textContent`)) === '1 comment');
  await inFrame(`document.querySelector('.pr-bar button').click(); 1`);
  check('the list shows it', /clamp/.test(await inFrame(`document.querySelector('.pr-sheet').textContent`)));
  await inFrame(`document.querySelector('[value=B]').click(); document.querySelector('[name=damping]').click(); const n = document.querySelector('[name=notes]'); n.value = 'ok'; 1`);
  await inFrame(`document.querySelector('.pr-bar .pr-main').click(); 1`);
  const msg = await until(() => ev(`got[0] || null`));
  check('Hand over posts the message', !!msg && msg.type === 'jd-review' && msg.v === 1 && msg.title === 'Mount review', JSON.stringify(msg));
  const c = msg?.comments?.[0] || {};
  check('the comment has quote, context and text', c.quote === 'clamp' && c.comment === 'say clamp is a bolt' && c.prefix.endsWith('The') && c.suffix.startsWith('must not'), JSON.stringify(c));
  check('the answers follow the rules of just-doc', JSON.stringify(msg?.answers) === JSON.stringify({ variant: 'B', damping: true, notes: 'ok' }), JSON.stringify(msg?.answers));

  // 2. nothing done: an empty review
  await open('/sandboxed');
  await until(() => inFrame(`!!document.querySelector('#jdpr')`));
  await inFrame(`document.querySelector('.pr-bar .pr-main').click(); 1`);
  const none = await until(() => ev(`got[0] || null`));
  check('an empty review: no comments, radio null, toggle false', !!none && none.comments.length === 0 && none.answers.variant === null && none.answers.damping === false, JSON.stringify(none));

  // 3. not framed, and framed in the same site (the just-doc window): inactive
  await open('/plain');
  check('inactive in a page of its own', (await ev(`!document.querySelector('#jdpr')`)) === true);
  await open('/same');
  check('inactive in a frame of the same site', (await inFrame(`!document.querySelector('#jdpr')`)) === true);

  check('no uncaught exceptions', excs.length === 0, excs[0]);
} catch (e) {
  check('test run', false, e.stack || String(e));
} finally {
  try { ws?.close(); } catch {}
  for (const p of procs.reverse()) { try { p.kill('SIGTERM'); } catch {} }
  server.close();
  await sleep(300);
  for (const p of procs) { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {} }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
