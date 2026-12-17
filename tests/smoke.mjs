// Smoke test of the viewer in headless Chromium. See tests/README.md.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const SP = +(process.env.SMOKE_PORT || 8961), CP = +(process.env.SMOKE_CDP_PORT || 9361);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = c => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
const until = async (fn, ms = 10000, step = 150) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(step); }
  return null;
};

let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && info ? '  [' + info + ']' : ''}`);
  if (!ok) failed++;
};

// the document that is commented on: a few lines of text over the width of the page, and a table
const REPORT = `---
title: A short test document
---

# Purpose

This document exists for the smoke test of the viewer. It has enough lines of
text to select some of them with the mouse, to write comments on two that are
well apart, and to go from one to the other.

# Method

Each paragraph is a few lines long, as in a report. The test drags the mouse
over the first line that it finds, writes a comment, and reads it back from the
server. A reply is then added from the command line.

| Step | Action      | Result   |
|------|:------------|---------:|
| 1    | select text | a mark   |
| 2    | press a key | a field  |

# Results

The second comment belongs to a line further down, so the order of the list
and the keys that go through it can be checked. This paragraph is only here to
give the page such a line.

# Discussion

This part makes the text as long as a page of a report. The viewer then scrolls
when a comment is shown, and the line for the second comment is at another
height than before.

- a list has short lines;
- they are not used by the test.

After the list comes one more paragraph. It is three lines long at the width of
the page, like the ones before it, and it says nothing new about the viewer or
the comments, nor does it have to.

# Conclusion

A page that looks like a report is enough. Nothing in this text matters to the
test except that it is there.
`;

const tmp = mkdtempSync(join(tmpdir(), 'just-doc-smoke-'));
const procs = [];
let ws;
try {
  // 1. test document, isolated cache
  // hc is a fake first on the PATH, and the terminal is not the real one of whoever runs this test: a
  // Ctrl+Enter here may send a line to the terminal of the document (see the end of this test)
  const hcBin = join(tmp, 'hcbin'), hcState = join(tmp, 'hcstate'), hcSends = join(tmp, 'hc-sends.log');
  mkdirSync(hcBin); mkdirSync(hcState);
  writeFileSync(join(hcBin, 'hc'), `#!/bin/sh
case "$1" in
  get) [ -f ${JSON.stringify(hcState)}/get-"$2" ] || exit 1; cat ${JSON.stringify(hcState)}/get-"$2" ;;
  send) printf '%s\\t%s\\n' "$2" "$3" >> ${JSON.stringify(hcSends)} ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${hcBin}:${process.env.PATH}`, HC_TERMINAL_ID: 'SMK', JUST_DOC_EDITOR: `sh -c 'echo "$0" $1 > "$2"' %f %l ${join(tmp, 'editor.log')}`, XDG_CACHE_HOME: join(tmp, 'cache') };
  // a PDF made here: pages [{ w, h, turn, text: [[x, y, text]], link }], positions in points from the top
  // left corner of the page as it is shown; turn: the page is stored on its side (/Rotate 90)
  // outline: [[title, name of its place, page, height on the page]], for the contents
  const pdfOf = (pages, outline = []) => {
    const out = [], n = pages.length, id = i => 4 + 2 * i;
    out.push('<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => id(i) + ' 0 R').join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    pages.forEach((p, i) => {
      const body = 'BT ' + p.text.map(([x, y, t]) => p.turn ? `/F 12 Tf 0 1 -1 0 ${y} ${x} Tm (${t}) Tj` : `/F 12 Tf 1 0 0 1 ${x} ${p.h - y} Tm (${t}) Tj`).join(' ') + ' ET';
      const link = p.link ? ` /Annots [<< /Type /Annot /Subtype /Link /Rect [${p.link[0]} ${p.h - p.link[1] - 14} ${p.link[0] + 100} ${p.h - p.link[1]}] /Dest [${id(p.link[2] - 1)} 0 R /XYZ 0 ${p.link[3]} 0] >>]` : '';
      out.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.turn ? `${p.h} ${p.w}` : `${p.w} ${p.h}`}]${p.turn ? ' /Rotate 90' : ''} /Resources << /Font << /F 3 0 R >> >> /Contents ${id(i) + 1} 0 R${link} >>`,
        `<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
    });
    if (outline.length) {
      const root = out.length + 1;
      out[0] = `<< /Type /Catalog /Pages 2 0 R /Outlines ${root} 0 R /Dests << ${outline.map(([, name, p, y]) => `/${name} [${id(p - 1)} 0 R /XYZ 0 ${pages[p - 1].h - y} 0]`).filter((d, i, all) => all.findIndex(x => x.split(' ')[0] === d.split(' ')[0]) === i).join(' ')} >> >>`;
      out.push(`<< /First ${root + 1} 0 R /Last ${root + outline.length} 0 R /Count ${outline.length} >>`);
      outline.forEach(([title, name], i) => out.push(`<< /Title (${title}) /Parent ${root} 0 R /Dest /${name}${i ? ` /Prev ${root + i} 0 R` : ''}${i + 1 < outline.length ? ` /Next ${root + i + 2} 0 R` : ''} >>`));
    }
    let s = '%PDF-1.4\n'; const at = [];
    out.forEach((o, i) => { at.push(s.length); s += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = s.length;
    return s + `xref\n0 ${out.length + 1}\n0000000000 65535 f \n${at.map(a => String(a).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${out.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  };
  let doc;
  if (has('pandoc')) { doc = join(tmp, 'report.md'); writeFileSync(doc, REPORT); }
  else { console.log('pandoc missing: cannot make a test document'); process.exit(1); }
  const jd = (...a) => ['run', '--project', repo, 'just-doc', doc, ...a, '--port', String(SP), '--no-window'];
  const run = (...a) => spawnSync('uv', jd(...a), { cwd: repo, env, encoding: 'utf8' });
  const base = `http://127.0.0.1:${SP}`;

  // 2. server
  try { await fetch(base + '/api/tabs'); console.log(`port ${SP} is in use; set SMOKE_PORT`); process.exit(1); } catch {}
  // the command returns once the document is open in a just-doc that runs in the background
  spawnSync('uv', jd(), { cwd: repo, env, stdio: 'ignore', timeout: 60000 });
  const tabs = await until(async () => (await fetch(base + '/api/tabs')).json(), 30000);
  if (!tabs) throw new Error('server did not start');
  const docId = JSON.stringify(tabs).match(/"(?:id|d)":\s*"([^"]+)"/)?.[1];
  if (!docId) throw new Error('no document id in ' + JSON.stringify(tabs));
  const annots = async () => (await (await fetch(`${base}/api/annotations?d=${encodeURIComponent(docId)}`)).json()).annots || [];

  // 3. chromium
  const bin = ['chromium', 'google-chrome-stable', 'google-chrome', 'brave'].find(has);
  if (!bin) throw new Error('no chromium/chrome/brave found');
  procs.push(spawn(bin, ['--headless=new', '--disable-gpu', `--user-data-dir=${join(tmp, 'chr')}`,
    `--remote-debugging-port=${CP}`, '--window-size=1500,950', 'about:blank'], { stdio: 'ignore' }));
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${CP}/json`)).json()).find(x => x.type === 'page'), 15000);
  if (!page) throw new Error('chromium did not start');
  ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const waiting = {}; const excs = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id && waiting[d.id]) waiting[d.id](d.result || d);
    if (d.method === 'Runtime.exceptionThrown') {
      const s = JSON.stringify(d.params.exceptionDetails);
      if (!s.includes('pdf.min.mjs') && !/cancel/i.test(s)) excs.push(s.slice(0, 300));
    }
  };
  const cmd = (method, params = {}) => new Promise(r => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  await cmd('Page.navigate', { url: base + '/' });
  // run JS in the viewer iframe; w = its window, d = its document, F = frame rect
  const ev = async e => (await cmd('Runtime.evaluate', { expression:
    `(()=>{const f=document.querySelector('iframe'); if(!f||!f.contentDocument) return null; const w=f.contentWindow, d=w.document, F=f.getBoundingClientRect(); ${e}})()`,
    returnByValue: true })).result?.value;
  const key = (k, o = {}, target = 'd.body') => ev(
    `${target}.dispatchEvent(new w.KeyboardEvent('keydown',{key:${JSON.stringify(k)},bubbles:true,...${JSON.stringify(o)}})); return 1`);
  const mouse = (type, x, y) => cmd('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1 });
  const type = async text => {
    await ev(`const t=d.getElementById('etext'); t.value=${JSON.stringify(text)}; t.dispatchEvent(new w.Event('input',{bubbles:true})); return 1`);
    await key('Enter', {}, "d.getElementById('etext')");
  };
  const list = () => ev(`return d.getElementById('list').innerText`);

  // checks
  const rendered = await until(() => ev(`return d.querySelectorAll('.textLayer span').length`), 20000);
  await sleep(500);
  check('page renders text', !!rendered);
  check('no uncaught exceptions on load', excs.length === 0, excs[0]);

  // comment through a real mouse drag
  const pts = await until(() => ev(`const sp=[...d.querySelectorAll('.pg .textLayer span')].filter(s=>{const r=s.getBoundingClientRect();return r.top>100&&r.top<700&&r.width>200})[0]; if(!sp) return null; const r=sp.getBoundingClientRect(); return [F.left+r.left+r.width*0.2, F.left+r.left+r.width*0.6, F.top+r.top+r.height/2]`), 10000);
  if (!pts) throw new Error('no text line to drag over');
  await mouse('mousePressed', pts[0], pts[2]);
  for (let k = 1; k <= 5; k++) await mouse('mouseMoved', pts[0] + (pts[1] - pts[0]) * k / 5, pts[2]);
  await mouse('mouseReleased', pts[1], pts[2]);
  const mode = await until(async () => (await ev(`return d.getElementById('mode').textContent`)) === 'visual', 3000);
  check('mouse drag gives visual mode', !!mode, await ev(`return d.getElementById('mode').textContent`));
  await key('a');
  const ed = await until(() => ev(`return !!d.querySelector('.pg .card #etext, #etext') && d.getElementById('etext').offsetParent!==null`), 3000);
  check('a opens the comment field', !!ed);
  await type('smoke comment');
  const got = await until(async () => (await annots()).some(a => a.comment === 'smoke comment'), 4000);
  check('comment saved in /api/annotations', !!got, JSON.stringify(await annots()).slice(0, 200));

  // hand over while --wait runs
  const waiter = spawn('uv', jd('--wait'), { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(waiter);
  let out = ''; waiter.stdout.on('data', c => out += c); waiter.stderr.on('data', c => out += c);
  let exited = false; waiter.on('exit', () => exited = true);
  await sleep(1500);
  await ev(`d.getElementById('etext').blur(); d.activeElement && d.activeElement.blur(); return 1`);
  await key('Enter', { ctrlKey: true });
  const done = await until(() => exited, 15000);
  check('Ctrl+Enter ends --wait', !!done);
  check('--wait output lists the comment', out.includes('smoke comment'), out.slice(0, 200));

  // agent reply
  const rep = run('--reply', '1', 'test reply', '--from', 'bot');
  check('--reply succeeds', rep.status === 0, (rep.stderr || rep.stdout || '').slice(0, 200));
  const seen = await until(async () => (await list()).includes('test reply'), 8000);
  check('reply shows in the side list', !!seen, (await list() || '').slice(0, 200));

  // navigate
  await key('n');
  const card = await until(() => ev(`const c=d.querySelector('.pg .card'); return c && c.textContent.includes('bot replied')`), 4000);
  check('n shows a card with "bot replied"', !!card, await ev(`return d.querySelector('.pg .card')?.textContent`));
  await key('a');
  const inCard = await until(() => ev(`return !!d.querySelector('.pg .card #etext')`), 3000);
  check('a opens a reply field inside the card', !!inCard);
  await type('author reply');
  const ar = await until(async () => (await annots()).some(a => (a.replies || []).some(r => r.text === 'author reply' && !r.from)), 4000);
  check('author reply saved (no "from")', !!ar, JSON.stringify((await annots())[0]?.replies));
  // not handed over yet: a again edits that reply, it does not add one
  await key('a');
  const again = await until(() => ev(`return d.getElementById('etext').value`), 3000);
  check('a again opens the reply for editing', again === 'author reply', again);
  await type('author reply');
  const one = (await annots()).find(a => a.comment === 'smoke comment');
  check('editing a reply adds none', (one?.replies || []).filter(r => !r.from).length === 1, JSON.stringify(one?.replies));
  // x marks done, x again opens it
  await key('x');
  check('x marks the comment done', !!(await until(async () => (await annots()).find(a => a.comment === 'smoke comment')?.done, 4000)));
  check('the card then shows the done pill and "x open again"', !!(await until(() => ev(`return /x open again/.test(d.querySelector('.pg .card')?.innerText || '') && !!d.querySelector('.pg .card .h .st.done')`), 3000)));
  await key('x');
  check('x again opens it', !!(await until(async () => (await annots()).find(a => a.comment === 'smoke comment')?.done === false, 4000)));

  // second comment on a later line, with its own reply
  await key('Escape'); await sleep(300);
  const pts2 = await ev(`const sp=[...d.querySelectorAll('.pg .textLayer span')].filter(s=>{const r=s.getBoundingClientRect();return r.top>100&&r.top<800&&r.width>200}); const s=sp[sp.length-1]; if(!s) return null; const r=s.getBoundingClientRect(); return [F.left+r.left+r.width*0.2, F.left+r.left+r.width*0.6, F.top+r.top+r.height/2]`);
  if (!pts2 || Math.abs(pts2[2] - pts[2]) < 20) throw new Error('no second text line, ' + JSON.stringify([pts, pts2]));
  await mouse('mousePressed', pts2[0], pts2[2]);
  for (let k = 1; k <= 5; k++) await mouse('mouseMoved', pts2[0] + (pts2[1] - pts2[0]) * k / 5, pts2[2]);
  await mouse('mouseReleased', pts2[1], pts2[2]);
  await until(async () => (await ev(`return d.getElementById('mode').textContent`)) === 'visual', 3000);
  await key('a');
  await until(() => ev(`return d.getElementById('etext').offsetParent!==null`), 3000);
  await type('second comment');
  const got2 = await until(async () => (await annots()).some(a => a.comment === 'second comment'), 4000);
  check('second comment saved', !!got2);
  const rep2 = run('--reply', '2', 'second reply', '--from', 'bot');
  check('--reply 2 succeeds', rep2.status === 0, (rep2.stderr || rep2.stdout || '').slice(0, 200));
  await until(async () => (await list()).includes('second reply'), 8000);

  // n / p between the two comments
  const framed = () => ev(`return [...d.querySelectorAll('#list .it')].findIndex(x=>x.classList.contains('on'))`);
  const rowText = i => ev(`return d.querySelectorAll('#list .it')[${i}]?.innerText`);
  const cardText = () => ev(`return d.querySelector('.pg .card')?.innerText`);
  const marker = t => /smoke comment/.test(t || '') ? 1 : /second comment/.test(t || '') ? 2 : 0;
  await key('Escape'); await sleep(200);
  for (let k = 0; k < 5 && marker(await rowText(await framed())) !== 1; k++) { await key('p'); await sleep(300); }
  const f1 = await framed(), c1 = await cardText();
  check('first comment framed, card matches row', f1 >= 0 && marker(await rowText(f1)) === 1 && marker(c1) === 1, `row=${f1} card=${(c1 || '').slice(0, 80)}`);
  await key('n'); await sleep(400);
  const f2 = await framed(), c2 = await cardText();
  check('n goes to the second comment (other row, other card)', f2 >= 0 && f2 !== f1 && marker(c2) === 2 && c2 !== c1, `row=${f2} card=${(c2 || '').slice(0, 80)}`);
  check('framed row matches the card', marker(await rowText(f2)) === marker(c2) && marker(c2) !== 0);
  check('card says "bot replied"', /bot replied/.test(c2 || ''));
  await key('p'); await sleep(400);
  const f3 = await framed(), c3 = await cardText();
  check('p returns to the first comment', f3 === f1 && marker(c3) === 1, `row=${f3} card=${(c3 || '').slice(0, 80)}`);
  // a click on the window outside the viewer leaves the keyboard there: a real n still reaches the viewer
  {
    const [fx, fy] = (await cmd('Runtime.evaluate', { expression: `(()=>{const r=document.getElementById('foot').getBoundingClientRect(); return [r.left+5, r.top+r.height/2]})()`, returnByValue: true })).result.value;
    await mouse('mousePressed', fx, fy); await mouse('mouseReleased', fx, fy); await sleep(150);
    const where = (await cmd('Runtime.evaluate', { expression: `document.activeElement.tagName + ' ' + document.hasFocus()`, returnByValue: true })).result.value;
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: 'n', code: 'KeyN', text: type === 'keyDown' ? 'n' : undefined, windowsVirtualKeyCode: 78 });
    await sleep(400);
    check('after a click on the window, n still reaches the PDF viewer', (await framed()) === f2, `${where} row=${await framed()}`);
  }

  // a window where the margin right of a centred page is too narrow for the card, but both
  // margins together are wide enough: the pages move left and the card stands beside them
  const geo = await ev(`return [innerWidth, d.documentElement.clientWidth, d.getElementById('side').offsetWidth, d.querySelector('.pg').offsetWidth]`);
  const want = geo[2] + geo[3] + 480;
  await cmd('Emulation.setDeviceMetricsOverride', { width: geo[0] + want - geo[1], height: 950, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const beside = await ev(`const c=d.querySelector('.pg .card'), pg=c?.parentElement; return c ? [c.offsetLeft >= pg.offsetWidth, pg.getBoundingClientRect().left] : null`);
  check('the card stands beside the page, which moved left', beside?.[0] && beside[1] > 0, JSON.stringify(beside));
  await cmd('Emulation.clearDeviceMetricsOverride');

  // ---- comments are never lost ----

  // the server merges what a window changed into the file
  const file = join(tmp, 'report.comments.json'), url = `${base}/api/annotations?d=${encodeURIComponent(docId)}`;
  const post = async body => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const byText = async c => (await annots()).find(a => a.comment === c);
  const at = n => `2026-01-01T00:00:0${n}.000Z`;
  const saved = readFileSync(file, 'utf8');
  {
    const a = { id: 'm1', comment: 'one', text: 'x', rects: [{ p: 1, x: 10, y: 10, w: 50, h: 10 }], created: at(0), replies: [{ text: 'mine 1', at: at(1) }, { text: 'mine 2', at: at(2) }] };
    const b = { id: 'm2', comment: 'two', text: 'x', rects: [{ p: 1, x: 10, y: 10, w: 50, h: 10 }], created: at(0) };
    const disk = async id => (await annots()).find(x => x.id === id);
    const fresh = { fresh: true, fields: ['comment', 'text', 'rects', 'created'], replies: [at(1), at(2)] };
    let r = await post({ annots: [a, b], changed: [a, b], edits: { m1: fresh, m2: { ...fresh, replies: [] } } });
    check('merge: new comments are added, the others stay, the answer is the merged list',
      !!r.annots?.find(x => x.id === 'm2')?.n && !!(await byText('smoke comment')) && !!(await byText('second comment')), JSON.stringify(r).slice(0, 300));
    // a reply, a done mark that the window does not know of; then it edits one own reply and removes the other
    const n = (await disk('m1')).n;
    run('--reply', String(n), 'from outside', '--from', 'bot'); run('--done', String(n));
    const stale = { ...a, replies: [{ text: 'mine 1 edited', at: at(1) }] };
    const body = { annots: [stale], changed: [stale], edits: { m1: { fresh: false, fields: [], replies: [at(1), at(2)] } } };
    await post(body); await post(body);
    const m1 = await disk('m1');
    check('merge: an edited and a removed reply stay so, the reply from outside is kept, also when sent twice',
      JSON.stringify(m1.replies.map(x => x.text)) === JSON.stringify(['mine 1 edited', 'from outside']), JSON.stringify(m1));
    check('merge: a done mark from outside is not undone by a window that does not know of it', m1.done === true);
    const open = { ...stale, done: false };
    await post({ annots: [open], changed: [open], edits: { m1: { fresh: false, fields: ['done', 'done_at'], replies: [] } } });
    check('merge: the author opens a done comment again', (await disk('m1')).done === false && !(await disk('m1')).done_at);
    await post({ annots: [], changed: [], deleted: ['m2'] });
    check('merge: a comment goes only when it was deleted', !(await disk('m2')) && !!(await disk('m1')) && !!(await byText('smoke comment')));
    // a window of an older just-doc sends the whole list
    r = await post({ annots: (await annots()).filter(x => x.id !== 'm1') });
    check('a body without "changed" replaces the list, as before', r.status === 200 && !(await disk('m1')) && !!(await byText('smoke comment')));
    const broken = readFileSync(file, 'utf8').slice(0, 100);
    writeFileSync(file, broken);
    const got = (await fetch(url)).status, put = [await post({ annots: [b], changed: [b] }), await post({ annots: [b] })];
    check('a damaged comments file gives an error and is not overwritten', got === 500 && put.every(p => p.status === 500 && p.error) && readFileSync(file, 'utf8') === broken,
      JSON.stringify([got, put]));
    writeFileSync(file, saved);
    await ev(`w.reloadAnnots(); return 1`);
  }

  // the window: the requests of the viewer go through w.net, which fails them as a test wants
  const net = mode => ev(`if (!w.realFetch) { w.realFetch = w.fetch; w.calls = [];
      w.fetch = (u, o) => { const m = o?.method || 'GET'; w.calls.push(m + ' ' + String(u).split('?')[0]);
        if (/annotations/.test(u)) {
          if (w.net === 'down' || (w.net === 'nosave' && m === 'POST')) return Promise.reject(new TypeError('down'));
          if (w.net === '502') return Promise.resolve(new w.Response('{"error": "bad gateway"}', { status: 502 }));
          if (w.net === 'odd') return Promise.resolve(new w.Response('{}')); }
        return w.realFetch(u, o); }; }
    w.net = ${JSON.stringify(mode)}; return 1`);
  const statusText = () => ev(`return d.getElementById('status').textContent`);
  const say = () => ev(`const t = d.getElementById('toast'); return t.style.display === 'block' ? t.textContent : ''`);
  const calls = what => ev(`return w.calls.filter(c => c === ${JSON.stringify(what)}).length`);
  const inList = t => until(async () => (await list()).includes(t), 5000);
  const shots = process.env.SHOTS;
  const shot = async name => { if (shots) writeFileSync(join(shots, name), Buffer.from((await cmd('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  // a reply to the comment with this text, written in the window
  const replyTo = async (text, said) => {
    await key('Escape'); await key('Escape');
    for (let k = 0; k < 9 && !(await ev(`return d.querySelector('#list .on')?.innerText`) || '').includes(text); k++) { await key('n'); await sleep(150); }
    await key('a');
    await until(() => ev(`return d.getElementById('etext').offsetParent !== null`), 3000);
    await type(said);
  };
  const saidOn = async (c, text) => (await byText(c))?.replies?.some(r => r.text === text);
  await inList('author reply');

  await net('502');
  await ev(`w.reloadAnnots(); return 1`);
  check('a load that answers with an error keeps the list and says so',
    !!(await until(async () => /cannot be read, trying again: bad gateway/.test(await statusText()), 5000)) && (await list()).includes('second comment'), await statusText());
  await net('odd');
  await ev(`w.reloadAnnots(); return 1`); await until(() => ev(`return w.calls.length > 3`), 8000);
  check('a load without a list of comments keeps the list', (await list()).includes('second comment') && /trying again/.test(await statusText()), await statusText());
  await net('');
  check('the message goes once it works', !!(await until(async () => !/trying/.test(await statusText()), 12000)), await statusText());

  await net('nosave');
  await replyTo('second comment', 'written offline');
  check('a failed save: the window says that it is not saved yet', !!(await until(async () => /^not saved yet, trying again/.test(await statusText()), 5000)), await statusText());
  await shot('not-saved-pdf.png');
  run('--reply', '2', 'reply during the outage', '--from', 'bot');
  await ev(`w.reloadAnnots(); return 1`); await sleep(700);
  check('a load does not take away what is not saved yet', (await list()).includes('written offline'));
  const rounds0 = await calls('POST /api/done');
  await key('Enter', { ctrlKey: true });
  check('Ctrl+Enter with a comment that cannot be saved says so and does not hand over',
    !!(await until(async () => /^Not handed over: the comments are not saved yet/.test(await say()), 5000)) && (await calls('POST /api/done')) === rounds0, await say());
  await net('');
  check('it is saved when the server is back, with the reply from outside',
    !!(await until(async () => await saidOn('second comment', 'written offline') && await saidOn('second comment', 'reply during the outage'), 15000)), JSON.stringify(await byText('second comment')));
  check('and the message goes', !!(await until(async () => (await statusText()) === 'saved ✓', 8000)) && !!(await inList('reply during the outage')), await statusText());

  // Ctrl+Enter: a double press, a held key
  await key('Enter', { ctrlKey: true }); await key('Enter', { ctrlKey: true, repeat: true }); await key('Enter', { ctrlKey: true });
  await until(async () => (await calls('POST /api/done')) > rounds0, 5000); await sleep(400);
  await key('Enter', { ctrlKey: true }); await sleep(300);
  check('a double press of Ctrl+Enter hands over once', (await calls('POST /api/done')) === rounds0 + 1, String(await calls('POST /api/done')));
  await sleep(1300);
  await key('Enter', { ctrlKey: true });
  check('a later Ctrl+Enter without changes hands over again', !!(await until(async () => (await calls('POST /api/done')) === rounds0 + 2, 5000)));

  // the window is loaded again before the save worked
  await net('down');
  await replyTo('second comment', 'kept over a reload');
  await until(async () => /^not saved yet/.test(await statusText()), 5000);
  // the first two loads of the new window fail too
  const script = await cmd('Page.addScriptToEvaluateOnNewDocument', { source:
    `{ const real = window.fetch; let n = 0; window.fetch = (u, o) => /annotations/.test(u) && n++ < 2 ? Promise.resolve(new Response('{"error": "not yet"}', { status: 500 })) : real(u, o); }` });
  await cmd('Page.reload');
  check('what was not saved is saved after a reload of the window, also when its first loads fail',
    !!(await until(() => saidOn('second comment', 'kept over a reload'), 20000)), JSON.stringify(await byText('second comment')));
  check('and nothing else is lost', !!(await inList('author reply')) && !!(await byText('smoke comment')) && (await byText('second comment')).replies.length >= 4, JSON.stringify((await byText('second comment')).replies));
  check('localStorage is cleared once it is saved', !!(await until(() => ev(`return !Object.keys(w.localStorage).some(k => k.startsWith('unsaved:'))`), 5000)));
  await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });

  // ---- nothing disturbs typing ----
  {
    const top = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{${e}})()`, returnByValue: true })).result?.value;
    const source = readFileSync(doc, 'utf8');
    const editing = () => ev(`return d.activeElement?.id === 'etext' && d.getElementById('etext').offsetParent !== null`);
    const edit = async () => { await key('Escape'); await key('Escape'); await key('n'); await sleep(200); await key('a'); return until(editing, 3000); };
    await ev(`w.stay = 1; return 1`);
    await edit();
    await ev(`const t = d.getElementById('etext'); t.value = 'while the file changes'; t.setSelectionRange(5, 9); return 1`);
    writeFileSync(doc, source + '\n\nA new paragraph at the end.\n');
    check('typing: the file changes while a comment is written: the window says that a newer version waits',
      !!(await until(async () => /^a newer version/.test(await statusText()), 10000)), await statusText());
    await shot('newer-waits-pdf.png');
    // another document is opened by a command
    const second = join(tmp, 'second.md');
    writeFileSync(second, '# Second\n\nAnother document.\n');
    spawnSync('uv', ['run', '--project', repo, 'just-doc', second, '--port', String(SP), '--no-window'], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
    check('typing: a document opened meanwhile does not take the window: its tab is marked new, a message names it',
      !!(await until(() => top(`return document.querySelector('.tab[data-name="second.md"] em')?.textContent === 'new' && /second\\.md/.test(document.getElementById('toast').textContent)`), 8000))
      && await top(`return document.querySelector('.tab.on').dataset.name`) === 'report.md', await top(`return document.getElementById('tabs').textContent`));
    check('typing: the tab says that a newer version waits', (await top(`return document.querySelector('.tab.on em.stale')?.textContent`)) === 'newer version');
    await shot('new-tab-marked-pdf.png');
    await sleep(700);
    check('typing: the field, its text and the caret stay', await editing() && await ev(`const t = d.getElementById('etext'); return w.stay === 1 && t.value === 'while the file changes' && t.selectionStart === 5 && t.selectionEnd === 9`));
    await key('Enter', {}, "d.getElementById('etext')");
    check('typing: the new version shows once the comment is closed, which is saved',
      !!(await until(() => ev(`return !w.stay && w.__ready === true && /A new paragraph at the end/.test(d.getElementById('pages').textContent)`), 20000))
      && (await annots()).some(a => (a.replies || []).some(r => r.text === 'while the file changes')) && !(await top(`return !!document.querySelector('.tab em.stale')`)));

    // gb: the page as it was covers the card; a leaves it
    await key('Escape'); await key('n'); await sleep(300); await key('g'); await key('b');
    const old = await until(() => ev(`return !!d.querySelector('.pg canvas.old')`), 10000);
    await key('a'); await until(editing, 3000);
    check('typing: a on the page as it was (gb) goes back to now, and the field has the keyboard', !!old && await editing() && await ev(`return !d.querySelector('.pg canvas.old') && !!d.querySelector('.pg .card #etext')`));
    await key('Escape', {}, "d.getElementById('etext')");

    // another tab: what is in the field is saved, and the hidden tab does not take the keyboard
    await edit();
    await ev(`d.getElementById('etext').value = 'before the other tab'; return 1`);
    await top(`show(tabs.find(t => t.name === 'second.md').id); return 1`); await sleep(300);
    check('typing: the mark goes when the tab is shown', (await top(`return !document.querySelector('.tab em')`)) === true);
    await ev(`w.dispatchEvent(new w.Event('resize')); return 1`); await sleep(300);
    const other = await top(`return tabs.find(t => t.id === active).name + ' ' + (document.activeElement === frames[active])`);
    check('typing: a tab that is not shown does not take the keyboard, and its comment is saved',
      other === 'second.md true' && !!(await until(async () => (await annots()).some(a => (a.replies || []).some(r => r.text === 'before the other tab')), 5000)), other);
    await top(`show(tabs.find(t => t.name === 'report.md').id); return 1`);
  }

  // ---- pages: the place in the document, pages that are gone for one build, pages of different sizes ----
  {
    const top = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{${e}})()`, returnByValue: true })).result?.value;
    // JS in the viewer that is shown, and its keys
    const view = async e => (await cmd('Runtime.evaluate', { expression: `(async()=>{const f=document.querySelector('iframe.on'); if(!f||!f.contentDocument) return null; const w=f.contentWindow, d=w.document, F=f.getBoundingClientRect(); ${e}})()`, returnByValue: true, awaitPromise: true })).result?.value;
    const press = (k, o = {}) => view(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, ...${JSON.stringify(o)} })); return 1`);
    const open = async (file, pages, outline) => {
      writeFileSync(file, pdfOf(pages, outline));
      spawnSync('uv', ['run', '--project', repo, 'just-doc', file, '--port', String(SP), '--no-window'], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
      await until(() => top(`return document.querySelector('.tab.on')?.dataset.name === ${JSON.stringify(file.split('/').at(-1))}`), 8000);
      await until(() => view(`return w.__ready && d.querySelectorAll('.textLayer span').length > 0`), 15000);
    };
    const rebuild = async (file, pages) => {
      await view(`w.stay = 1; return 1`);
      writeFileSync(file, pdfOf(pages));
      await until(() => view(`return !w.stay && w.__ready && d.querySelectorAll('.textLayer span').length > 0`), 15000);
      await sleep(400);
    };
    const pno = () => view(`return +d.getElementById('pno').value`), at = () => view(`return w.scrollY`);
    const writeComment = async text => {
      await until(() => view(`return d.getElementById('etext').offsetParent !== null`), 3000);
      await view(`const t = d.getElementById('etext'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1`);
    };
    const saved = file => { try { return JSON.parse(readFileSync(file.replace(/pdf$/, 'comments.json'), 'utf8')).annots; } catch { return []; } };

    // low pages in a high window
    await cmd('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1400, deviceScaleFactor: 1, mobile: false });
    const slides = join(tmp, 'slides.pdf');
    const deck = (n, tag = '') => Array.from({ length: n }, (_, i) => ({ w: 363, h: 272, text: [[40, 60, `Slide ${i + 1} ${tag}`], [40, 120, `words of slide ${i + 1}`]] }));
    await open(slides, deck(12));
    await press('5'); await press('G'); await sleep(200);
    const five = [await pno(), await at()];
    await rebuild(slides, deck(12, 'a')); await rebuild(slides, deck(12, 'b'));
    check('pages: low pages: the page jumped to and the place stay over rebuilds', five[0] === 5 && (await pno()) === 5 && (await at()) === five[1], `${five} -> ${await pno()},${await at()}`);
    const went = [];
    for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowRight']) { await press(k); await sleep(150); went.push(await pno()); }
    await press('G'); await sleep(200); went.push(await pno());
    for (const k of ['ArrowLeft', 'ArrowLeft', 'ArrowRight']) { await press(k); await sleep(150); went.push(await pno()); }
    check('pages: low pages: the arrow keys go one page each, also at the end', went.join() === '4,5,6,12,11,10,11', went.join());
    check('pages: low pages: every page in the window is drawn', !!(await until(() => view(`return [...d.querySelectorAll('.pg')].filter(p => { const r = p.getBoundingClientRect(); return r.bottom > 0 && r.top < w.innerHeight; }).every(p => p.querySelector('canvas'))`), 5000)));

    // any place, the zoom, the selected comment with its card
    await press('r');
    const dot = await view(`const r = d.querySelectorAll('.pg')[10].getBoundingClientRect(); return [F.left + r.left + 200, F.top + r.top + 150]`);
    await mouse('mousePressed', ...dot); await mouse('mouseReleased', ...dot);
    await writeComment('on slide eleven');
    const pin = await until(() => saved(slides)[0], 5000), kept = JSON.stringify(pin?.rects);
    check('pages: a point is stored in points of its page', pin?.rects[0].p === 11 && Math.abs(pin.rects[0].x - 200 / 1.5) < 1 && Math.abs(pin.rects[0].y - 100) < 1, kept);
    await press('Escape'); await press('n'); await press('+'); await sleep(400);
    await view(`w.scrollTo(0, 1777); return 1`); await sleep(300);
    const state = () => view(`return [w.scrollY, d.getElementById('zval').textContent, d.querySelector('#list .it.on')?.innerText.includes('on slide eleven'), !!d.querySelector('.pg .card')].join()`);
    const was = await state();
    await rebuild(slides, deck(12, 'c'));
    check('pages: scroll, zoom, the selected comment and its card stay over a rebuild', /^1777,.*,true,true$/.test(was) && (await state()) === was, `${was} -> ${await state()}`);

    // a build with fewer pages, then all of them again
    const file = slides.replace(/pdf$/, 'comments.json'), before = readFileSync(file, 'utf8');
    await rebuild(slides, deck(4)); await sleep(600);
    check('pages: a short build: the comment is shown at the end of the last page, the list says why',
      await view(`return !!d.querySelectorAll('.pg')[3].querySelector('.hl .pin') && /p\\. 11 · page not in the document now/.test(d.getElementById('list').innerText)`), await view(`return d.getElementById('list').innerText`));
    const ex = spawnSync('uv', ['run', '--project', repo, 'just-doc', slides, '--export'], { cwd: repo, env, encoding: 'utf8' });
    check('pages: a short build can be exported', ex.status === 0, ex.stderr);
    check('pages: a short build saves nothing', readFileSync(file, 'utf8') === before);
    await rebuild(slides, deck(12, 'd')); await sleep(600);
    check('pages: the comment is at its own place again when its page is back',
      await view(`return !!d.querySelectorAll('.pg')[10].querySelector('.hl .pin') && !/not in the document/.test(d.getElementById('list').innerText)`) && JSON.stringify(saved(slides)[0].rects) === kept && readFileSync(file, 'utf8') === before);
    await cmd('Emulation.clearDeviceMetricsOverride');

    // a landscape page and a turned one in a portrait document
    const mixed = join(tmp, 'mixed.pdf');
    await open(mixed, [{ w: 595, h: 842, text: [[60, 100, 'Portrait page, go to the table']], link: [60, 88, 2, 300] },
      { w: 842, h: 595, text: [[500, 400, 'landscape words here']] }, { w: 842, h: 595, turn: true, text: [[500, 400, 'turned words here']] }, { w: 595, h: 842, text: [[60, 700, 'last page']] }]);
    const boxes = await view(`return [...d.querySelectorAll('.pg')].map(p => (p.offsetWidth / 1.5).toFixed(0) + 'x' + (p.offsetHeight / 1.5).toFixed(0)).join()`);
    check('pages: each page has its own size', boxes === '595x842,842x595,842x595,595x842', boxes);
    for (const [i, word] of [[1, 'landscape'], [2, 'turned']]) {
      await view(`d.querySelectorAll('.pg')[${i}].scrollIntoView(); return 1`);
      await until(() => view(`const p = d.querySelectorAll('.pg')[${i}]; return !!p.querySelector('canvas') && /${word}/.test(p.textContent)`), 8000);
      // the left end of the drawn letters and of the selectable text, from the corner of the page, in points
      const ink = await view(`const p = d.querySelectorAll('.pg')[${i}], b = p.getBoundingClientRect(), c = p.querySelector('canvas'), g = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let x = 1e9, y = 0; for (let k = 0; k < g.length; k += 4) if (g[k + 3] && g[k] < 100) { x = Math.min(x, k / 4 % c.width); y = Math.max(y, Math.floor(k / 4 / c.width)); }
        const s = [...p.querySelectorAll('.textLayer span')].find(s => /${word}/.test(s.textContent)).getBoundingClientRect();
        return [x / c.width * b.width / 1.5, y / c.height * b.height / 1.5, (s.left - b.left) / 1.5, (s.top - b.top) / 1.5, (s.bottom - b.top) / 1.5].map(Math.round)`);
      check(`pages: ${word} page: the selectable text lies on the drawn one`, Math.abs(ink[0] - 500) < 4 && Math.abs(ink[2] - 500) < 4 && ink[1] > 390 && ink[3] < 400 && ink[4] > 396 && ink[4] < 412, ink.join());
      const line = await view(`const r = [...d.querySelectorAll('.pg')[${i}].querySelectorAll('.textLayer span')].find(s => /${word}/.test(s.textContent)).getBoundingClientRect(); return [F.left + r.left + 1, F.left + r.right - 1, F.top + r.top + r.height / 2]`);
      await mouse('mousePressed', line[0], line[2]);
      for (let k = 1; k <= 5; k++) await mouse('mouseMoved', line[0] + (line[1] - line[0]) * k / 5, line[2]);
      await mouse('mouseReleased', line[1], line[2]); await sleep(200);
      await shot(`page-${word}-selected.png`);
      await press('a'); await writeComment(`on the ${word} page`);
      const a = await until(() => saved(mixed).find(a => a.comment === `on the ${word} page`), 5000), r = a?.rects[0];
      check(`pages: ${word} page: a comment is stored in points from its top left corner`, a?.text === `${word} words here` && r.p === i + 1 && Math.abs(r.x - 500) < 4 && r.y > 380 && r.y < 400 && r.y + r.h > 396 && r.y + r.h < 412, JSON.stringify(a));
      await sleep(300);
      await shot(`page-${word}-comment.png`);
      await press('Escape'); await press('Escape');
    }
    await press('g'); await press('g'); await sleep(300);
    const link = await until(() => view(`const l = d.querySelector('.pg .lk div')?.getBoundingClientRect(); return l && l.top > 0 && [F.left + l.left + 10, F.top + l.top + 8]`), 5000);
    await mouse('mousePressed', ...link); await mouse('mouseReleased', ...link); await sleep(400);
    const to = await view(`return [+d.getElementById('pno').value, (w.scrollY + 160 - d.querySelectorAll('.pg')[1].offsetTop) / 1.5]`);
    check('pages: a link to a place on the landscape page goes there', to?.[0] === 2 && Math.abs(to[1] - 295) < 2, String(to));
    // the contents: the numbers of the sections, from the names of their places and from the pages
    await open(join(tmp, 'numbers.pdf'), [{ w: 595, h: 842, text: [[60, 100, 'Chapter 1'], [60, 130, 'Opening words'], [60, 300, '1.1'], [90, 300, 'Named and shown'], [60, 400, 'Without a number'], [60, 500, '2.5 Already numbered']] },
      { w: 595, h: 842, text: [[60, 100, 'II.'], [90, 100, 'Roman on the page'], [60, 300, 'References'], [60, 400, 'A'], [90, 400, 'Only on the page'], [60, 500, 'We see 4 Plain words']] }],
      [['Opening words', 'chapter.1', 1, 85], ['Named and shown', 'section.1.1', 1, 285], ['Without a number', 'section*.2', 1, 385], ['2.5 Already numbered', 'section.2.5', 1, 485],
        ['Roman on the page', 'section.2', 2, 85], ['References', 'section.2', 2, 85], ['Only on the page', 'place', 2, 385], ['Plain words', 'other', 2, 485]]);
    await press('t');
    const numbers = () => view(`return [...d.querySelectorAll('#toclist .t')].map(t => t.querySelector('.num').textContent).join('|')`);
    const read = await until(async () => (await numbers()) === '1|1.1|||II||A|', 4000);
    check('contents: sections have their numbers, and only those that have one', !!read, await numbers());
    await shot('contents-numbers.png');
    await press('Escape');
    // the exported marks: in the coordinates of the PDF page, before it is turned
    const out = spawnSync('uv', ['run', '--project', repo, 'just-doc', mixed, '--export'], { cwd: repo, env, encoding: 'utf8' });
    const rects = spawnSync('uv', ['run', '--project', repo, 'python', '-c', `from pypdf import PdfReader
for p in PdfReader(${JSON.stringify(mixed.replace(/pdf$/, 'commented.pdf'))}).pages[1:3]: print(*[round(float(v)) for a in p['/Annots'] for v in a.get_object()['/Rect']])`], { cwd: repo, encoding: 'utf8' });
    const [flat, turned] = rects.stdout.trim().split('\n').map(l => l.split(' ').map(Number));
    check('pages: exported marks are on the text of the landscape and the turned page', out.status === 0 && Math.abs(flat?.[0] - 500) < 4 && flat[1] > 183 && flat[3] < 215 && Math.abs(turned?.[1] - 500) < 4 && turned[0] > 380 && turned[2] < 412, rects.stdout + rects.stderr);
  }

  // a file just-doc cannot show is refused; a PDF the window cannot show is not a silent success
  const runf = (file, ...a) => spawnSync('uv', ['run', '--project', repo, 'just-doc', file, ...a, '--port', String(SP), '--no-window'],
    { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  const docx = join(tmp, 'notes.docx');
  writeFileSync(docx, 'not a document just-doc shows');
  let r = runf(docx);
  check('a file of another type is refused, status 1', r.status === 1 && /cannot show notes\.docx/.test(r.stderr), `${r.status} ${r.stderr}`);
  const bad = join(tmp, 'broken.pdf');
  writeFileSync(bad, '%PDF-1.4 this is no PDF');
  r = runf(bad);
  check('a broken PDF: the command says the window cannot show it, status 1',
    r.status === 1 && /window cannot show broken\.pdf/.test(r.stderr), `${r.status} ${r.stdout} ${r.stderr}`);
  const badTab = (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'broken.pdf');
  check('its tab notes the error', !!badTab?.load, JSON.stringify(badTab));
  const shownErr = await until(async () => (await cmd('Runtime.evaluate', { expression:
    `document.querySelector('iframe[src*="${badTab?.id}"]')?.contentDocument?.getElementById('loaderror')?.textContent`, returnByValue: true })).result?.value, 5000);
  check('the tab shows the error instead of a blank page', /cannot be shown/.test(shownErr || ''), shownErr);
  r = runf(bad, '--read');
  check('--read prints that the window cannot show it', r.status === 0 && /window cannot show broken\.pdf/.test(r.stdout), r.stdout + r.stderr);
  r = runf(bad, '--wait', '--timeout', '20');
  check('--wait ends with the error, status 1', r.status === 1 && /window cannot show broken\.pdf/.test(r.stderr), `${r.status} ${r.stdout} ${r.stderr}`);
  // fixed: the window loads it again and the error is gone
  spawnSync('uv', ['run', '--project', repo, 'python', '-c', `from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(200, 200); w.write(${JSON.stringify(bad)})`], { cwd: repo });
  check('the fixed file is shown, the error gone', !!(await until(async () =>
    (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'broken.pdf')?.load === '', 15000)));
  // a broken new version of a PDF that is shown: the old one stays
  {
    const inBad = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{const w = document.querySelector('iframe[src*="${badTab.id}"]').contentWindow, d = w.document; ${e}})()`, returnByValue: true })).result?.value;
    const good = readFileSync(bad), load = async () => (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'broken.pdf')?.load;
    await until(() => inBad(`return w.__ready && d.querySelectorAll('.pg').length === 1`), 10000);
    await inBad(`w.stay = 1; return 1`);
    writeFileSync(bad, good.subarray(0, 60));
    check('a broken new version: the one shown stays, the window says so',
      !!(await until(() => inBad(`return /cannot be shown yet/.test(d.getElementById('status').textContent)`), 10000)) && await inBad(`return w.stay === 1 && d.querySelectorAll('.pg').length === 1 && !d.getElementById('loaderror')`));
    check('the assistant still hears of the error', !!(await until(load, 5000)), await load());
    await shot('broken-version.png');
    writeFileSync(bad, good);
    check('the version after it is shown, the error gone', !!(await until(async () => await inBad(`return !w.stay && w.__ready === true && d.querySelectorAll('.pg').length === 1`) && (await load()) === '', 20000)), await load());
  }

  // Ctrl+Enter with nobody waiting: the window says whether the assistant could be woken; Q stops a --wait
  {
    const top = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{${e}})()`, returnByValue: true })).result?.value;
    const sends = () => { try { return readFileSync(hcSends, 'utf8').split('\n').filter(Boolean).map(l => l.split('\t')); } catch { return []; } };
    const agentIs = (term, st) => writeFileSync(join(hcState, 'get-' + term), JSON.stringify({ status: st ? { app: 'claude-code', state: st } : null }));
    const tabNamed = async n => (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === n);
    const inTab = (id, e) => top(`const f = document.querySelector('iframe[src*="${id}"]'); if (!f || !f.contentDocument) return null; const w = f.contentWindow, d = w.document; ${e}`);
    const saying = id => inTab(id, `const t = d.getElementById('toast'); return t.style.display === 'block' ? t.textContent : ''`);
    const newsOf = id => inTab(id, `return d.getElementById('news').textContent`);
    const handFrom = id => inTab(id, `d.activeElement && d.activeElement.blur(); d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })); return 1`);
    const qIn = id => inTab(id, `d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Q', shiftKey: true, bubbles: true })); return 1`);
    const openHc = async (name, term) => {
      const file = join(tmp, name);
      writeFileSync(file, `# ${name}\n\nA document for the hand-over.\n`);
      spawnSync('uv', ['run', '--project', repo, 'just-doc', file, '--port', String(SP), '--no-window'],
        { cwd: repo, env: { ...env, HC_TERMINAL_ID: term }, encoding: 'utf8', timeout: 60000 });
      const t = await until(() => tabNamed(name), 10000);
      await until(() => inTab(t.id, `return w.__ready === true`), 30000);
      await top(`show(${JSON.stringify(t.id)}); return 1`);
      await sleep(300);
      return { ...t, file };
    };
    const hcSay = /^Handed over/;

    // an assistant that does not work is told; a second Ctrl+Enter does not tell it again
    agentIs('SA', 'done');
    const a = await openHc('hc-agent.md', 'SA');
    await handFrom(a.id);
    check('hand-over, nobody waits, an assistant in the terminal: the window says it was told',
      !!(await until(async () => /^Handed over: the assistant session was told to run --wait/.test(await saying(a.id)), 8000)), await saying(a.id));
    check('the line went to its terminal, with the exact command', sends().length === 1 && sends()[0][0] === 'SA'
      && sends()[0][1] === `The author handed over comments on hc-agent.md in just-doc. Run this, then answer them (just-doc --guide says how): just-doc ${a.file} --wait`, JSON.stringify(sends()));
    check('and the status line says so', !!(await until(async () => /^handed over · the assistant session was told to run --wait/.test(await newsOf(a.id)), 5000)), await newsOf(a.id));
    check('the status line is shown, in amber', await inTab(a.id, `const n = d.getElementById('news'); return n.offsetParent !== null && n.className === 'lost' && n.getBoundingClientRect().width > 100`), await inTab(a.id, `const n = d.getElementById('news'); return n.className + JSON.stringify(n.getBoundingClientRect()) + getComputedStyle(n).display`));
    await shot('wake-sent.png');
    await handFrom(a.id);
    await sleep(1500);
    check('a second Ctrl+Enter sends no second line', sends().length === 1, JSON.stringify(sends()));

    // a plain shell: nobody could be told, and it is said how to start --wait
    agentIs('SS', null);
    const sh = await openHc('hc-shell.md', 'SS');
    await handFrom(sh.id);
    check('a plain shell: the window says nobody could be told, with the command',
      !!(await until(async () => /^Handed over, but nobody could be told .*: start just-doc --wait$/.test(await saying(sh.id)), 8000)), await saying(sh.id));
    check('and the status line says so', !!(await until(async () => /^handed over · nobody could be told/.test(await newsOf(sh.id)), 4000)), await newsOf(sh.id));
    check('nothing was typed into the shell', sends().length === 1, JSON.stringify(sends()));
    await shot('wake-none.png');

    // an assistant that works: the window says it is told when it is done, then that it was told
    agentIs('SW', 'working');
    const wk = await openHc('hc-busy.md', 'SW');
    await handFrom(wk.id);
    check('a working assistant: the window says it is told when it is done',
      !!(await until(async () => /^Handed over: the assistant session is busy and is told when it is done/.test(await saying(wk.id)), 8000)), await saying(wk.id));
    check('and the status line says so', !!(await until(async () => /^handed over · the assistant session is busy/.test(await newsOf(wk.id)), 4000)), await newsOf(wk.id));
    await shot('wake-busy.png');
    agentIs('SW', 'done');
    check('when it is done it is told, and the window says so',
      !!(await until(async () => /^Handed over: the assistant session was told/.test(await saying(wk.id)), 10000)) && sends().length === 2, await saying(wk.id));

    // hc send fails: say so
    agentIs('SF', 'done');
    writeFileSync(join(hcBin, 'hc'), readFileSync(join(hcBin, 'hc'), 'utf8').replace(/printf/, 'exit 1; printf'));
    const fl = await openHc('hc-fail.md', 'SF');
    await handFrom(fl.id);
    check('hc send fails: the window says telling the assistant failed',
      !!(await until(async () => /^Handed over, but telling the assistant session failed: start just-doc --wait$/.test(await saying(fl.id)), 8000)), await saying(fl.id));
    await shot('wake-failed.png');

    // Q: stops a --wait without a hand-over; with nobody waiting it only says so
    agentIs('SQ', 'done');
    const q = await openHc('hc-q.md', 'SQ');
    const qAnnots = async () => JSON.stringify(await (await fetch(`${base}/api/annotations?d=${encodeURIComponent(q.id)}`)).json());
    await qIn(q.id);
    check('Q with nobody waiting says so', !!(await until(async () => /^Nobody is waiting; nothing to stop/.test(await saying(q.id)), 4000)), await saying(q.id));
    const lateWaiter = spawn('uv', ['run', '--project', repo, 'just-doc', q.file, '--wait', '--port', String(SP), '--no-window'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(lateWaiter);
    let lateOut = ''; lateWaiter.stdout.on('data', c => lateOut += c); lateWaiter.stderr.on('data', c => lateOut += c);
    let lateCode = null; lateWaiter.on('exit', c => lateCode = c);
    check('the tab is lit while it waits', !!(await until(async () => (await tabNamed('hc-q.md'))?.waiting, 15000)));
    await sleep(1500);
    check('a Q from before did not stop it', lateCode === null);
    const before = await qAnnots();
    await qIn(q.id);
    check('Q ends it with status 3 and the message', !!(await until(() => lateCode === 3, 8000)) && /the author stopped the wait; nothing was handed over/.test(lateOut), `${lateCode} ${lateOut}`);
    check('and the window says it stopped it', !!(await until(async () => /^Stopped the wait/.test(await saying(q.id) || ''), 4000)), await saying(q.id));
    check('the light is off and nothing was handed over', (await tabNamed('hc-q.md')).waiting === false && (await tabNamed('hc-q.md')).pending === false);
    check('the comments are as they were', (await qAnnots()) === before);
    await shot('stop-q.png');
  }

  // T: the dark theme; --line and gs: the jumps between a LaTeX source and its PDF, with a fake synctex
  {
    const top = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{${e}})()`, returnByValue: true })).result?.value;
    const view = e => top(`const f = document.querySelector('iframe.on'), w = f.contentWindow, d = w.document; ${e}`);
    const press = k => view(`d.activeElement?.blur(); d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true })); return 1`);
    const dark = () => top(`return [document, document.querySelector('iframe.on').contentDocument].map(d => d.documentElement.classList.contains('dark')).join()`);
    check('the window starts light', (await dark()) === 'false,false', await dark());
    await press('T');
    check('T: the window and the viewer are dark', !!(await until(async () => (await dark()) === 'true,true', 3000)), await dark());
    await press('T');
    check('T again: light', !!(await until(async () => (await dark()) === 'false,false', 3000)), await dark());

    const tex = join(tmp, 'tex dir'), pdf = join(tex, 'paper.pdf');
    mkdirSync(tex);
    writeFileSync(join(tex, 'paper.tex'), 'x'); writeFileSync(join(tex, 'paper.synctex.gz'), '');
    const build = pages => writeFileSync(pdf, pdfOf(Array.from({ length: pages }, (_, i) => ({ w: 612, h: 792, text: [[72, 400, `Page ${i + 1} here`]] }))));
    build(3);
    const forward = page => {
      writeFileSync(join(hcBin, 'synctex'), `#!/bin/sh
case "$1" in
  view) printf 'Page:${page}\\nh:72\\nv:392\\nW:200\\nH:10\\n' ;;
  edit) printf 'Input:./paper.tex\\nLine:42\\n' ;;
esac
`, { mode: 0o755 });
      return spawnSync('uv', ['run', '--project', repo, 'just-doc', pdf, '--line', '7', '--port', String(SP), '--no-window'], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
    };
    const at = () => view(`return w.__ready ? d.getElementById('cur')?.closest('.pg')?.dataset.page : null`);
    let r = forward(3);
    check('--line opens the PDF and goes to the place', r.status === 0 && !!(await until(async () => (await at()) === '3', 15000)), r.stdout + r.stderr + await at());
    build(6);
    r = forward(6);
    check('--line just after a new build goes to a page only that one has', r.status === 0 && !!(await until(async () => (await at()) === '6', 15000)), r.stdout + r.stderr + await at());
    await press('g'); await press('s');
    check('gs starts the editor with the file and the line', !!(await until(() => readFileSync(join(tmp, 'editor.log'), 'utf8').trim() === `${join(tex, 'paper.tex')} 42`, 5000)));
  }

  check('no uncaught exceptions during the run', excs.length === 0, excs[0]);
} catch (e) {
  check('test run', false, e.stack || String(e));
} finally {
  try { ws?.close(); } catch {}
  for (const p of procs.reverse()) { try { p.kill('SIGTERM'); } catch {} }
  // just-doc runs in the background, not as a child of this test
  for (const p of [SP]) { try { await fetch(`http://127.0.0.1:${p}/api/quit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch {} }
  await sleep(500);
  for (const p of procs) { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {} }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
