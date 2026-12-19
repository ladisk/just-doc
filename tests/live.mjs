// Test of live pages (--live), /_lib/ and --hc-terminal in headless Chromium. See tests/README.md.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync, copyFileSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const SP = +(process.env.LIVE_PORT || 8962), CP = +(process.env.LIVE_CDP_PORT || 9362);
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

// a request sent as it is written, so that ../ is not removed on the way
const raw = path => new Promise((resolve, reject) => {
  const s = connect(SP, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n`));
  let out = ''; s.on('data', c => out += c); s.on('end', () => resolve(out)); s.on('error', reject);
});

// the first lines of an answer only (a big file is not read to the end)
const firstLines = path => new Promise((resolve, reject) => {
  const s = connect(SP, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n`));
  let out = ''; s.on('data', c => { out += c.toString('latin1'); if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out.split('\r\n\r\n')[0]); } });
  s.on('error', reject);
});

const tmp = mkdtempSync(join(tmpdir(), 'just-doc-live-'));
// a fake hc on the PATH, so that the hc labels and the lines sent to the test terminals never reach a real hc:
// `hc get T` answers with the JSON of the file hcstate/get-T (none: no such terminal), `hc send` is noted
const noHc = join(tmp, 'nohc'), hcState = join(tmp, 'hcstate'), hcSends = join(tmp, 'hc-sends.log');
mkdirSync(noHc); mkdirSync(hcState);
writeFileSync(join(noHc, 'hc'), `#!/bin/sh
case "$1" in
  get) [ -f ${JSON.stringify(hcState)}/get-"$2" ] || exit 1; cat ${JSON.stringify(hcState)}/get-"$2" ;;
  send) [ -f ${JSON.stringify(hcState)}/fail ] && exit 1; printf '%s\\t%s\\n' "$2" "$3" >> ${JSON.stringify(hcSends)} ;;
esac
exit 0
`, { mode: 0o755 });
const procs = [];
let ws;
try {
  // 1. a folder with a page, its style sheet and script, and a file outside it
  const site = join(tmp, 'site');
  mkdirSync(join(site, 'sub'), { recursive: true });
  writeFileSync(join(tmp, 'secret.txt'), 'SECRET-OUTSIDE');
  writeFileSync(join(site, 'sub', 'style.css'), 'body { margin: 0 }');
  writeFileSync(join(site, 'sub', 'data.js'), 'window.DATA = [1, 4, 9];');
  // o.before: HTML put before the paragraph; o.noPlot: the first plot is left out
  const page = (v, o = {}) => `<!doctype html><meta charset="utf-8"><title>p</title>
<link rel="stylesheet" href="/_lib/page.css"><link rel="stylesheet" href="sub/style.css">
<script src="/_lib/plotly.min.js"></script><script src="sub/data.js"></script>
<h1 id="v">${v}</h1>
${o.before || ''}<p id="intro">${o.intro || 'The quick brown fox jumps over the lazy dog.'}</p>
<fieldset class="choice"><legend>Pick</legend><label><input type="radio" name="pick" value="A"> A</label><label><input type="radio" name="pick" value="B"> B</label></fieldset>
<label><input type="checkbox" class="toggle" name="ok"> ok</label>
<label><input type="checkbox" name="tags" value="x">x</label><label><input type="checkbox" name="tags" value="y">y</label>
<select name="many" multiple><option>m1</option><option>m2</option></select>
<form><input name="note"><textarea name="long"></textarea></form>
<p id="filler">${Array.from({ length: 45 }, (_, i) => 'filler' + i).join(' ')}</p>${o.after || ''}
${o.noPlot ? '' : '<div id="plot" class="plot"></div>'}<div id="plot2" class="plot"></div><div style="height:3000px"></div>
<script>${o.noPlot ? '' : "Plotly.newPlot('plot', [{y: window.DATA}]);"}
Plotly.newPlot('plot2', [{y: window.DATA}], {paper_bgcolor: '#ffeedd', font: {color: '#010203'}});</script>
<script type="module">
  import * as THREE from '/_lib/three/three.module.js';
  import { OrbitControls } from '/_lib/three/addons/OrbitControls.js';
  window.threeOK = typeof OrbitControls === 'function' && !!THREE.REVISION;
</script>`;
  const doc = join(site, 'page.html'), docB = join(site, 'b.html'), docC = join(site, 'c.html');
  writeFileSync(doc, page('v1'));
  writeFileSync(docB, page('b'));
  writeFileSync(docC, page('c'));
  // older times, so that a change later is seen at once
  for (const f of [doc, docB, docC]) utimesSync(f, new Date(Date.now() - 60000), new Date(Date.now() - 60000));

  // the "other machine" of --hc-machine is a second just-doc here, on port SP + 1, reached through tests/fake-ssh.py
  const RP = SP + 1, venv = join(repo, '.venv', 'bin', 'just-doc'), conf = join(tmp, 'config');
  mkdirSync(join(conf, 'just-doc'), { recursive: true });
  writeFileSync(join(conf, 'just-doc', 'config.json'), JSON.stringify({
    ssh: `python3 ${join(repo, 'tests', 'fake-ssh.py')}`,
    machines: { fake: { target: 'fakehost', 'just-doc': `${venv} --port ${RP}` } } }));
  const env = term => ({ ...process.env, PATH: `${noHc}:${process.env.PATH}`, XDG_CACHE_HOME: join(tmp, 'cache'), XDG_CONFIG_HOME: conf, HC_TERMINAL_ID: term });
  const jd = (...a) => ['run', '--project', repo, 'just-doc', ...a, '--port', String(SP), '--no-window'];
  const run = (term, ...a) => spawnSync('uv', jd(...a), { cwd: repo, env: env(term), encoding: 'utf8' });
  const base = `http://127.0.0.1:${SP}`;

  // 2. server with the live page, from terminal t1
  try { await fetch(base + '/api/tabs'); console.log(`port ${SP} is in use; set LIVE_PORT`); process.exit(1); } catch {}
  // the command returns once the page is open in a just-doc that runs in the background
  spawnSync('uv', jd(doc, '--live'), { cwd: repo, env: env('t1'), stdio: 'ignore', timeout: 60000 });
  const tabs = await until(async () => (await fetch(base + '/api/tabs')).json(), 30000);
  if (!tabs) throw new Error('server did not start');
  const tab = tabs.tabs[0];
  check('the tab is marked live', tab?.live === true, JSON.stringify(tabs));
  const at = `/live/${tab.id}/`;

  // 3. the page and its folder over HTTP
  let r = await fetch(base + at + 'page.html');
  check('live page served as text/html', r.status === 200 && /^text\/html/.test(r.headers.get('content-type')) && (await r.text()).includes('v1'));
  r = await fetch(base + at + 'sub/style.css');
  check('relative asset served as text/css', r.status === 200 && /^text\/css/.test(r.headers.get('content-type')));
  for (const p of ['../secret.txt', '%2e%2e/secret.txt', '..%2fsecret.txt', '/' + join(tmp, 'secret.txt'), 'sub/../../secret.txt']) {
    const got = await raw(at + p);
    check(`no file outside the folder: ${p.slice(0, 40)}`, /^HTTP\/1\.\d 404/.test(got) && !got.includes('SECRET-OUTSIDE'), got.split('\r\n')[0]);
  }
  check('unknown live id gives 404', (await fetch(base + '/live/nothing/page.html')).status === 404);
  for (const [p, type] of [['plotly.min.js', 'text/javascript'], ['three/three.module.js', 'text/javascript'],
                           ['three/addons/OrbitControls.js', 'text/javascript'], ['three/fast.js', 'text/javascript'], ['three/scene.js', 'text/javascript'],
                           ['phone-review.js', 'text/javascript'], ['occt/occt-import-js.js', 'text/javascript'], ['occt/occt-import-js.wasm', 'application/wasm'], ['page.css', 'text/css']]) {
    const lines = await firstLines(`/_lib/${p}`);
    check(`/_lib/${p} served as ${type}`, /^HTTP\/1\.\d 200/.test(lines) && new RegExp(`^content-type: ${type}`, "mi").test(lines), lines.replace(/\r\n/g, ' | '));
  }

  // 4. the window in headless Chromium
  const bin = ['chromium', 'google-chrome-stable', 'google-chrome', 'brave'].find(has);
  if (!bin) throw new Error('no chromium/chrome/brave found');
  procs.push(spawn(bin, ['--headless=new', '--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', `--user-data-dir=${join(tmp, 'chr')}`,
    `--remote-debugging-port=${CP}`, '--window-size=1200,800', 'about:blank'], { stdio: 'ignore' }));
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${CP}/json`)).json()).find(x => x.type === 'page'), 15000);
  if (!target) throw new Error('chromium did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const waiting = {}; const excs = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id && waiting[d.id]) waiting[d.id](d.result || d);
    if (d.method === 'Runtime.exceptionThrown') excs.push(JSON.stringify(d.params.exceptionDetails).slice(0, 300));
  };
  const cmd = (method, params = {}) => new Promise(r => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  await cmd('Page.navigate', { url: base + '/' });
  const top = async e => (await cmd('Runtime.evaluate', { expression: `(()=>{${e}})()`, returnByValue: true, awaitPromise: true })).result?.value;
  // run JS in the frame of the shown tab; w = its window, d = its document
  const ev = e => top(`const f=document.querySelector('iframe.on'); if(!f||!f.contentDocument) return null; const w=f.contentWindow, d=w.document; ${e}`);

  const ran = await until(() => ev(`return w.threeOK && !!d.querySelector('#plot .main-svg') && d.getElementById('v')?.textContent`), 20000);
  check('page runs: Plotly plot drawn, three.js and OrbitControls imported, relative script loaded', ran === 'v1', String(ran));
  check('the tab bar shows the live mark', !!(await top(`const t=document.querySelector('.tab.on i'); return t && t.textContent==='html' && !t.classList.contains('doc') && t.offsetParent!==null`)));

  // /_lib/three/touchpad.js: touchpad wheel events on an OrbitControls view (no WebGL needed)
  const pad = await ev(`return (async () => {
    const T = await import('/_lib/three/three.module.js'), { OrbitControls } = await import('/_lib/three/addons/OrbitControls.js');
    const { touchpad } = await import('/_lib/three/touchpad.js');
    const box = d.createElement('div'); box.style.cssText = 'width:600px;height:400px'; d.body.prepend(box);
    const cam = new T.PerspectiveCamera(45, 1.5, 0.1, 100); cam.position.set(0, 0, 10);
    const c = new OrbitControls(cam, box); c.update(); touchpad(c);
    const wheel = o => { const e = new w.WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, deltaMode: 0, ...o }); box.dispatchEvent(e); return e.defaultPrevented; };
    const dist = () => cam.position.distanceTo(c.target), out = {};
    out.pan = wheel({ deltaX: 30, deltaY: 20 }) && c.target.x > 0 && c.target.y < 0 && Math.abs(dist() - 10) < 1e-6;
    const before = dist(); wheel({ deltaY: -50, ctrlKey: true }); out.pinch = dist() < before && dist() > before * 0.5;
    const d2 = dist(); wheel({ deltaY: 120 }); out.wheel = dist() > d2;
    const p = cam.position.clone().sub(c.target).normalize(); wheel({ deltaX: 40, deltaY: 0, shiftKey: true });
    out.shift = p.angleTo(cam.position.clone().sub(c.target).normalize()) > 0.05;
    box.remove(); return out; })()`);
  check('touchpad.js: two-finger scroll pans as the page would scroll (target moves, distance kept)', pad?.pan === true, JSON.stringify(pad));
  check('touchpad.js: pinch zooms in by the pinch amount', pad?.pinch === true, JSON.stringify(pad));
  check('touchpad.js: a mouse wheel step is left to OrbitControls and zooms', pad?.wheel === true, JSON.stringify(pad));
  check('touchpad.js: shift + scroll turns the view', pad?.shift === true, JSON.stringify(pad));

  // /_lib/three/fast.js: 500 small meshes with 3 materials become 3 draw calls, the box stays
  const fast = await ev(`return (async () => {
    const T = await import('/_lib/three/three.module.js'), { mergeByMaterial, sharpWhenStill } = await import('/_lib/three/fast.js');
    const mats = [0, 1, 2].map(i => new T.MeshStandardMaterial({ color: i * 0x333333 }));
    const root = new T.Group(), keepMe = [];
    for (let i = 0; i < 500; i++) {
      const g = i % 7 === 0 ? new T.BoxGeometry(1, 1, 1).toNonIndexed() : new T.BoxGeometry(1, 1, 1);
      if (i % 5 === 0) g.deleteAttribute('uv');
      const m = new T.Mesh(g, mats[i % 3]);
      m.position.set(i % 10 * 2, Math.floor(i / 10) % 10 * 2, Math.floor(i / 100) * 2);
      if (i % 11 === 0) m.scale.x = -1;
      if (i === 3) keepMe.push(m);
      if (i % 2) root.add(m); else { const grp = new T.Group(); grp.position.y = 0.5; root.add(grp); grp.add(m); }
    }
    root.position.set(5, 6, 7); root.rotation.y = 0.4; root.updateMatrixWorld(true);
    const pts = o => { const v = []; o.traverse(m => { if (!m.isMesh) return; const p = m.geometry.attributes.position, q = new T.Vector3();
      for (let i = 0; i < p.count; i++) v.push(q.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld).clone()); }); return new T.Box3().setFromPoints(v); };
    const b0 = pts(root);
    const r = mergeByMaterial(root, { keep: m => keepMe.includes(m) });
    const b1 = pts(root), meshes = []; root.traverse(o => o.isMesh && meshes.push(o));
    const out = { before: r.before, after: r.after, kept: keepMe[0].parent !== null, meshes: meshes.length,
      same: b0.min.distanceTo(b1.min) < 1e-4 && b0.max.distanceTo(b1.max) < 1e-4 };
    // winding agrees with the normals everywhere, mirrored boxes included
    out.winding = meshes.filter(m => m !== keepMe[0]).every(m => { const g = m.geometry, p = g.attributes.position, n = g.attributes.normal, x = g.index.array;
      const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), nn = new T.Vector3();
      for (let i = 0; i < x.length; i += 3) { a.fromBufferAttribute(p, x[i]); b.fromBufferAttribute(p, x[i + 1]); c.fromBufferAttribute(p, x[i + 2]);
        nn.fromBufferAttribute(n, x[i]); if (b.sub(a).cross(c.sub(a)).dot(nn) <= 0) return false; } return true; });
    out.sharp = typeof sharpWhenStill === 'function';
    return out; })()`);
  check('fast.js: 500 meshes, 3 materials merge (before 500, few after)', fast?.before === 500 && fast?.after >= 3 && fast?.after <= 12 && fast.after === fast.meshes, JSON.stringify(fast));
  check('fast.js: the bounding box and winding are right, a kept mesh stays', fast?.same === true && fast?.winding === true && fast?.kept === true && fast?.sharp === true, JSON.stringify(fast));

  // Plotly follows light and dark (plotly-theme.js, served with plotly.min.js); a page's own colours win
  const look = () => ev(`const L=d.getElementById('plot')._fullLayout, M=d.getElementById('plot2')._fullLayout;
    return [L.paper_bgcolor, L.font.color, M.paper_bgcolor, M.font.color, w.getComputedStyle(d.body).backgroundColor].join(' | ')`);
  const light = await look();
  check('light: plot background transparent, dark text', /^rgba\(0,0,0,0\) \| #1f2328 \| #ffeedd \| #010203/.test(light), light);
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  const dark = await until(async () => { const v = await look(); return v?.includes('#e6edf3') && v; }, 5000);
  check('dark: plot redrawn with light text on the dark page, not white', !!dark && /^rgba\(0,0,0,0\) \| #e6edf3 \| #ffeedd \| #010203 \| rgb\(13, 17, 23\)/.test(dark), dark || await look());
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  check('light again', !!(await until(async () => (await look())?.includes('#1f2328'), 5000)));

  // 5. a change of the file loads the page again, at the same scroll position
  await ev(`w.scrollTo(0, 500); w.marker = 1; return 1`);
  writeFileSync(doc, page('v2'));
  utimesSync(doc, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const again = await until(() => ev(`return d.getElementById('v')?.textContent === 'v2' && !w.marker`), 15000);
  check('page loads again when the file changes', !!again);
  const y = await until(() => ev(`return w.scrollY`), 3000);
  check('scroll position kept', Math.abs(y - 500) < 2, String(y));

  // 6. answers: the named fields at Ctrl+Enter, for --live --wait and --live --read
  const waiter = spawn('uv', jd(doc, '--live', '--wait', '--json'), { cwd: repo, env: env('t1'), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(waiter);
  let wout = ''; waiter.stdout.on('data', c => wout += c); waiter.stderr.on('data', c => wout += c);
  let wexit = null; waiter.on('exit', c => wexit = c);
  await until(() => wout.includes('waiting for Ctrl+Enter'), 15000);
  const pill = () => ev(`return w.getComputedStyle(d.querySelector('fieldset.choice label:nth-of-type(2)')).backgroundColor`);
  const before = await pill();
  await ev(`d.querySelector('input[name=pick][value=B]').closest('label').click(); d.querySelector('input[name=ok]').click();
    d.querySelector('input[name=tags][value=y]').click(); d.querySelector('select[name=many]').options[1].selected = true;
    d.querySelector('input[name=note]').value = 'hi'; d.querySelector('textarea[name=long]').value = 'two\\nlines'; w.marker = 2;
    d.querySelector('form').requestSubmit(); return 1`);
  check('a chosen pill looks selected', (await pill()) !== before && await ev(`return d.querySelector('input[name=pick][value=B]').checked`), `${before} -> ${await pill()}`);
  await sleep(300);
  check('a form in the page is not sent', (await ev(`return w.marker`)) === 2);

  // comments: a with selected text, a with the mouse on the plot; the editor is in the card beside the mark
  const press = k => ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: '${k}', bubbles: true})); return 1`);
  const typeIn = async text => {
    const ok = await until(() => ev(`return !!d.getElementById('ed')`), 3000);
    await ev(`const e = d.getElementById('ed'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new w.Event('input'));
      e.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', bubbles: true})); return 1`);
    return !!ok;
  };
  const stored = (f = join(site, 'page.live.comments.json')) => { try { return JSON.parse(readFileSync(f, 'utf8')).annots; } catch { return []; } };
  const select = (id, from, to) => ev(`const t = d.getElementById('${id}').firstChild, r = d.createRange(); r.setStart(t, ${from}); r.setEnd(t, ${to});
    w.getSelection().removeAllRanges(); w.getSelection().addRange(r); return 1`);
  await select('intro', 4, 15);
  await press('a');
  check('a with selected text opens the editor in a card on the page, the list in the side panel', await typeIn('too informal')
    && await top(`return getComputedStyle(document.getElementById('side')).display === 'flex'`));
  check('the card is in the marks layer of the page, not in the panel', !!(await until(() => ev(`return !!d.querySelector('#__jd_marks #__jd_card .card')`), 3000))
    && !(await top(`return !!document.querySelector('#side textarea')`)));
  const c1 = await until(() => stored().find(a => a.n === 1), 5000);
  check('a text comment is saved next to the page with its anchor', c1?.kind === 'text' && c1.text === 'quick brown' && c1.comment === 'too informal'
    && c1.anchor?.id === 'intro' && c1.anchor.prefix.endsWith('The ') && c1.anchor.suffix.startsWith(' fox') && !!c1.anchor.selector, JSON.stringify(c1));
  check('the HTML file is not changed', !readFileSync(doc, 'utf8').includes('too informal'));
  await press('Escape');
  await ev(`d.getElementById('plot').scrollIntoView({block: 'center'}); const r = d.getElementById('plot').getBoundingClientRect();
    d.body.dispatchEvent(new w.MouseEvent('mousemove', {clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true})); return 1`);
  await press('a');
  check('a with the mouse on the plot opens the editor', await typeIn('peak here?'));
  const c2 = await until(() => stored().find(a => a.n === 2), 5000);
  check('an element comment on the plot is anchored to its id, with the point', c2?.kind === 'element' && c2.comment === 'peak here?'
    && c2.anchor?.id === 'plot' && c2.anchor.at?.length === 2 && Math.abs(c2.anchor.at[0] - 0.5) < 0.05, JSON.stringify(c2));
  check('both are marked over the page, outside its layout', !!(await until(() => ev(`return d.querySelectorAll('#__jd_marks [data-id]').length === 2`), 3000)));
  check('the page narrows for the panel', !!(await top(`return document.querySelector('iframe.on').getBoundingClientRect().width <= innerWidth - 340`)));
  check('with the panel open the plot fills the page (page.css), with no sideways scrolling', !!(await until(() => ev(
    `const W = d.documentElement.clientWidth; return Math.abs(d.getElementById('plot').getBoundingClientRect().width - (W - 40)) < 2
      && d.documentElement.scrollWidth <= W && d.getElementById('intro').getBoundingClientRect().width <= 960`), 5000)),
    await ev(`return [d.documentElement.clientWidth, d.documentElement.scrollWidth, d.getElementById('plot').getBoundingClientRect().width]`));
  check('the plot still runs', !!(await ev(`return !!d.querySelector('#plot .main-svg') && typeof d.getElementById('plot')._fullLayout === 'object'`)));
  // the key bar at the bottom, as in the PDF viewer
  check('the key bar spans the window at the bottom; page and panel end above it', !!(await top(`const f = document.getElementById('foot').getBoundingClientRect(),
    p = document.querySelector('iframe.on').getBoundingClientRect(), s = document.getElementById('side').getBoundingClientRect();
    return f.width === innerWidth && Math.abs(f.bottom - innerHeight) < 1 && p.bottom <= f.top + 0.5 && s.bottom <= f.top + 0.5
      && /hand over/.test(document.getElementById('foot').textContent) && !document.querySelector('#side kbd + kbd')`)));
  await press('?');
  check('? opens the list of live keys', !!(await top(`return document.getElementById('help').classList.contains('open')`)));
  await press('/');
  await top(`const q = document.getElementById('hq'); q.value = 'undo'; q.dispatchEvent(new Event('input')); return 1`);
  check('/ filters it', (await top(`return [...document.querySelectorAll('#help tr')].filter(t => !t.hidden).length`)) === 1);
  await top(`const q = document.getElementById('hq'); q.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    q.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); return 1`);
  check('Esc clears and closes it', !(await top(`return document.getElementById('help').classList.contains('open')`)));
  await press('q');
  check('q asks before it quits', /stop just-doc/.test(await top(`return document.getElementById('fhint').textContent`)));
  await press('n');
  check('a key other than y keeps just-doc', (await top(`return document.getElementById('fhint').textContent`)) === '' && (await fetch(base + '/api/tabs')).ok);
  await ev(`d.querySelector('textarea[name=long]').dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
  check('Ctrl+Enter ends --live --wait', (await until(() => wexit !== null, 15000)) && wexit === 0, wout.slice(-300));
  const want = { pick: 'B', ok: true, tags: ['y'], many: ['m2'], note: 'hi', long: 'two\nlines' };
  const parsed = t => { try { return JSON.parse(t.slice(t.indexOf('{'))); } catch { return null; } };
  const got = parsed(wout);
  check('--live --wait --json gives the answers', JSON.stringify(got?.answers?.answers) === JSON.stringify(want) && got?.answers?.round === 1, wout.slice(-300));
  check('--live --wait --json gives both comments with their anchors',
    got?.comments?.length === 2 && got.comments[0].anchor?.id === 'intro' && got.comments[1].anchor?.id === 'plot', wout.slice(-600));
  check('the window says it was handed over', /Handed over 2 open comment\(s\) and 6 answer/.test(await top(`return document.getElementById('toast').textContent`) || ''));
  let rd = run('t1', doc, '--live', '--read', '--json');
  check('--live --read --json prints the last answers', rd.status === 0 && JSON.stringify(parsed(rd.stdout)?.answers?.answers) === JSON.stringify(want), rd.stdout + rd.stderr);
  rd = run('t1', doc, '--live', '--read');
  check('--live --read prints the comments with their anchors and the answers',
    rd.status === 0 && /\[1\] #intro/.test(rd.stdout) && /text: +quick brown/.test(rd.stdout) && /\[2\] #plot/.test(rd.stdout)
    && /comment: peak here\?/.test(rd.stdout) && /answers \(round 1/.test(rd.stdout), rd.stdout + rd.stderr);
  check('answers are kept next to the page', existsSync(join(site, 'page.answers.json')));
  const rn = run('t1', docB, '--live', '--read');
  check('--live --read without comments or answers says so', rn.status === 0 && /no answers yet/.test(rn.stdout), rn.stdout + rn.stderr);

  // a reply from the agent shows in the panel
  const rp = run('t1', doc, '--live', '--reply', '1', 'made it formal', '--from', 'bot');
  check('--live --reply succeeds', rp.status === 0, rp.stdout + rp.stderr);
  const pillOf = id => top(`return document.querySelector('.it[data-id="${id}"] .st')?.textContent`);
  check('the panel shows comment 1 as a new reply, in blue', !!(await until(async () => (await pillOf(c1.id)) === 'new reply'
    && await top(`return document.querySelector('.it[data-id="${c1.id}"]').classList.contains('new')`), 8000)));
  await top(`document.querySelector('.it[data-id="${c1.id}"]').click(); return 1`);
  check('selecting it makes it answered, no longer new', await pillOf(c1.id) === 'answered'
    && !(await top(`return document.querySelector('.it[data-id="${c1.id}"]').classList.contains('new')`)));
  check('a comment handed over and read by the assistant, with no reply, says when', /^seen \d\d:\d\d, no reply$/.test(await pillOf(c2.id)), await pillOf(c2.id));
  const open = () => top(`return [...document.querySelectorAll('.it')].map(r => r.classList.contains('open'))`);
  await press('z'); await press('R');
  check('zR opens all rows', (await open()).every(Boolean) && (await open()).length === 2);
  await press('z'); await press('M');
  check('zM closes all rows, also the selected one', (await open()).every(x => !x));
  await press('z'); await press('a');
  check('za opens the selected row', JSON.stringify(await open()) === '[true,false]');
  check('the card of the selected comment shows its reply', await ev(`return /bot replied/.test(d.querySelector('#__jd_card .card')?.textContent) && /made it formal/.test(d.querySelector('#__jd_card .card').textContent)`));
  await press('C');
  check('C hides the marks, the selected one stays', await ev(`const m = [...d.querySelectorAll('#__jd_hl .m')]; return m.length > 0 && m.every(x => x.classList.contains('on'))`));
  await press('C');
  check('C shows them again', await ev(`return d.querySelectorAll('#__jd_hl [data-id]').length === 2`));

  // the page changes: new text before the paragraph (also with the quote in it), the plot removed
  await ev(`w.marker = 3; return 1`);
  writeFileSync(doc, page('v2', { before: '<section><p>A quick brown fox elsewhere.</p></section>', noPlot: true }));
  utimesSync(doc, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  check('page loads again', !!(await until(() => ev(`return !w.marker && !d.getElementById('plot') && !!d.querySelector('section')`), 15000)));
  const where1 = await until(() => ev(`const m = d.querySelector('#__jd_marks [data-id="${c1.id}"]'); if (!m) return null;
    const p = d.getElementById('intro').getBoundingClientRect(), b = m.getBoundingClientRect();
    return Math.abs(b.top - p.top) < 12`), 5000);
  check('the text comment stays on its paragraph (by id), not on the same words elsewhere', !!where1);
  const det = await until(() => stored().find(a => a.n === 2)?.detached === true, 5000);
  check('the comment on the removed plot is kept as detached', !!det && stored().length === 2, JSON.stringify(stored()));
  check('the panel lists it as not found on the page', !!(await until(() => top(`return /not found on the page/.test(document.querySelector('.it[data-id="${c2.id}"] .l1')?.textContent)`), 3000)));
  rd = run('t1', doc, '--live', '--read');
  check('--live --read says it is detached', /\(detached/.test(rd.stdout), rd.stdout);
  // x marks the selected comment done; it leaves the list at the next Ctrl+Enter, D shows it again
  await ev(`d.getElementById('intro').scrollIntoView(); return 1`);
  await top(`document.querySelector('.it[data-id="${c1.id}"]').click(); return 1`);
  await press('x');
  check('x marks it done (done ✓), at once and not as news', !!(await until(async () => (await pillOf(c1.id)) === 'done ✓', 5000)));
  await press('Escape');
  const rowsNow = () => top(`return document.querySelectorAll('.it').length`);
  check('a done comment stays in the list until the next Ctrl+Enter', (await rowsNow()) === 2);
  await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
  check('Ctrl+Enter files it: it leaves the list and the page', !!(await until(async () => (await rowsNow()) === 1, 5000))
    && /1 done . D shows them/.test(await top(`return document.getElementById('archive').textContent`))
    && await ev(`return d.querySelectorAll('#__jd_hl [data-id]').length === 0`), `${await rowsNow()} ${await top(`return document.getElementById('toast').textContent + document.getElementById('archive').textContent`)}`);
  await press('D');
  check('D shows the done comment in the list again, as in the PDF viewer not on the page', (await rowsNow()) === 2 && await top(`return document.querySelector('.it.done .st')?.textContent === 'done ✓'`));
  await press('D');
  check('D hides it again', (await rowsNow()) === 1);

  // 6b. what changed: m, M, gb, gh and the change in the list
  const SHOTS = process.env.SHOTS;
  const shot = async name => { if (!SHOTS) return; mkdirSync(SHOTS, { recursive: true });
    writeFileSync(join(SHOTS, name), Buffer.from((await cmd('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  const fchg = () => top(`return document.getElementById('fchg').textContent`);
  const toastText = () => top(`return document.getElementById('toast').textContent`);
  await ev(`d.getElementById('intro').scrollIntoView(); return 1`);
  await select('intro', 35, 43);
  await press('a');
  check('a comment on "lazy dog" for the changes', await typeIn('dog or cat?'));
  const c3 = await until(() => stored().find(a => a.comment === 'dog or cat?'), 5000);
  await press('Escape');
  await press('M');
  check('M on a page that is not in git says so', !!(await until(async () => /not in git/.test(await toastText()), 5000)) && (await fchg()) === '', await toastText());
  await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
  const rounds3 = await until(async () => { const j = await (await fetch(`${base}/api/rounds?d=${tab.id}`)).json(); return j.rounds.length >= 3 && j.rounds; }, 5000);
  check('Ctrl+Enter keeps the text of the round on the server', !!rounds3 && (await (await fetch(`${base}/api/was?d=${tab.id}&n=${rounds3?.length}`)).json()).text.includes('A quick brown fox elsewhere.'));
  check('and the page of the round, served in the folder of the page',
    (await (await fetch(`${base}${at}.jd-round${rounds3?.length}.html`)).text()).includes('jumps over the lazy dog'));
  check('a round that is not kept gives 404', (await fetch(`${base}${at}.jd-round99.html`)).status === 404 && (await fetch(`${base}/api/was?d=${tab.id}&n=99`)).status === 404);
  await press('m');
  check('m right after a hand-over: no changes', !!(await until(async () => /^no changes since the last hand-over/.test(await fchg()), 5000)), await fchg());
  await press('m');
  check('m again hides the marks', !!(await until(async () => (await fchg()) === '', 3000)));
  await press('m');
  await until(async () => /no changes/.test(await fchg()), 5000);
  // the page is changed: a sentence changed in two places, a paragraph removed, new text far from the comment
  writeFileSync(doc, page('v2', { noPlot: true, intro: 'The quick brown fox leaps over the lazy cat.', after: '<h2 id="newh">Brand new closing words here</h2>', noSection: true }));
  utimesSync(doc, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const marked = await until(() => ev(`return !!d.getElementById('newh') && d.querySelectorAll('#__jd_hl .chg').length >= 3`), 15000);
  check('the marks stay on when the page is loaded again', !!marked);
  const info = await fchg();
  check('the key bar counts the changes and the one nobody asked for', /^4 changes since the last hand-over · 1 not asked for$/.test(info), info);
  const classes = await ev(`const m = [...d.querySelectorAll('#__jd_hl .chg')]; return { cut: m.filter(x => x.classList.contains('cut')).length,
    own: m.filter(x => x.classList.contains('own')).length, all: m.length, comments: d.querySelectorAll('#__jd_hl [data-id]').length }`);
  check('a thin red mark where text was removed, one wavy mark, the others plain blue', classes.cut === 1 && classes.own === 1 && classes.all === 4, JSON.stringify(classes));
  const under = await ev(`const g = [...d.querySelectorAll('#__jd_hl .chg:not(.cut):not(.own)')][0], r = g.getBoundingClientRect(), i = d.getElementById('intro').getBoundingClientRect();
    return r.top >= i.top - 2 && r.bottom <= i.bottom + 2 && w.getComputedStyle(g).backgroundImage.includes('gradient')`);
  check('a change is a blue line under the new words, on their line', under === true);
  check('the list says how many changes have no comment', !!(await until(() => top(`return /2 changes without a comment · 2 to look at/.test(document.querySelector('.grp.chgs')?.textContent || '')`), 3000)),
    await top(`return document.querySelector('#list').innerText`));
  await shot('1-changes.png');
  // n goes through the comments, then the changes with no comment
  const cardText = () => ev(`return d.querySelector('#__jd_card .card')?.textContent || ''`);
  let seenChange = false;
  for (let i = 0; i < 8 && !seenChange; i++) { await press('n'); seenChange = /not asked for/.test(await cardText()); }
  check('n reaches a change that no comment is near: a card with the new text and "not asked for"', seenChange && /Brand new closing words here/.test(await cardText()), await cardText());
  check('its card shows the old words struck out and the new ones: del / ins', await ev(`return !!d.querySelector('#__jd_card .card ins') && d.querySelector('#__jd_card .card').classList.contains('own')`));
  check('its row in the list is marked', !!(await top(`return !!document.querySelector('.it.chg.on .st.chg')`)));
  await shot('2-change-card.png');
  await press('a');
  check('a on it opens the field', await typeIn('why this heading?'));
  const c4 = await until(() => stored().find(a => a.comment === 'why this heading?'), 5000);
  check('a comment on a change is saved with the text as it was (nothing, it is new)', c4?.change === '' && /Brand new closing words/.test(c4.text) && c4.kind === 'text', JSON.stringify(c4));
  // the first stretch of changes: the removed paragraph, the sentence changed near the comment
  await press('Escape');
  let first = false;
  for (let i = 0; i < 8 && !first; i++) { await press('n'); first = /near your comment/.test(await cardText()); }
  check('n reaches the changes near your comment, with their words', first && /leaps/.test(await cardText()) && /jumps/.test(await cardText()), await cardText());
  await press('a');
  check('a on the removed text comments on the place', await typeIn('why gone?'));
  const c5 = await until(() => stored().find(a => a.comment === 'why gone?'), 5000);
  check('a comment on removed text has no text and keeps the words as they were', c5?.change === 'A quick brown fox elsewhere.' && c5.text === '' && c5.kind === 'element', JSON.stringify(c5));
  rd = run('t1', doc, '--live', '--read');
  check('--live --read prints a comment on a change and on removed text', /removed: +A quick brown fox elsewhere\./.test(rd.stdout)
    && /a comment on a change: before it, the text was: \(nothing, it is new\)/.test(rd.stdout), rd.stdout);
  await press('z'); await press('R');
  await shot('5-list-open.png');
  await press('z'); await press('M');
  await press('Escape');
  // gb: the page as it was at the last hand-over, in place of the page
  await press('g'); await press('b');
  const old = await until(() => top(`const f = document.querySelector('iframe.ol'); return f?.contentDocument?.getElementById('intro')?.textContent`), 8000);
  check('gb shows the page as it was at the last hand-over, read only', old === 'The quick brown fox jumps over the lazy dog.', String(old));
  check('the key bar says so', /the page as it was at the last hand-over · gb: as it is now/.test(await fchg()), await fchg());
  await press('a');
  check('a on the old page is refused', /read only/.test(await toastText()) && !(await top(`return !!document.querySelector('iframe.ol')?.contentDocument?.getElementById('ed')`)));
  await shot('3-old-page.png');
  await press('g'); await press('b');
  check('gb again goes back to the page', !(await top(`return !!document.querySelector('iframe.ol')`)));
  await press('g'); await press('b'); await sleep(500);
  await press('Escape');
  check('Esc goes back too', !(await top(`return !!document.querySelector('iframe.ol')`)));
  // gh: the rounds
  await press('g'); await press('h');
  check('gh opens the history, newest round first, with the changes so far', !!(await until(() => top(`const t = document.getElementById('hist').innerText;
    return document.getElementById('hist').classList.contains('open') && /Round 3/.test(t) && /changes so far/i.test(t) && /leaps/.test(t) && /Brand new closing words here/.test(t)`), 8000)),
    await top(`return document.getElementById('hist').innerText`));
  check('it says what you handed over', /you handed over/i.test(await top(`return document.getElementById('hist').innerText`)));
  await shot('4-history.png');
  await press('j');
  check('j moves to the round before', await top(`return /Round 2/.test(document.querySelector('.hr.on .hh')?.textContent)`));
  await press('Enter');
  const end2 = await until(() => top(`const f = document.querySelector('iframe.ol'); return f?.contentDocument?.getElementById('intro')?.textContent`), 8000);
  check('Enter shows the page at the end of that round (the next hand-over)', end2 === 'The quick brown fox jumps over the lazy dog.' && /at the end of round 2/.test(await fchg()), `${end2} ${await fchg()}`);
  await press('Escape');
  await press('g'); await press('h');
  await press('Escape');
  check('Esc closes the history', !(await top(`return document.getElementById('hist').classList.contains('open')`)));
  // M: against the last commit of a page in a git repository
  const gsite = join(tmp, 'gsite'), gdoc = join(gsite, 'g.html');
  mkdirSync(gsite);
  const git = (...a) => spawnSync('git', ['-C', gsite, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(gdoc, '<!doctype html><meta charset="utf-8"><h1>g</h1><p id="p">One two three four five.</p><p>Second paragraph here.</p>');
  git('add', 'g.html'); git('commit', '-q', '-m', 'one');
  writeFileSync(gdoc, '<!doctype html><meta charset="utf-8"><h1>g</h1><p id="p">One twoo three four five six.</p><p>Second paragraph here.</p>');
  run('t1', gdoc, '--live');
  const gid = await until(async () => (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'g.html')?.id, 10000);
  await top(`document.querySelectorAll('.tab').forEach(t => t.textContent.includes('g.html') && t.click()); return 1`);
  await until(() => ev(`return !!d.getElementById('__jd_marks') && d.getElementById('p')?.textContent.includes('six')`), 15000);
  await press('M');
  check('M marks what is not as it was at the last commit', !!(await until(async () => /^2 changes since the last commit · 2 not asked for$/.test(await fchg()), 15000)), await fchg());
  await press('g'); await press('b');
  const goldt = await until(() => top(`return document.querySelector('iframe.ol')?.contentDocument?.getElementById('p')?.textContent`), 8000);
  check('gb after M shows the page of the last commit', goldt === 'One two three four five.', String(goldt));
  await press('Escape');
  await press('M');
  check('M again hides the marks', !!(await until(async () => (await fchg()) === '', 3000)));
  git('commit', '-q', '-a', '-m', 'two');
  await press('M');
  check('M with nothing changed since the commit says so', !!(await until(async () => /^no changes since the last commit/.test(await fchg()), 15000)), await fchg());
  await press('M');
  await fetch(`${base}/api/close?d=${gid}`, { method: 'POST' });
  await until(async () => (await (await fetch(base + '/api/tabs')).json()).tabs.length === 1, 5000);
  await top(`document.querySelectorAll('.tab').forEach(t => t.textContent.includes('page.html') && t.click()); return 1`);

  // --shot: a picture of the page as it looks live, without the window
  const png = join(tmp, 'shot.png');
  const sh = spawnSync(venv, [doc, '--shot', png, '--size', '900x700'], { env: env('t1'), encoding: 'utf8', timeout: 120000 });
  const head = existsSync(png) ? readFileSync(png).subarray(0, 24) : Buffer.alloc(0);
  check('--shot saves a PNG of the size asked for', sh.status === 0 && head.subarray(1, 4).toString() === 'PNG'
    && head.readUInt32BE(16) === 900 && head.readUInt32BE(20) === 700, sh.stdout + sh.stderr);
  check('--shot opens no tab', (await (await fetch(base + '/api/tabs')).json()).tabs.length === 1);
  const noBrowser = /^just-doc: no browser to take a screenshot here; check the layout in the HTML\n$/;
  let ns = spawnSync(venv, [doc, '--shot', join(tmp, 'x.png')], { env: { ...env('t1'), PATH: '/nonexistent' }, encoding: 'utf8' });
  check('--shot without a browser: status 1 and one clear line', ns.status === 1 && noBrowser.test(ns.stderr), ns.stderr);
  const fake = join(tmp, 'fakebin');
  mkdirSync(fake);
  writeFileSync(join(fake, 'chromium'), '#!/bin/sh\necho "no usable sandbox" >&2\nexit 1\n', { mode: 0o755 });
  ns = spawnSync(venv, [doc, '--shot', join(tmp, 'x.png')], { env: { ...env('t1'), PATH: fake }, encoding: 'utf8' });
  check('--shot with a browser that cannot start: the same line', ns.status === 1 && noBrowser.test(ns.stderr), ns.stderr);

  // 7. --hc-terminal: the last document opened or changed from a terminal
  run('t1', docB, '--live');
  run('t2', docC, '--live');
  const ids = Object.fromEntries((await (await fetch(base + '/api/tabs')).json()).tabs.map(t => [t.name, t.id]));
  check('three live tabs', Object.keys(ids).length === 3, JSON.stringify(ids));
  // the bar shows the tabs of the shown group (t2: c.html) and one row in the list for the other (t1: two tabs)
  check('every live tab has the HTML mark, blue', !!(await until(() => top(
    `const t = [...document.querySelectorAll('.tab')]; return t.filter(x => x.classList.contains('on')).length === 1 && t.every(x => x.querySelector('i')?.textContent === 'html' && !x.querySelector('i.doc'))
      && !!document.querySelector('.grow.cur') && document.querySelector('.grow:not(.cur) .n')?.textContent === '2'`), 5000)));
  // no hyprctl on the PATH, so no real window is raised
  const hc = term => spawnSync(venv, ['--hc-terminal', term, '--port', String(SP)],
    { env: { HOME: process.env.HOME, PATH: '/nonexistent', XDG_CACHE_HOME: join(tmp, 'cache') }, encoding: 'utf8' });
  const focus = async () => (await (await fetch(base + '/api/tabs')).json()).focus;
  await top(`document.querySelectorAll('.tab')[0].click(); return 1`);
  let h = hc('t1');
  check('--hc-terminal t1 succeeds', h.status === 0, h.stderr || h.stdout);
  check('--hc-terminal t1 selects the document opened last from t1', await focus() === ids['b.html']);
  check('the window shows that tab', !!(await until(() => top(`return document.querySelector('.tab.on')?.dataset.name === 'b.html'`), 5000)));
  writeFileSync(doc, page('v3'));
  h = hc('t1');
  check('--hc-terminal t1 then selects the document changed last', h.status === 0 && await focus() === ids['page.html']);
  h = hc('t2');
  check('--hc-terminal t2 selects its own document', h.status === 0 && await focus() === ids['c.html']);
  h = hc('t99');
  check('--hc-terminal for an unknown terminal fails cleanly',
    h.status === 1 && /no open document from terminal t99/.test(h.stderr) && !h.stdout, `${h.status} ${h.stderr} ${h.stdout}`);

  // 8. --hc-machine: a live page of "another machine", here a second just-doc reached through tests/fake-ssh.py
  const rdoc = join(site, 'remote.html');
  writeFileSync(rdoc, page('r1'));
  utimesSync(rdoc, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  spawnSync(venv, [rdoc, '--live', '--no-window', '--port', String(RP)],
    { env: { ...env('t5'), WAYLAND_DISPLAY: '', DISPLAY: '' }, stdio: 'ignore', timeout: 60000 });
  await until(async () => (await fetch(`http://127.0.0.1:${RP}/api/tabs`)).ok, 15000);
  const pr = spawnSync(venv, ['--hc-terminal', 't5', '--print', '--port', String(RP)], { encoding: 'utf8' });
  const printed = (() => { try { return JSON.parse(pr.stdout); } catch { return null; } })();
  check('--print gives the port and address of the page', pr.status === 0 && printed?.port === RP && printed?.live
    && printed?.url === `/live/${printed?.id}/remote.html`, pr.stdout + pr.stderr);
  const none = spawnSync(venv, ['--hc-terminal', 't77', '--print', '--port', String(RP)], { encoding: 'utf8' });
  check('--print for an unknown terminal fails cleanly', none.status === 1 && !none.stdout, none.stdout + none.stderr);
  // --list and --doc: every page of a terminal, newest first, and one of them by id
  const ls = spawnSync(venv, ['--hc-terminal', 't1', '--list', '--port', String(SP)], { encoding: 'utf8' });
  const listed = ls.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  check('--list prints the pages of the terminal, newest first',
    ls.status === 0 && listed.length === 2 && listed[0].name === 'page.html' && listed[1].name === 'b.html'
    && listed[0].time >= listed[1].time && listed.every(d => d.id && d.path && d.live === true && d.port === SP), ls.stdout + ls.stderr);
  const lsNone = spawnSync(venv, ['--hc-terminal', 't99', '--list', '--port', String(SP)], { encoding: 'utf8' });
  check('--list for an unknown terminal fails cleanly', lsNone.status === 1 && !lsNone.stdout, lsNone.stdout + lsNone.stderr);
  h = spawnSync(venv, ['--hc-terminal', 't1', '--doc', ids['b.html'], '--port', String(SP)],
    { env: { HOME: process.env.HOME, PATH: '/nonexistent', XDG_CACHE_HOME: join(tmp, 'cache') }, encoding: 'utf8' });
  check('--doc shows that page and not the latest', h.status === 0 && await focus() === ids['b.html'], h.stderr || h.stdout);
  h = spawnSync(venv, ['--hc-terminal', 't1', '--doc', ids['c.html'], '--port', String(SP)],
    { env: { HOME: process.env.HOME, PATH: '/nonexistent', XDG_CACHE_HOME: join(tmp, 'cache') }, encoding: 'utf8' });
  check('--doc of a page of another terminal fails cleanly', h.status === 1 && !h.stdout, h.stderr);
  const hcm = (term, machine) => spawnSync(venv, ['--hc-terminal', term, '--hc-machine', machine, '--port', String(SP)],
    { env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: conf, XDG_CACHE_HOME: join(tmp, 'cache') },
      encoding: 'utf8', timeout: 60000 });
  h = hcm('t5', 'fake');
  check('--hc-machine succeeds', h.status === 0, h.stderr || h.stdout);
  const rt = (await (await fetch(base + '/api/tabs')).json());
  const rtab = rt.tabs.find(t => t.remote === 'fake');
  check('a remote tab, named with its machine, is shown', !!rtab && rtab.name === 'fake: remote.html' && rt.focus === rtab.id, JSON.stringify(rtab));
  const rran = await until(() => ev(`return w.threeOK && !!d.querySelector('#plot .main-svg') && d.getElementById('v')?.textContent`), 20000);
  check('remote page runs through the forward (/_lib/, relative script)', rran === 'r1', String(rran));
  check('the remote tab shows the machine and the live mark',
    !!(await top(`const t=document.querySelector('.tab.on'); return t && t.dataset.name === 'fake: remote.html' && t.querySelector('.nm')?.textContent === 'fake: remote' && t.querySelector('i')?.textContent==='html'`)));
  await ev(`w.marker = 1; return 1`);
  writeFileSync(rdoc, page('r2'));
  utimesSync(rdoc, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  check('remote page loads again when its file changes', !!(await until(() => ev(`return d.getElementById('v')?.textContent === 'r2' && !w.marker`), 20000)));
  // a comment on a remote page is kept on its machine (once the window has read its comments)
  check('the remote page is ready for comments', !!(await until(() => ev(`return !!d.getElementById('__jd_marks')`), 30000)));
  // a second try: the keys work once the page has loaded, which is slow through the test's forwarder
  let typed = false;
  for (let i = 0; i < 2 && !typed; i++) {
    await select('intro', 4, 9);
    await press('a');
    typed = await typeIn('remote note');
  }
  const why = await top(`return JSON.stringify([document.getElementById('toast').textContent, document.getElementById('side').innerText.slice(0, 200)])`);
  const rc = await until(() => { const r = spawnSync(venv, [rdoc, '--live', '--read', '--json'], { encoding: 'utf8' });
    return (parsed(r.stdout)?.comments || []).find(a => a.comment === 'remote note'); }, 8000);
  check('a comment on a remote page is saved there, with its anchor', rc?.anchor?.id === 'intro' && rc.text === 'quick' && rc.n === 1, `${typed} ${why} ${JSON.stringify(rc)}`);
  const rrp = spawnSync(venv, [rdoc, '--live', '--reply', '1', 'seen remotely', '--from', 'bot', '--port', String(RP)], { encoding: 'utf8' });
  check('a reply on the remote machine reaches the panel here', rrp.status === 0 && !!(await until(() => top(
    `return document.querySelector('.it[data-id="${rc?.id}"] .st')?.textContent === 'new reply'`), 10000)), rrp.stdout + rrp.stderr);
  check('the remote comment is marked in the page', !!(await until(() => ev(`return d.querySelectorAll('#__jd_marks [data-id]').length === 1`), 3000)));
  // answers of a remote page are kept on its machine and read there
  await ev(`d.querySelector('input[name=note]').value = 'from afar'; d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
  const far = await until(() => { const r = spawnSync(venv, [rdoc, '--live', '--read', '--json'], { encoding: 'utf8' });
    return r.status === 0 && parsed(r.stdout)?.answers?.answers?.note === 'from afar' && parsed(r.stdout); }, 8000);
  check('Ctrl+Enter in a remote page saves its answers there', far?.answers?.answers?.note === 'from afar', JSON.stringify(far));
  // a PDF of "another machine": shown by the viewer here, its requests go on there, Ctrl+Enter ends its --wait
  const rpdf = join(site, 'remote.pdf');
  spawnSync(join(repo, '.venv', 'bin', 'python'), ['-c', 'import sys; from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(300, 200); w.write(sys.argv[1])', rpdf]);
  const pdfWaiter = spawn(venv, [rpdf, '--wait', '--json', '--no-window', '--port', String(RP)],
    { env: { ...env('t6'), WAYLAND_DISPLAY: '', DISPLAY: '' }, stdio: ['ignore', 'pipe', 'ignore'] });
  procs.push(pdfWaiter);
  let waited = ''; pdfWaiter.stdout.on('data', c => waited += c);
  let ended = false; pdfWaiter.on('exit', () => ended = true);
  await until(async () => spawnSync(venv, ['--hc-terminal', 't6', '--print', '--port', String(RP)], { encoding: 'utf8' }).status === 0, 15000);
  h = hcm('t6', 'fake');
  check('--hc-machine shows a PDF of the other machine', h.status === 0, h.stderr || h.stdout);
  const ptab = (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.remote === 'fake' && t.name === 'fake: remote.pdf');
  check('the remote PDF tab is not live and has no src', !!ptab && ptab.live === false && !ptab.src, JSON.stringify(ptab));
  const pq = `?d=${ptab?.id}`;
  r = await fetch(base + '/doc' + pq);
  check('/doc of the remote PDF comes from the other machine', r.status === 200 && (await r.text()).startsWith('%PDF'), String(r.status));
  r = await fetch(base + '/api/info' + pq);
  check('/api/info of the remote PDF names it', (await r.json()).name === 'remote.pdf');
  r = await fetch(base + '/api/annotations' + pq, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ annots: [{ id: 'a1', page: 1, text: 'x', comment: 'pdf note', rects: [[10, 10, 50, 20]], color: 'yellow', ts: 1 }] }) });
  check('a comment on the remote PDF is accepted', r.status === 200, String(r.status));
  const pc = spawnSync(venv, [rpdf, '--read', '--json', '--port', String(RP)], { encoding: 'utf8' });
  check('the comment on the remote PDF is saved on its machine', pc.stdout.includes('"comment": "pdf note"'), pc.stdout + pc.stderr);
  r = await fetch(base + '/api/done' + pq, { method: 'POST' });
  check('Ctrl+Enter on the remote PDF reaches its --wait', r.status === 200 && !!(await until(async () => ended, 10000)) && /pdf note/.test(waited), `${r.status} ${waited}`);
  check('the remote PDF opens in the viewer here', !!(await top(`const f=[...document.querySelectorAll('iframe')].find(f=>f.src.includes('view?d=${ptab?.id}')); return !!f`)));
  h = hcm('t77', 'fake');
  check('--hc-machine for an unknown terminal fails cleanly', h.status === 1 && /no open document/.test(h.stderr) && !h.stdout, `${h.status} ${h.stderr}`);

  // 8. <jd-scene>: a model of two parts (STL and STEP), a comment pinned to a point of its surface
  copyFileSync(join(repo, 'tests', 'data', 'part.stl'), join(site, 'housing.stl'));
  copyFileSync(join(repo, 'tests', 'data', 'box.step'), join(site, 'cover.step'));
  const sceneDoc = join(site, 'scene.html');
  writeFileSync(sceneDoc, `<!doctype html><meta charset="utf-8"><title>scene</title>
<link rel="stylesheet" href="/_lib/page.css"><script type="module" src="/_lib/three/scene.js"></script>
<h1>Scene</h1>
<jd-scene id="bracket"><script type="application/json">{"parts": [{"src": "housing.stl", "name": "housing"},
  {"src": "cover.step", "name": "cover", "colour": "#e15759", "opacity": 0.7}], "units": "mm", "height": 420}</script></jd-scene>
<p id="after">after the model</p>`);
  utimesSync(sceneDoc, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  run('t7', sceneDoc, '--live');
  const S = e => ev(`const sc = d.querySelector('jd-scene'); if (!sc) return null; ${e}`);
  const here = await until(() => S(`return sc.dataset.state`), 20000);
  check('jd-scene is defined and builds its view', here === 'loading' || here === 'ready', String(here));
  const state = await until(() => S(`return sc.dataset.state === 'ready' || sc.dataset.state === 'error' ? sc.dataset.state : null`), 40000);
  const infos = await S(`return sc.partInfo()`);
  check('an STL part and a STEP part load (parallel, in the list)', state === 'ready' && infos?.length === 2 && infos.every(p => p.status === 'ready')
    && infos[0].name === 'housing' && infos[1].name === 'cover' && infos[1].colour === '#e15759', JSON.stringify([state, infos]));
  check('the view buttons and the section are above the view, the part list is a column inside it', !!(await S(`const k = [...sc.children].filter(c => c.localName !== 'script').map(c => c.className); return k[0].includes('controls') && k[1].includes('view') && sc.querySelector('.view > .jd-parts') && sc.querySelectorAll('.jd-row').length === 2`)));
  check('the canvas is drawn (not empty)', !!(await S(`const c = sc.querySelector('canvas'), g = document.createElement('canvas'); g.width = c.width; g.height = c.height;
    const x = g.getContext('2d'); x.drawImage(c, 0, 0); const px = x.getImageData(0, 0, g.width, g.height).data; const first = px.slice(0, 4).join();
    for (let i = 0; i < px.length; i += 4) if (px.slice(i, i + 4).join() !== first) return true; return false`)));
  // the point under the pointer: the middle of the view
  const mid = await S(`const r = sc.querySelector('canvas').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]`);
  await ev(`w.dispatchEvent(new w.MouseEvent('mousemove', {clientX: ${mid[0]}, clientY: ${mid[1]}, bubbles: true})); return 1`);
  const picked = await S(`return sc.pick(${mid[0]}, ${mid[1]})`);
  check('pick gives part, point and normal in model units', !!picked && ['housing', 'cover'].includes(picked.part) && picked.point.length === 3
    && picked.normal.length === 3 && picked.units === 'mm', JSON.stringify(picked));
  await press('a');
  await typeIn('what is this edge?');
  const sceneFile = join(site, 'scene.live.comments.json');
  const sc1 = await until(() => stored(sceneFile).find(a => a.comment === 'what is this edge?'), 8000);
  check('a over the model saves a comment with the point of the surface', sc1?.anchor?.id === 'bracket' && sc1.anchor.scene?.point?.length === 3
    && sc1.anchor.scene.normal?.length === 3 && ['housing', 'cover'].includes(sc1.anchor.scene.part) && sc1.anchor.scene.units === 'mm', JSON.stringify(sc1));
  const rect = await until(() => S(`return sc.markRect('${sc1?.id}')`), 5000);
  check('the model draws its marker', !!rect, JSON.stringify(rect));
  check('the card stands beside the marker, and no outline is drawn round the whole view', !!(await ev(`const c = d.querySelector('#__jd_card .card'); if (!c) return false;
    const r = c.getBoundingClientRect(), m = ${JSON.stringify(rect)}; return d.querySelectorAll('#__jd_hl .m').length === 0 && Math.abs(r.top - m.top) < 400 && (r.left > m.left + m.width || r.top > m.top + m.height || r.bottom < m.top)`)));
  await shot('6-scene-comment.png');
  // a click on the marker selects the comment; one on an empty place does not
  await press('Escape');
  check('Escape closes the card', !(await ev(`return !!d.querySelector('#__jd_card .card')`)));
  const click = (x, y) => S(`const c = sc.querySelector('canvas'); for (const t of ['pointerdown', 'pointerup']) c.dispatchEvent(new w.PointerEvent(t, {clientX: ${x}, clientY: ${y}, bubbles: true, pointerId: 1})); return 1`);
  await click(rect.left + rect.width / 2, rect.top + rect.height / 2);
  check('a click on the marker selects its comment', !!(await until(() => top(`return document.querySelector('.it.on')?.dataset.id === '${sc1?.id}'`), 3000)));
  // the list row names the part and the point; --read prints them
  check('the list row names the part and the point', await top(`return /part: (housing|cover) · at \\(/.test(document.querySelector('.it.on .l1').textContent)`));
  const rs = run('t7', sceneDoc, '--live', '--read');
  check('--live --read prints the part and the point', rs.status === 0 && /\[1\] #bracket  part: (housing|cover)  at \([-\d., e]+\) mm/.test(rs.stdout), rs.stdout + rs.stderr);
  // a selected comment turns the view only when its point is out of sight
  const cam = () => S(`return sc.camera.position.toArray().map(v => Math.round(v * 100) / 100).join()`);
  const camBefore = await cam();
  await top(`document.querySelector('.it[data-id="${sc1?.id}"]').click(); return 1`);
  check('selecting a comment whose point is seen does not move the view', (await cam()) === camBefore);
  await S(`const n = sc._marks[0].normal, p = sc.controls.target.clone();
    sc.camera.position.set(p.x - n[0] * 200, p.y - n[1] * 200, p.z - n[2] * 200); sc.controls.update(); sc.draw(); return 1`);
  const hidden = await S(`return !sc.markRect(sc._marks[0].id) || sc._hidden(sc._marks[0].point)`);
  await top(`document.querySelector('.it[data-id="${sc1?.id}"]').click(); return 1`);
  await sleep(300);
  check('a point on the far side is brought into view', !!hidden && await S(`const m = sc._marks[0], r = sc.markRect(m.id); return !!r && !sc._hidden(m.point)`));
  await shot('7-scene-turned.png');
  // the section plane cuts the model; a marker on the cut-away side is not drawn
  await S(`sc.querySelector('[aria-label="Section plane X"]').click(); return 1`);
  await sleep(400);
  check('a section plane shows its slider and value', await S(`return !sc.querySelector('.jd-sec').hidden && /^X = /.test(sc.querySelector('.jd-val').textContent) && sc.renderer.clippingPlanes.length === 1`));
  await shot('8-scene-section.png');
  await S(`sc.querySelector('[aria-label="Section off"]').click(); return 1`);
  // the markers come back after the page is loaded again
  writeFileSync(sceneDoc, readFileSync(sceneDoc, 'utf8').replace('after the model', 'after the model, changed'));
  utimesSync(sceneDoc, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
  check('after a reload the marker is drawn again', !!(await until(() => S(`return d.getElementById('after').textContent.includes('changed') && sc.dataset.state === 'ready' && sc._marks.length === 1 && !!sc.markRect('${sc1?.id}')`), 30000)));


  // 9. a slide deck: one slide shown at a time, a click on the right half goes to the next slide.
  // A has window.jdReveal, B follows the slide number in the address (hashchange).
  const deck = hook => `<!doctype html><meta charset="utf-8"><title>deck</title>
<style>body{margin:0;background:#222}#stage{position:absolute;left:50%;top:50%;width:800px;height:450px}
.slide{position:absolute;inset:0;background:#fff;display:none;padding:40px;box-sizing:border-box;font:24px sans-serif;text-align:right}
.slide.active{display:block}.note{display:none}</style>
<div id="stage">
<section class="slide" id="s1" data-i="0"><h1>Alpha heading words</h1><p class="pt">point at this paragraph</p><div class="note">speaker note one</div></section>
<section class="slide" id="s2" data-i="1"><h1>Beta heading</h1><p class="pt">beta body text</p></section>
<section class="slide" id="s3" data-i="2"><h1>Gamma heading</h1><p>gamma words here</p></section>
</div>
<script>
const S=[...document.querySelectorAll('.slide')];let i=+(location.hash.slice(1)||1)-1;
function show(k){i=Math.max(0,Math.min(S.length-1,k));S.forEach((s,j)=>s.classList.toggle('active',j==i));history.replaceState(null,'','#'+(i+1));}
function fit(){const s=Math.min(innerWidth/800,innerHeight/450);document.getElementById('stage').style.transform='translate(-50%,-50%) scale('+s+')';}
addEventListener('keydown',e=>{if(e.key=='ArrowRight')show(i+1);else if(e.key=='ArrowLeft')show(i-1);});
addEventListener('click',e=>{if(e.clientX>innerWidth/2)show(i+1);else show(i-1);});
addEventListener('resize',fit);fit();show(i);
${hook}
</script>`;
  const deckA = join(site, 'deckA.html'), deckB = join(site, 'deckB.html');
  writeFileSync(deckA, deck("window.jdReveal = el => show(S.indexOf(el.closest('.slide')));"));
  writeFileSync(deckB, deck("addEventListener('hashchange', () => show(+(location.hash.slice(1) || 1) - 1));"));
  for (const f of [deckA, deckB]) utimesSync(f, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const fileA = join(site, 'deckA.live.comments.json'), fileB = join(site, 'deckB.live.comments.json');
  const active = () => ev(`return [...d.querySelectorAll('.slide')].findIndex(s => s.classList.contains('active'))`);
  // the position of an element of the shown page in the window, for the mouse
  const inWin = (e, fx = 0.5, fy = 0.5) => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), e = f.contentDocument.querySelector(${JSON.stringify(e)});
    if (!e) return null; const r = e.getBoundingClientRect(); return [F.left + r.left + r.width * ${fx}, F.top + r.top + r.height * ${fy}]`);
  const mouse = (type, [x, y], extra = {}) => cmd('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  const clickAt = async p => { await mouse('mouseMoved', p, { button: 'none', buttons: 0 }); await mouse('mousePressed', p); await mouse('mouseReleased', p); await sleep(250); };
  const realKey = async k => { await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: k }); await sleep(200); };
  const pointAt = async e => { const p = await inWin(e); await mouse('mouseMoved', p, { button: 'none', buttons: 0 }); };
  const selId = () => top(`return document.querySelector('#side .it.on')?.dataset.id || null`);
  const rowAt = id => top(`const r = document.querySelector('#side .it[data-id="${id}"]')?.getBoundingClientRect(); return r ? [r.left + 30, r.top + 8] : null`);

  run('t8', deckA, '--live');
  check('deck: the page runs', !!(await until(() => ev(`return d.title === 'deck' && !!d.getElementById('__jd_marks') && d.querySelector('.slide.active')?.id === 's1'`), 15000)));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  // a drag that selects text on the right half of the slide
  const textBox = await top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), d = f.contentDocument, r = d.createRange();
    r.selectNodeContents(d.querySelector('#s1 h1')); const b = r.getBoundingClientRect(); return [F.left + b.left, F.top + b.top + b.height / 2, b.width]`);
  const [h0, h1] = [[textBox[0] + textBox[2] * 0.4, textBox[1]], [textBox[0] + textBox[2] - 2, textBox[1]]];
  await mouse('mouseMoved', h0, { button: 'none', buttons: 0 }); await mouse('mousePressed', h0);
  for (let k = 1; k <= 5; k++) await mouse('mouseMoved', [h0[0] + (h1[0] - h0[0]) * k / 5, h0[1]]);
  await mouse('mouseReleased', h1); await sleep(300);
  check('deck: a drag that selects text does not change the slide', (await active()) === 0 && !!(await ev(`return w.getSelection().toString().trim()`)), String(await active()));
  // the keyboard and the mouse of a person: a puts the keyboard in the field, a click in the field stays there
  await realKey('a');
  check('deck: a puts the keyboard in the comment field', !!(await until(() => ev(`return d.activeElement?.id === 'ed' && d.hasFocus()`), 3000)));
  await ev(`w.reached = 0; for (const t of ['mousedown', 'mouseup', 'click']) w.addEventListener(t, () => w.reached++); return 1`);
  await clickAt(await inWin('#ed', 0.8, 0.5));
  check('deck: a click in the comment field does not reach the page, does not change the slide and keeps the field', (await active()) === 0
    && await ev(`return w.reached === 0 && d.activeElement?.id === 'ed'`), `${await active()} ${await ev(`return w.reached`)}`);
  await cmd('Input.insertText', { text: 'T1' });
  check('deck: what is typed after a drag and a lands in the field', (await ev(`return d.getElementById('ed')?.value`)) === 'T1');
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const t1 = await until(() => stored(fileA).find(a => a.comment === 'T1'), 5000);
  check('deck: the selected text is commented', t1?.kind === 'text' && /words/.test(t1.text) && t1.anchor?.id === 's1', JSON.stringify(t1));
  await press('Escape');
  await clickAt(await until(() => inWin(`#__jd_hl [data-id="${t1?.id}"]`)));
  check('deck: a click on a mark selects its comment and does not change the slide', (await active()) === 0 && (await selId()) === t1?.id);
  await press('Escape');
  await pointAt('#s1 .pt');
  await press('a');
  await typeIn('E1');
  const e1 = await until(() => stored(fileA).find(a => a.comment === 'E1'), 5000);
  check('deck: an element comment keeps the element under the mouse', e1?.kind === 'element' && e1.anchor?.tag === 'p' && e1.anchor.id === 's1' && !!e1.anchor.path, JSON.stringify(e1?.anchor));
  // E1 is selected; on the next slide it is left, and a makes a new comment there
  await ev(`w.show(1); return 1`);
  check('deck: a comment left for another slide is no longer selected', !!(await until(async () => (await selId()) === null, 3000)));
  await pointAt('#s2 .pt');
  await press('a');
  await typeIn('E2');
  const e2 = await until(() => stored(fileA).find(a => a.comment === 'E2'), 5000);
  check('deck: a on another slide makes a new comment', e2?.anchor?.id === 's2' && stored(fileA).find(a => a.id === e1?.id)?.comment === 'E1', JSON.stringify(stored(fileA).map(a => a.comment)));
  // a click on a row in the panel shows the slide of the comment (jdReveal); the keys still work after it
  await clickAt(await rowAt(t1?.id));
  check('deck: a click on a row shows its slide (jdReveal) and marks it', !!(await until(async () => (await active()) === 0
    && await ev(`const m = d.querySelector('#__jd_hl [data-id="${t1?.id}"]'); return !!m && m.getBoundingClientRect().width > 0`), 3000)), String(await active()));
  const selBefore = await selId();
  await realKey('n');
  const after = await until(async () => { const s = await selId(); return s && s !== selBefore ? s : null; }, 3000);
  check('deck: keys work after a click on the panel (n goes on)', !!after);
  const wantSlide = stored(fileA).find(a => a.id === after)?.anchor?.id;
  check('deck: n shows the slide of the comment', !!(await until(async () => (await ev(`return d.querySelector('.slide.active').id`)) === wantSlide, 3000)), `${wantSlide} ${await ev(`return d.querySelector('.slide.active').id`)}`);
  // Ctrl+Enter keeps the words of all slides, not of hidden speaker notes
  await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
  const tabA = (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'deckA.html');
  const wasA = await until(async () => { const r = await fetch(`${base}/api/was?d=${tabA.id}&n=1`); return r.ok ? (await r.json()).text : null; }, 5000);
  check('deck: the hand-over keeps the words of the hidden slides', /Beta heading/.test(wasA || '') && /gamma words/.test(wasA || '') && !/speaker note/.test(wasA || ''), wasA);

  // B: no jdReveal; the slide number goes to the address
  run('t9', deckB, '--live');
  check('deck B: the page runs', !!(await until(() => ev(`return d.title === 'deck' && !!d.getElementById('__jd_marks') && !!d.getElementById('s3') && typeof w.jdReveal === 'undefined'`), 15000)));
  await ev(`w.show(2); const t = d.querySelector('#s3 p').firstChild, r = d.createRange(); r.setStart(t, 0); r.setEnd(t, 11);
    w.getSelection().removeAllRanges(); w.getSelection().addRange(r); return 1`);
  await press('a');
  await typeIn('G1');
  const g1 = await until(() => stored(fileB).find(a => a.comment === 'G1'), 5000);
  check('deck B: the comment on slide 3 is saved', g1?.text === 'gamma words', JSON.stringify(g1));
  await ev(`w.show(0); return 1`);
  await until(async () => (await selId()) === null, 3000);
  await clickAt(await rowAt(g1?.id));
  check('deck B: a click on a row sets #3 and the deck shows that slide', !!(await until(async () => (await active()) === 2 && (await ev(`return w.location.hash`)) === '#3', 3000)), `${await active()} ${await ev(`return w.location.hash`)}`);
  // the quoted text is removed: the comment is detached, not put on what stands there now
  writeFileSync(deckB, readFileSync(deckB, 'utf8').replace('gamma words here', 'something else'));
  utimesSync(deckB, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
  check('deck B: a comment whose text is gone is detached', !!(await until(() => stored(fileB).find(a => a.id === g1?.id)?.detached === true, 15000)), JSON.stringify(stored(fileB)));


  // 10. r: an area or a pin, drawn with the mouse
  const areaDoc = join(site, 'area.html'), fileR = join(site, 'area.live.comments.json');
  const areaPage = v => `<!doctype html><meta charset="utf-8"><title>area</title><style>body{margin:20px;font:16px sans-serif}
#fig{width:60%;height:300px;background:linear-gradient(90deg,#cde,#fdc);position:relative}#fig div{position:absolute;left:10%;top:10%;width:30%;height:30%;background:#9bd}</style>
<h1>${v}</h1><div id="fig"><div></div></div><p id="txt">Some text under the figure.</p>`;
  writeFileSync(areaDoc, areaPage('a1'));
  utimesSync(areaDoc, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  run('t10', areaDoc, '--live');
  check('r: the page runs', !!(await until(() => ev(`return d.title === 'area' && !!d.getElementById('__jd_marks')`), 15000)));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await realKey('r');
  check('r shows the drawing layer with a crosshair', await ev(`const o = d.getElementById('__jd_draw'); return !!o && w.getComputedStyle(o).cursor === 'crosshair'`));
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(200);
  check('Esc leaves the drawing', !(await ev(`return !!d.getElementById('__jd_draw')`)));
  // the frame of an element in the window, and a drag from one fraction of it to another
  const boxOf = q => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), r = f.contentDocument.querySelector(${JSON.stringify(q)}).getBoundingClientRect();
    return [F.left + r.left, F.top + r.top, r.width, r.height]`);
  const dragIn = async (q, [fx0, fy0], [fx1, fy1]) => {
    const [x, y, wd, ht] = await boxOf(q), a = [x + fx0 * wd, y + fy0 * ht], b = [x + fx1 * wd, y + fy1 * ht];
    await mouse('mouseMoved', a, { button: 'none', buttons: 0 }); await mouse('mousePressed', a);
    for (let k = 1; k <= 6; k++) await mouse('mouseMoved', [a[0] + (b[0] - a[0]) * k / 6, a[1] + (b[1] - a[1]) * k / 6]);
    await mouse('mouseReleased', b); await sleep(300);
  };
  const typeReal = async text => {
    await until(() => ev(`return d.activeElement?.id === 'ed'`), 3000);
    await cmd('Input.insertText', { text });
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  };
  // a drag that selects text, then a: the field has the keyboard and what is typed lands in it
  {
    const tb = await top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), r = f.contentDocument.createRange();
      r.selectNodeContents(f.contentDocument.getElementById('txt')); const b = r.getBoundingClientRect(); return [F.left + b.left, F.top + b.top + b.height / 2, b.width]`);
    const p0 = [tb[0] + 2, tb[1]], p1 = [tb[0] + tb[2] * 0.5, tb[1]];
    await mouse('mouseMoved', p0, { button: 'none', buttons: 0 }); await mouse('mousePressed', p0);
    for (let k = 1; k <= 5; k++) await mouse('mouseMoved', [p0[0] + (p1[0] - p0[0]) * k / 5, p0[1]]);
    await mouse('mouseReleased', p1); await sleep(200);
    const picked = await ev(`return w.getSelection().toString()`);
    await realKey('a');
    await cmd('Input.insertText', { text: 'typed after a drag' });
    check('a after a drag-selection puts the keyboard in the field, and typing lands there', !!picked
      && !!(await until(() => ev(`return d.activeElement?.id === 'ed' && d.hasFocus() && d.getElementById('ed').value === 'typed after a drag'`), 2000)), picked);
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    const tc = await until(() => stored(fileR).find(x => x.comment === 'typed after a drag'), 5000);
    check('the comment on the selected text is saved', tc?.kind === 'text' && tc.text === picked.trim().replace(/\s+/g, ' '), JSON.stringify(tc));
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
  }
  const near2 = (a, b, tol = 0.02) => !!a && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);
  await realKey('r');
  await dragIn('#fig div', [0.2, 0.3], [0.7, 0.8]);
  await typeReal('this corner');
  const ar = await until(() => stored(fileR).find(x => x.comment === 'this corner'), 5000);
  // the inner div has no id: the anchor is #fig with the path to it; the area is in fractions of the inner div
  check('r and a drag make an area comment on the element it covers most', ar?.kind === 'area' && ar.anchor?.id === 'fig' && ar.anchor.tag === 'div'
    && !!ar.anchor.path && near2(ar.anchor.rect, [0.2, 0.3, 0.7, 0.8]), JSON.stringify(ar));
  // where the mark of an area should be, in the page, against where it is
  const areaAt = (id, q, rect) => ev(`const m = d.querySelector('#__jd_hl [data-id="${id}"]'), e = d.querySelector(${JSON.stringify(q)}); if (!m || !e) return null;
    const a = m.getBoundingClientRect(), b = e.getBoundingClientRect(), [x0, y0, x1, y1] = ${JSON.stringify(rect)};
    return m.classList.contains('a') && Math.abs(a.left - (b.left + x0 * b.width)) < 2 && Math.abs(a.top - (b.top + y0 * b.height)) < 2
      && Math.abs(a.width - (x1 - x0) * b.width) < 2 && Math.abs(a.height - (y1 - y0) * b.height) < 2`);
  check('the area is drawn as a frame at its place', !!(await until(() => areaAt(ar?.id, '#fig div', ar?.anchor?.rect), 3000)));
  await shot('9-area.png');
  await realKey('r');
  const [fx, fy, fw, fh] = await boxOf('#fig');
  await clickAt([fx + 0.8 * fw, fy + 0.6 * fh]);
  await typeReal('a pin here');
  const pn = await until(() => stored(fileR).find(x => x.comment === 'a pin here'), 5000);
  check('r and a click make a pin on the element under it', pn?.kind === 'pin' && pn.anchor?.id === 'fig' && near2(pn.anchor.at, [0.8, 0.6]), JSON.stringify(pn));
  const pinAt = id => ev(`const m = d.querySelector('#__jd_dots [data-id="${id}"]'), b = d.getElementById('fig').getBoundingClientRect(); if (!m) return null;
    const r = m.getBoundingClientRect(); return Math.abs(r.left + r.width / 2 - (b.left + 0.8 * b.width)) < 3 && Math.abs(r.top + r.height / 2 - (b.top + 0.6 * b.height)) < 3`);
  check('the pin is drawn at its point', !!(await until(() => pinAt(pn?.id), 3000)));
  check('the area and the pin are listed in the panel', await top(`return /area/.test(document.querySelector('.it[data-id="${ar?.id}"]')?.textContent) && /pin/.test(document.querySelector('.it[data-id="${pn?.id}"]')?.textContent)`));
  const rdA = run('t10', areaDoc, '--live', '--read');
  check('--live --read says area on and pin on', /area: +on <div>, from \((19|20|21)%, (29|30|31)%\) to \((69|70|71)%, (79|80|81)%\)/.test(rdA.stdout) && /pin: +on <div>, at \(80%, 60%\)/.test(rdA.stdout), rdA.stdout);
  // a narrower window and the page loaded again: both are found at the same place of their elements
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
  writeFileSync(areaDoc, areaPage('a2'));
  utimesSync(areaDoc, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
  check('after a resize and a reload the area and the pin are at the same place', !!(await until(async () => (await ev(`return d.querySelector('h1').textContent`)) === 'a2'
    && await areaAt(ar?.id, '#fig div', ar?.anchor?.rect) && await pinAt(pn?.id), 15000)));
  await shot('10-area-reloaded.png');
  await cmd('Emulation.clearDeviceMetricsOverride');
  // d deletes the pin
  const pinXY = await top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), m = f.contentDocument.querySelector('#__jd_dots [data-id="${pn?.id}"]');
    if (!m) return null; const r = m.getBoundingClientRect(); return [F.left + r.left + r.width / 2, F.top + r.top + r.height / 2]`);
  if (pinXY) await clickAt(pinXY);
  const pinSel = await selId();
  await realKey('d');
  check('a click selects the pin and d deletes it', pinSel === pn?.id && !!(await until(() => !stored(fileR).some(x => x.id === pn?.id), 5000)));
  // the id changed, the new element says data-jd-was="fig": the area stays on it, at the same place
  writeFileSync(areaDoc, areaPage('a4').replaceAll('#fig', '#figure2').replace('<div id="fig">', '<div id="figure2" data-jd-was="fig">'));
  utimesSync(areaDoc, new Date(Date.now() - 1500), new Date(Date.now() - 1500));
  check('an id changed with data-jd-was: the area stays at its place', !!(await until(async () => (await ev(`return d.querySelector('h1').textContent`)) === 'a4'
    && await areaAt(ar?.id, '#figure2 div', ar?.anchor?.rect) && stored(fileR).find(x => x.id === ar?.id)?.detached !== true, 15000)));
  // the element of the area removed: detached
  writeFileSync(areaDoc, areaPage('a3').replace('<div id="fig"><div></div></div>', ''));
  utimesSync(areaDoc, new Date(Date.now() - 1000), new Date(Date.now() - 1000));
  check('an area whose element is gone is detached', !!(await until(() => stored(fileR).find(x => x.id === ar?.id)?.detached === true, 15000)));

  // an area on a slide of a deck: hidden on another slide, shown again with its slide
  run('t8', deckA, '--live');
  await until(() => ev(`return d.title === 'deck'`), 10000);
  await ev(`w.show(1); return 1`);
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await sleep(300);
  await realKey('r');
  await dragIn('#s2 .pt', [0.6, 0.1], [0.95, 0.9]);
  check('deck: drawing an area does not change the slide', (await active()) === 1, String(await active()));
  await typeReal('slide area');
  const sa = await until(() => stored(fileA).find(x => x.comment === 'slide area'), 5000);
  check('deck: the area is anchored in its slide', sa?.kind === 'area' && sa.anchor?.id === 's2', JSON.stringify(sa));
  check('deck: the area is drawn on its slide', !!(await until(() => areaAt(sa?.id, '#s2 .pt', sa?.anchor?.rect), 3000)));
  await ev(`w.show(0); return 1`);
  check('deck: on another slide the area is not drawn', !!(await until(() => ev(`return !d.querySelector('#__jd_hl [data-id="${sa?.id}"]')`), 3000)));
  await clickAt(await rowAt(sa?.id));
  check('deck: a click on its row shows its slide and the area', !!(await until(async () => (await active()) === 1 && await areaAt(sa?.id, '#s2 .pt', sa?.anchor?.rect), 3000)));
  await shot('11-deck-area.png');

  // A deck like a real one: a picture that a click zooms into an overlay, a print style that shows all
  // slides. An area dragged past the edge of its slide, and a pin on the page around the slides, are
  // on the shown slide, not on <body> (which is shown with every slide); an older area on <body> is detached.
  {
    const pic = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="teal"/></svg>')}`;
    const deckZ = join(site, 'deckZ.html'), fileZ = join(site, 'deckZ.live.comments.json');
    writeFileSync(deckZ, deck(`window.jdReveal = el => show(S.indexOf(el.closest('.slide')));
const Z = document.getElementById('zoom');
addEventListener('click', e => { if (Z.classList.contains('on')) { Z.classList.remove('on'); e.stopPropagation(); return; } if (e.target.tagName == 'IMG') { Z.querySelector('img').src = e.target.src; Z.classList.add('on'); e.stopPropagation(); } }, true);`)
      .replace('</style>', '#zoom{position:fixed;inset:0;background:rgba(0,0,0,.85);display:none;z-index:10}#zoom.on{display:flex}@media print{.slide{display:block!important;position:relative}}</style>')
      .replace('<p class="pt">beta body text</p>', `<p class="pt">beta body text</p><img class="pic" src="${pic}" style="width:200px;height:100px">`)
      .replace('</div>\n<script>', '</div><div id="zoom"><img alt=""></div>\n<script>'));
    utimesSync(deckZ, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    run('t8', deckZ, '--live');
    check('deck Z: the page runs', !!(await until(() => ev(`return d.title === 'deck' && !!d.getElementById('__jd_marks') && !!d.getElementById('zoom')`), 15000)));
    await ev(`w.show(1); return 1`);
    await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
    await sleep(300);
    await realKey('r');
    await dragIn('#s2', [0.85, 0.3], [1.06, 0.6]);
    await typeReal('past the edge');
    const pe = await until(() => stored(fileZ).find(x => x.comment === 'past the edge'), 5000);
    check('deck Z: an area dragged past the edge of its slide is anchored in the slide, not on <body>',
      pe?.kind === 'area' && pe.anchor?.id === 's2' && pe.anchor.tag !== 'body' && pe.anchor.rect?.[2] > 1, JSON.stringify(pe?.anchor));
    await press('Escape');
    await ev(`w.show(0); return 1`);
    check('deck Z: on another slide that area is not drawn', !!(await until(() => ev(`return !d.querySelector('#__jd_hl [data-id="${pe?.id}"]') && d.querySelector('.slide.active').id === 's1'`), 3000)));
    await clickAt(await rowAt(pe?.id));
    check('deck Z: a click on its row shows its slide and the area', !!(await until(async () => (await active()) === 1
      && await ev(`const m = d.querySelector('#__jd_hl [data-id="${pe?.id}"]'); return !!m && m.getBoundingClientRect().width > 0`), 3000)), String(await active()));
    // a pin on the dark page beside the slide
    await press('Escape');
    await ev(`w.show(2); return 1`);
    await sleep(300);
    // the dark page around the slide: below it, or beside it when the slide fills the height of the frame
    const [sx, sy, sw, sh] = await boxOf('#s3'), fr = await top(`const r = document.querySelector('iframe.on').getBoundingClientRect(); return [r.right, r.bottom]`);
    const pp = fr[1] - (sy + sh) > 20 ? [sx + sw / 2, sy + sh + 10] : [sx + sw + 10, sy + sh / 2];
    check('deck Z: there is page around the slide', fr[1] - (sy + sh) > 20 || fr[0] - (sx + sw) > 20, JSON.stringify([sx, sy, sw, sh, fr]));
    await realKey('r');
    await mouse('mouseMoved', pp, { button: 'none', buttons: 0 }); await mouse('mousePressed', pp); await mouse('mouseReleased', pp); await sleep(300);
    await typeReal('beside the slide');
    const bp = await until(() => stored(fileZ).find(x => x.comment === 'beside the slide'), 5000);
    check('deck Z: a pin beside the slide is on the shown slide', bp?.kind === 'pin' && bp.anchor?.id === 's3', JSON.stringify(bp?.anchor));
    await press('Escape');
    await ev(`w.show(0); return 1`);
    check('deck Z: on another slide that pin is not drawn', !!(await until(() => ev(`return !d.querySelector('#__jd_dots [data-id="${bp?.id}"]')`), 3000)));
    // the picture zoomed by the deck's overlay: the marks of the other slides stay hidden
    await ev(`w.show(1); return 1`);
    await clickAt(await inWin('#s2 .pic'));
    check('deck Z: a click on the picture opens the deck\'s overlay', !!(await ev(`return d.getElementById('zoom').classList.contains('on')`)));
    check('deck Z: with the overlay open, only the marks of the shown slide are drawn', !!(await until(() => ev(`return !d.querySelector('#__jd_dots [data-id="${bp?.id}"]')`), 3000)));
    await clickAt(await inWin('#zoom'));
    // an area on <body> saved by an older just-doc is detached in a deck, not drawn on every slide
    const old = { id: 'Lold0body', kind: 'area', text: '', comment: 'old body area', created: new Date().toISOString(), replies: [],
                  anchor: { id: null, src: null, path: null, selector: 'body', tag: 'body', quote: '', prefix: '', suffix: '', rect: [0.9, 0.2, 1.02, 0.5] } };
    const all = JSON.parse(readFileSync(fileZ, 'utf8'));
    all.annots.push(old);
    writeFileSync(fileZ, JSON.stringify(all));
    writeFileSync(deckZ, readFileSync(deckZ, 'utf8') + '\n<!-- again -->');
    utimesSync(deckZ, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
    check('deck Z: an older area on <body> is detached and not drawn', !!(await until(async () => stored(fileZ).find(x => x.id === old.id)?.detached === true
      && await ev(`return !d.querySelector('#__jd_hl [data-id="${old.id}"]')`), 15000)), JSON.stringify(stored(fileZ).find(x => x.id === old.id)));
    await shot('11d-deck-edge.png');
    // back to deck A, its second slide and its area, for the zoom below
    run('t8', deckA, '--live');
    await until(() => ev(`return d.title === 'deck' && !d.getElementById('zoom')`), 10000);
    await clickAt(await rowAt(sa?.id));
    await until(async () => (await active()) === 1, 3000);
  }

  // 10b. zoom of a live page from outside: Ctrl+wheel, Ctrl +/-/0, pans; a deck's slide grows with it
  // the zoom of the shown frame and the place of its box on the screen; boxZ: an element of the page on the screen
  const zoomNow = () => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect();
    return { z: F.width / f.offsetWidth, l: F.left, t: F.top, ox: f.offsetLeft, oy: f.offsetTop, W: f.offsetWidth, H: f.offsetHeight,
             tf: f.style.transform, clip: f.style.clipPath }`);
  const boxZ = q => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), z = F.width / f.offsetWidth,
    e = f.contentDocument.querySelector(${JSON.stringify(q)}); if (!e) return null; const r = e.getBoundingClientRect();
    return [F.left + z * r.left, F.top + z * r.top, z * r.width, z * r.height]`);
  const ctrlKey = (key, code, vk) => cmd('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, modifiers: 2 })
    .then(() => cmd('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers: 2 })).then(() => sleep(250));
  const wheelAt = async ([x, y], dy, modifiers = 0, dx = 0) => { await mouse('mouseMoved', [x, y], { button: 'none', buttons: 0 });
    await cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, modifiers }); await sleep(300); };
  const midDrag = async (a, [dx, dy]) => {
    await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: a[0], y: a[1], button: 'middle', buttons: 4, clickCount: 1 });
    for (let k = 1; k <= 4; k++) await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a[0] + dx * k / 4, y: a[1] + dy * k / 4, button: 'middle', buttons: 4 });
    await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: a[0] + dx, y: a[1] + dy, button: 'middle', buttons: 0, clickCount: 1 });
    await sleep(250);
  };
  const dpr0 = await top(`return devicePixelRatio`);
  const z0 = await zoomNow(), slide0 = await boxZ('#s2'), slideLocal0 = await ev(`return JSON.stringify(d.getElementById('s2').getBoundingClientRect())`);
  check('zoom: at 100 % the frame has no transform', z0.z === 1 && !z0.tf && !z0.clip, JSON.stringify(z0));
  // Ctrl+wheel over the slide: the point under the pointer stays, the slide is larger on the screen
  const zp = [slide0[0] + slide0[2] * 0.3, slide0[1] + slide0[3] * 0.4];
  await wheelAt(zp, -240, 2);
  const z1w = await zoomNow(), slide1 = await boxZ('#s2');
  check('zoom: Ctrl+wheel zooms the deck in (the slide grows on the screen)', z1w.z > 1.3 && Math.abs(slide1[2] / slide0[2] - z1w.z) < 0.01, JSON.stringify([z0, z1w, slide0, slide1]));
  check('zoom: the point under the pointer stays', Math.abs(slide1[0] + slide1[2] * 0.3 - zp[0]) < 1.5 && Math.abs(slide1[1] + slide1[3] * 0.4 - zp[1]) < 1.5, JSON.stringify([zp, slide1]));
  check('zoom: the deck keeps its layout (its fit is not refitted)', (await ev(`return JSON.stringify(d.getElementById('s2').getBoundingClientRect())`)) === slideLocal0);
  check('zoom: the browser zoom is not used, the slide is not changed', (await top(`return devicePixelRatio`)) === dpr0 && (await active()) === 1);
  check('zoom: the level is shown', /^\d+ %$/.test(await top(`return document.getElementById('toast').textContent`)), await top(`return document.getElementById('toast').textContent`));
  // Ctrl + and Ctrl - zoom by 1.15 around the middle
  await ctrlKey('=', 'Equal', 187);
  const z2 = await zoomNow();
  check('zoom: Ctrl = zooms in by 1.15', Math.abs(z2.z / z1w.z - 1.15) < 0.005, JSON.stringify([z1w.z, z2.z]));
  await ctrlKey('-', 'Minus', 189);
  check('zoom: Ctrl - zooms out by 1.15', Math.abs((await zoomNow()).z - z1w.z) < 0.005);
  await ctrlKey('=', 'Equal', 187);
  // the area on the slide stays on its content; a new area drawn while zoomed is where the mouse drew it
  check('zoom: the area mark stays on its content', !!(await until(() => areaAt(sa?.id, '#s2 .pt', sa?.anchor?.rect), 3000)));
  await shot('11b-deck-zoomed.png');
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await realKey('r');
  {
    const [x, y, wd, ht] = await boxZ('#s2 h1'), a = [x + 0.1 * wd, y + 0.2 * ht], b = [x + 0.6 * wd, y + 0.8 * ht];
    await mouse('mouseMoved', a, { button: 'none', buttons: 0 }); await mouse('mousePressed', a);
    for (let k = 1; k <= 6; k++) await mouse('mouseMoved', [a[0] + (b[0] - a[0]) * k / 6, a[1] + (b[1] - a[1]) * k / 6]);
    await mouse('mouseReleased', b); await sleep(300);
  }
  await typeReal('zoomed area');
  const za = await until(() => stored(fileA).find(x => x.comment === 'zoomed area'), 5000);
  check('zoom: r draws the area where the mouse drew it', za?.kind === 'area' && near2(za.anchor?.rect, [0.1, 0.2, 0.6, 0.8]), JSON.stringify(za));
  // a on the element under the pointer: the point is where the pointer is
  await press('Escape');
  { const [x, y, wd, ht] = await boxZ('#s2 .pt'); await mouse('mouseMoved', [x + 0.25 * wd, y + 0.5 * ht], { button: 'none', buttons: 0 }); }
  await realKey('a');
  await typeReal('zoomed point');
  const zt = await until(() => stored(fileA).find(x => x.comment === 'zoomed point'), 5000);
  check('zoom: a takes the element and the point under the pointer', zt?.kind === 'element' && near2(zt.anchor?.at, [0.25, 0.5], 0.03), JSON.stringify(zt));
  // a drag with the middle button pans; the slide is not changed by it
  const zb0 = await zoomNow();
  await midDrag([zb0.ox + 300, zb0.oy + 300], [-60, -40]);
  const zb1 = await zoomNow();
  check('zoom: a drag with the middle button pans', Math.abs(zb1.l - zb0.l + 60) < 1.5 && Math.abs(zb1.t - zb0.t + 40) < 1.5 && (await active()) === 1, JSON.stringify([zb0, zb1]));
  check('zoom: the marks stay on their content after the pan', !!(await areaAt(sa?.id, '#s2 .pt', sa?.anchor?.rect)) && !!(await areaAt(za?.id, '#s2 h1', za?.anchor?.rect)));
  // the deck does not scroll: the wheel moves the view
  await wheelAt([zb1.ox + 300, zb1.oy + 300], 100);
  const zb2 = await zoomNow();
  check('zoom: on a deck the wheel moves the view', Math.abs(zb2.t - zb1.t + 100) < 1.5 && Math.abs(zb2.z - zb1.z) < 1e-6, JSON.stringify([zb1, zb2]));
  // the card of the selected comment stays in the part of the page that is seen, at its usual size
  const cardSeen = () => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), z = F.width / f.offsetWidth,
    c = f.contentDocument.querySelector('#__jd_card .card'); if (!c) return null; const r = c.getBoundingClientRect();
    const l = F.left + z * r.left, t = F.top + z * r.top, R = l + z * r.width, B = t + z * r.height;
    return l >= f.offsetLeft - 1 && R <= f.offsetLeft + f.offsetWidth + 1 && t >= f.offsetTop - 1 && B <= f.offsetTop + f.offsetHeight + 1
      && Math.abs(z * r.width - c.offsetWidth) < 2`);
  await clickAt(await rowAt(za?.id));
  await midDrag([zb2.ox + 300, zb2.oy + 300], [300, 0]);
  check('zoom: the card stays inside what is seen of the zoomed page', !!(await until(cardSeen, 2000)),
    JSON.stringify(await top(`const c = document.querySelector('iframe.on').contentDocument.querySelector('#__jd_card .card'); return c && c.getBoundingClientRect()`)));
  await shot('11c-deck-zoomed-card.png');
  // the page loaded again: the zoom stays
  const zk = await zoomNow();
  writeFileSync(deckA, readFileSync(deckA, 'utf8') + '\n<!-- again -->');
  utimesSync(deckA, new Date(Date.now() - 3000), new Date(Date.now() - 3000));
  await until(() => ev(`return d.documentElement.outerHTML.includes('again') && !!d.getElementById('__jd_marks')`), 15000);
  await sleep(500);
  const zr = await zoomNow();
  check('zoom: the zoom stays when the page is loaded again', Math.abs(zr.z - zk.z) < 1e-6 && Math.abs(zr.l - zk.l) < 1 && Math.abs(zr.t - zk.t) < 1, JSON.stringify([zk, zr]));
  // Ctrl 0: back to 100 %, exactly the layout from before
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await ctrlKey('0', 'Digit0', 48);
  const zz = await zoomNow();
  check('zoom: Ctrl 0 goes back to 100 %, no transform left', zz.z === 1 && !zz.tf && !zz.clip && zz.l === z0.l && zz.t === z0.t, JSON.stringify([z0, zz]));
  check('zoom: the slide is where it was at 100 %', (await ev(`return JSON.stringify(d.getElementById('s2').getBoundingClientRect())`)) === slideLocal0);
  // a page that scrolls: Ctrl+wheel zooms around the pointer, the wheel scrolls the page itself
  run('t1', doc, '--live');
  await until(() => ev(`return d.getElementById('intro') && d.title === 'p'`), 10000);
  await ev(`w.scrollTo(0, 0); return 1`);
  await sleep(200);
  const ib0 = await boxZ('#intro'), ip = [ib0[0] + ib0[2] * 0.2, ib0[1] + ib0[3] * 0.5];
  await wheelAt(ip, -360, 2);
  const ib1 = await boxZ('#intro'), zn = await zoomNow();
  check('zoom: Ctrl+wheel zooms a page around the pointer', zn.z > 1.5 && Math.abs(ib1[0] + ib1[2] * 0.2 - ip[0]) < 1.5 && Math.abs(ib1[1] + ib1[3] * 0.5 - ip[1]) < 1.5, JSON.stringify([ip, ib1, zn]));
  await wheelAt(ip, 200);
  const zn2 = await zoomNow();
  check('zoom: on a page that scrolls the wheel scrolls the page', (await ev(`return w.scrollY`)) > 50 && zn2.l === zn.l && zn2.t === zn.t, JSON.stringify([zn, zn2, await ev(`return w.scrollY`)]));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await ctrlKey('0', 'Digit0', 48);
  check('zoom: Ctrl 0 on the page', (await zoomNow()).z === 1);
  check('zoom: the keys are in the key bar of a page', await top(`return !document.getElementById('fzoomp').hidden && document.getElementById('fzoom').hidden`));

  // 10c. zoomed out below 100 %: the page is drawn smaller, a deck's slide with it, and the card stands in the
  // free room beside it (in the window of just-doc), at its usual size; with no room it is under its mark as before
  const outEnter = () => Promise.all([cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }),
    cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })]);
  const hostCard = () => top(`const c = document.querySelector('.jdhost .card'); if (!c || !c.offsetParent) return null; const r = c.getBoundingClientRect(),
    f = document.querySelector('iframe.on'); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, ow: c.offsetWidth, fl: f.offsetLeft, ft: f.offsetTop, fr: f.offsetLeft + f.offsetWidth,
    fb: f.offsetTop + f.offsetHeight, links: document.querySelectorAll('.jdhost .link').length, inPage: !!f.contentDocument.querySelector('#__jd_card .card') }`);
  const apart = (c, b) => c.l >= b[0] + b[2] || c.r <= b[0] || c.t >= b[1] + b[3] || c.b <= b[1];
  const inArea = c => c.l >= c.fl - 1 && c.r <= c.fr + 1 && c.t >= c.ft - 1 && c.b <= c.fb + 1;
  run('t8', deckA, '--live');
  await until(() => ev(`return d.querySelector('.slide.active')?.id === 's2' || d.querySelector('.slide.active')`), 10000);
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  const ob0 = await boxZ('.slide.active'), obLocal = await ev(`return JSON.stringify(d.querySelector('.slide.active').getBoundingClientRect())`);
  for (let k = 0; k < 7; k++) await ctrlKey('-', 'Minus', 189);
  const oz = await zoomNow(), ob1 = await boxZ('.slide.active');
  check('zoom out: Ctrl - goes below 100 % and the deck\'s slide is drawn smaller', oz.z < 0.4 && Math.abs(ob1[2] / ob0[2] - oz.z) < 0.01 && !oz.clip, JSON.stringify([oz, ob0, ob1]));
  check('zoom out: the deck keeps its layout (fitted to the same window)', (await ev(`return JSON.stringify(d.querySelector('.slide.active').getBoundingClientRect())`)) === obLocal);
  check('zoom out: the drawn page leaves room for the card on its right', oz.ox + oz.W - (ob1[0] + ob1[2]) >= 340, JSON.stringify([oz, ob1]));
  // a on the heading of the slide, zoomed out: the card is beside the slide, the field has the keyboard
  await press('Escape');
  { const [x, y, wd, ht] = await boxZ('.slide.active h1'); await mouse('mouseMoved', [x + 0.5 * wd, y + 0.5 * ht], { button: 'none', buttons: 0 }); }
  await realKey('a');
  check('zoom out: a puts the keyboard in the field of the card beside the page',
    !!(await until(() => top(`return document.activeElement?.id === 'ed' && document.hasFocus() && !!document.activeElement.closest('.jdhost')`), 3000)));
  let oc = await hostCard(), slideOut = await boxZ('.slide.active');
  check('zoom out: the card is beside the slide, not over it, inside the window, with its link line',
    !!oc && apart(oc, slideOut) && oc.l >= slideOut[0] + slideOut[2] && inArea(oc) && oc.links === 2 && !oc.inPage, JSON.stringify([oc, slideOut]));
  check('zoom out: the card is at its usual size (not scaled with the page)', !!oc && Math.abs(oc.w - oc.ow) < 1 && oc.w >= 300, JSON.stringify(oc));
  await shot('13-deck-zoomed-out-card.png');
  await ev(`w.reached = 0; for (const t of ['mousedown', 'mouseup', 'click']) w.addEventListener(t, () => w.reached++); return 1`);
  await clickAt([oc.l + 20, oc.t + 8]);
  check('zoom out: a click in the card does not reach the page and keeps the field', await top(`return document.activeElement?.id === 'ed'`)
    && (await ev(`return w.reached`)) === 0, String(await ev(`return w.reached`)));
  await cmd('Input.insertText', { text: 'typed beside' });
  await outEnter();
  const ot = await until(() => stored(fileA).find(x => x.comment === 'typed beside'), 5000);
  check('zoom out: typing in the card beside the page and Enter save the comment', ot?.kind === 'element' && /s2|s1|s3/.test(ot.anchor?.id || ''), JSON.stringify(ot));
  check('zoom out: after Enter the page has the keyboard again', !!(await until(() => ev(`return d.hasFocus()`), 2000)));
  // Esc cancels in the card beside the page
  { const [x, y, wd, ht] = await boxZ('.slide.active .pt'); await mouse('mouseMoved', [x + 0.5 * wd, y + 0.5 * ht], { button: 'none', buttons: 0 }); }
  await realKey('a');
  await until(() => top(`return document.activeElement?.id === 'ed'`), 3000);
  await cmd('Input.insertText', { text: 'not kept' });
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(400);
  check('zoom out: Esc in the card cancels the comment', !stored(fileA).some(x => x.comment === 'not kept') && !(await top(`return !!document.querySelector('.jdhost textarea')`)));
  // the card follows the zoom: Ctrl+wheel over the free room beside the page zooms too
  await clickAt(await rowAt(ot?.id));
  const oz1 = await zoomNow();
  await wheelAt([oz1.ox + oz1.W - 40, oz1.oy + oz1.H - 40], -120, 2);
  const oz2 = await zoomNow();
  check('zoom out: Ctrl+wheel beside the drawn page zooms it', oz2.z > oz1.z * 1.1 && oz2.z < 1, JSON.stringify([oz1, oz2]));
  // just under 100 % there is no room beside the slide: the card is under its mark, as before
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await ctrlKey('0', 'Digit0', 48);
  await ctrlKey('-', 'Minus', 189);
  const markOut = await boxZ(`#__jd_hl [data-id="${ot?.id}"]`);
  oc = await until(hostCard, 2000);
  check('zoom out with no room beside the slide: the card is under its mark, inside the window', !!oc && !!markOut && oc.t >= markOut[1] + markOut[3] - 1 && inArea(oc) && oc.links === 0,
    JSON.stringify([oc, markOut]));
  await realKey('a');
  check('zoom out, card under the mark: the field has the keyboard', !!(await until(() => top(`return document.activeElement?.id === 'ed' && !!document.activeElement.closest('.jdhost')`), 3000)));
  await cmd('Input.insertText', { text: ' more' });
  await outEnter();
  check('zoom out, card under the mark: typing and Enter save', !!(await until(() => stored(fileA).find(x => x.id === ot?.id && /more/.test(JSON.stringify(x))), 5000)));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await ctrlKey('0', 'Digit0', 48);
  const ozz = await zoomNow();
  check('zoom out: Ctrl 0 gives back 100 % and the card goes back into the page', ozz.z === 1 && !ozz.tf
    && !(await top(`return !!document.querySelector('.jdhost .card')`)), JSON.stringify(ozz));
  // a page with a narrow column at 100 %: the card stands in the empty room beside the column (here not
  // in the middle: the window of the test is narrow)
  const narrow = join(site, 'narrow.html'), fileN = join(site, 'narrow.live.comments.json');
  writeFileSync(narrow, `<!doctype html><meta charset="utf-8"><title>narrow</title><body style="margin:0;background:#fafafa">
<main style="max-width:240px;margin:0 0 0 40px;padding:10px;background:#fff;font:16px/1.5 sans-serif"><h1>Narrow</h1>
<p id="np">A narrow column of text in the middle of the window, with empty room on both of its sides.</p><p>More words below it.</p></main>`);
  utimesSync(narrow, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  run('t8', narrow, '--live');
  await until(() => ev(`return d.title === 'narrow' && !!d.getElementById('__jd_marks')`), 10000);
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await pointAt('#np');
  await realKey('a');
  check('narrow column: a puts the keyboard in the field', !!(await until(() => ev(`return d.activeElement?.id === 'ed' && d.hasFocus()`), 3000)));
  const nCard = () => top(`const f = document.querySelector('iframe.on'), F = f.getBoundingClientRect(), d = f.contentDocument, c = d.querySelector('#__jd_card .card'),
    m = d.querySelector('main').getBoundingClientRect(); if (!c) return null; const r = c.getBoundingClientRect();
    return { l: F.left + r.left, t: F.top + r.top, r: F.left + r.right, b: F.top + r.bottom, main: [F.left + m.left, F.top + m.top, m.width, m.height],
             fl: f.offsetLeft, ft: f.offsetTop, fr: f.offsetLeft + f.offsetWidth, fb: f.offsetTop + f.offsetHeight, links: d.querySelectorAll('#__jd_card .link').length }`);
  const nc = await until(nCard, 2000);
  check('narrow column: the card is beside the column, not over it, inside the window, with its link line',
    !!nc && apart(nc, nc.main) && nc.l >= nc.main[0] + nc.main[2] && inArea(nc) && nc.links === 2, JSON.stringify(nc));
  await shot('13b-narrow-column-card.png');
  await cmd('Input.insertText', { text: 'beside the column' });
  await outEnter();
  check('narrow column: typing and Enter save the comment', !!(await until(() => stored(fileN).find(x => x.comment === 'beside the column'), 5000)));

  // 11. a picture: shown live on a page of its own, without --live; comments are areas and pins on it
  // a PNG of w x h pixels, two colours side by side (written with the Python of the system, no packages)
  const writePng = (file, w, h) => spawnSync('python3', ['-c', `import sys, struct, zlib
w, h = int(sys.argv[2]), int(sys.argv[3])
row = b"\\0" + b"".join(bytes((200, 80, 60) if x < w // 2 else (60, 120, 200)) for x in range(w))
chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
open(sys.argv[1], "wb").write(b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(row * h)) + chunk(b"IEND", b""))`, file, String(w), String(h)]);
  const pic = join(site, 'pic.png'), fileP = join(site, 'pic.live.comments.json');
  writePng(pic, 400, 300);
  utimesSync(pic, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  h = run('t11', pic);
  check('a picture opens without --live', h.status === 0, h.stderr || h.stdout);
  const ptabs = (await (await fetch(base + '/api/tabs')).json()).tabs, ptab2 = ptabs.find(t => t.name === 'pic.png');
  check('the picture is a live tab', !!ptab2 && ptab2.live === true, JSON.stringify(ptab2));
  check('the picture is shown, with its size', !!(await until(() => ev(`const i = d.getElementById('image'); return d.title === 'pic.png' && i?.complete && i.naturalWidth === 400 && i.naturalHeight === 300 && !!d.getElementById('__jd_marks')`), 15000)));
  check('the tab of the picture is marked png', !!(await top(`const t = document.querySelector('.tab.on'); return t?.dataset.name === 'pic.png' && t.querySelector('i')?.textContent === 'png' && !t.querySelector('i.doc')`)));
  check('the picture fits the window, centred, without scrollbars', !!(await ev(`const r = d.getElementById('image').getBoundingClientRect();
    return r.width > 0 && r.right <= w.innerWidth + 1 && r.bottom <= w.innerHeight + 1 && Math.abs(r.left - (w.innerWidth - r.right)) < 2
      && d.documentElement.scrollHeight <= w.innerHeight && d.documentElement.scrollWidth <= w.innerWidth`)));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await realKey('r');
  await dragIn('#image', [0.1, 0.2], [0.4, 0.6]);
  await typeReal('picture area');
  const pa = await until(() => stored(fileP).find(x => x.comment === 'picture area'), 5000);
  check('r and a drag make an area on the picture', pa?.kind === 'area' && pa.anchor?.id === 'image' && near2(pa.anchor.rect, [0.1, 0.2, 0.4, 0.6]), JSON.stringify(pa));
  // the panel opened with the first comment and made the frame narrower: the picture is placed anew
  let lastBox = '';
  await until(async () => { const bx = JSON.stringify(await boxOf('#image')), same = bx === lastBox; lastBox = bx; return same; }, 3000);
  await realKey('r');
  const [ix, iy, iw, ih] = await boxOf('#image');
  await clickAt([ix + 0.75 * iw, iy + 0.25 * ih]);
  await typeReal('picture pin');
  const pp = await until(() => stored(fileP).find(x => x.comment === 'picture pin'), 5000);
  check('r and a click make a pin on the picture', pp?.kind === 'pin' && pp.anchor?.id === 'image' && near2(pp.anchor.at, [0.75, 0.25]), JSON.stringify(pp));
  const rdP = run('t11', pic, '--read');
  check('--read of a picture says area on and pin on <img>', /area: +on <img>, from \((9|10|11)%, (19|20|21)%\) to \((39|40|41)%, (59|60|61)%\)/.test(rdP.stdout)
    && /pin: +on <img>, at \((74|75|76)%, (24|25|26)%\)/.test(rdP.stdout), rdP.stdout + rdP.stderr);
  await shot('12-picture.png');
  // zoom: + around the middle, Ctrl+wheel around the pointer, 0 fits again; the pin stays on its point of the picture
  const imgBox = () => ev(`const r = d.getElementById('image').getBoundingClientRect(); return [r.left, r.top, r.width, r.height, w.innerWidth, w.innerHeight]`);
  const pinOnImage = (id, at) => ev(`const m = d.querySelector('#__jd_dots [data-id="${id}"]'), b = d.getElementById('image').getBoundingClientRect(); if (!m) return null;
    const r = m.getBoundingClientRect(); return Math.abs(r.left + r.width / 2 - (b.left + ${at[0]} * b.width)) < 3 && Math.abs(r.top + r.height / 2 - (b.top + ${at[1]} * b.height)) < 3`);
  const fit0 = await imgBox();
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await realKey('+');
  const z1 = await imgBox();
  check('+ zooms the picture in by 1.15, around the middle', Math.abs(z1[2] / fit0[2] - 1.15) < 0.01
    && Math.abs(z1[0] + z1[2] / 2 - fit0[0] - fit0[2] / 2) < 2 && Math.abs(z1[1] + z1[3] / 2 - fit0[1] - fit0[3] / 2) < 2, JSON.stringify([fit0, z1]));
  check('the pin stays on its point of the zoomed picture', !!(await until(() => pinOnImage(pp?.id, [0.75, 0.25]), 3000)));
  await realKey('+'); await realKey('+'); await realKey('+'); await realKey('+');
  // the point of the picture under the pointer stays under it
  const [fl, ft] = await top(`const F = document.querySelector('iframe.on').getBoundingClientRect(); return [F.left, F.top]`);
  const zb = await imgBox(), px = zb[0] + zb[2] * 0.3, py = zb[1] + zb[3] * 0.4;
  const fracAt = async () => { const b = await imgBox(); return [(px - b[0]) / b[2], (py - b[1]) / b[3], b[2]]; };
  const fa = await fracAt();
  await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fl + px, y: ft + py });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', x: fl + px, y: ft + py, deltaX: 0, deltaY: -240, modifiers: 2 });
  await sleep(300);
  const fb = await fracAt();
  check('Ctrl+wheel zooms around the pointer', fb[2] > fa[2] * 1.2 && Math.abs(fb[0] - fa[0]) < 0.01 && Math.abs(fb[1] - fa[1]) < 0.01, JSON.stringify([fa, fb]));
  check('zoomed beyond the window, the picture scrolls', !!(await ev(`return d.documentElement.scrollWidth > w.innerWidth && w.scrollX > 0 && w.getComputedStyle(d.documentElement).overflow !== 'hidden'`)));
  check('the pin follows the zoom and the scroll', !!(await until(() => pinOnImage(pp?.id, [0.75, 0.25]), 3000)));
  // a drag with the middle button pans
  const sx0 = await ev(`return [w.scrollX, w.scrollY]`);
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: fl + px, y: ft + py, button: 'middle', buttons: 4, clickCount: 1 });
  for (let k = 1; k <= 4; k++) await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fl + px + 15 * k, y: ft + py + 10 * k, button: 'middle', buttons: 4 });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fl + px + 60, y: ft + py + 40, button: 'middle', buttons: 0, clickCount: 1 });
  const sx1 = await ev(`return [w.scrollX, w.scrollY]`);
  check('a drag with the middle button pans', Math.abs(sx0[0] - sx1[0] - 60) < 2 && Math.abs(sx0[1] - sx1[1] - 40) < 2, JSON.stringify([sx0, sx1]));
  // the card stays inside the window of the page after a pan sideways (only up and down it scrolls with its pin)
  await ev(`const m = d.querySelector('#__jd_dots [data-id="${pp?.id}"]').getBoundingClientRect(); w.scrollTo(w.scrollX, w.scrollY + m.top - w.innerHeight / 2); return 1`);
  const cardIn = () => ev(`const c = d.querySelector('#__jd_card .card')?.getBoundingClientRect(), W = d.documentElement.clientWidth, H = d.documentElement.clientHeight;
    return !!c && c.left >= 0 && c.right <= W && c.top >= 0 && c.bottom <= H`);
  check('the card stays inside the window of the zoomed picture', !!(await until(cardIn, 2000)),
    await ev(`const c = d.querySelector('#__jd_card .card')?.getBoundingClientRect(); return JSON.stringify([c?.left, c?.right, c?.top, c?.bottom, d.documentElement.clientWidth, d.documentElement.clientHeight])`));
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: fl + 100, y: ft + 100, button: 'middle', buttons: 4, clickCount: 1 });
  for (let k = 1; k <= 4; k++) await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fl + 100 + 40 * k, y: ft + 100, button: 'middle', buttons: 4 });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fl + 260, y: ft + 100, button: 'middle', buttons: 0, clickCount: 1 });
  check('after a pan to the side the card is still inside the window', !!(await until(cardIn, 2000)));
  await shot('12b-picture-zoomed.png');
  const zoomedW = (await imgBox())[2] / 400;
  // the picture changed, to another size: it is loaded again (not from the cache) and the area stays at its place on it
  writePng(pic, 300, 450);
  utimesSync(pic, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
  check('a changed picture is loaded again and the area keeps its place on it', !!(await until(async () =>
    (await ev(`const i = d.getElementById('image'); return i?.complete && i.naturalWidth === 300 && i.naturalHeight === 450`))
    && await areaAt(pa?.id, '#image', pa?.anchor?.rect), 15000)));
  await shot('13-picture-changed.png');
  check('the zoom stays when the picture changes', Math.abs((await imgBox())[2] / 300 - zoomedW) < 0.01, JSON.stringify([await imgBox(), zoomedW]));
  await top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
  await realKey('0');
  const f2 = await imgBox();
  check('0 fits the picture again', Math.abs(f2[2] - 300 * Math.min(1, f2[4] / 300, f2[5] / 450)) < 1
    && !!(await ev(`return w.scrollX === 0 && w.scrollY === 0 && d.documentElement.classList.contains('fit')`)), JSON.stringify(f2));
  check('after 0 the area is still at its place', !!(await until(() => areaAt(pa?.id, '#image', pa?.anchor?.rect), 3000)));
  const exP = spawnSync(venv, [pic, '--export'], { encoding: 'utf8' });
  check('--export of a picture fails clearly', exP.status === 2 && /picture cannot be exported/.test(exP.stderr), exP.stderr);
  // a picture of the other machine, through the forward
  const rpic = join(site, 'rpic.png');
  writePng(rpic, 120, 80);
  spawnSync(venv, [rpic, '--no-window', '--port', String(RP)], { env: { ...env('t12'), WAYLAND_DISPLAY: '', DISPLAY: '' }, stdio: 'ignore', timeout: 60000 });
  h = hcm('t12', 'fake');
  check('--hc-machine shows a picture of the other machine', h.status === 0, h.stderr || h.stdout);
  check('the remote picture comes through the forward', !!(await until(() => ev(`const i = d.getElementById('image'); return i?.complete && i.naturalWidth === 120 && i.naturalHeight === 80`), 20000)));

  // 12. what the window cannot show is not a silent success
  const brk = join(site, 'broken.png');
  writeFileSync(brk, 'no picture in here');
  let bad = spawnSync(venv, [brk, '--no-window', '--port', String(SP)], { env: env('t13'), encoding: 'utf8', timeout: 60000 });
  check('a picture that cannot be decoded: the command says so, status 1',
    bad.status === 1 && /window cannot show broken\.png: the picture cannot be decoded/.test(bad.stderr), `${bad.status} ${bad.stdout} ${bad.stderr}`);
  check('its tab shows the error', /cannot be shown/.test(await ev(`return d.getElementById('jd-error')?.textContent`) || ''),
    await ev(`return d.body?.innerText`));
  const gone = join(site, 'gone.html');
  writeFileSync(gone, '<!doctype html><title>gone</title><p>soon gone');
  bad = spawnSync(venv, [gone, '--live', '--no-window', '--port', String(SP)], { env: env('t13'), encoding: 'utf8', timeout: 60000 });
  check('a live page opens', bad.status === 0, bad.stderr);
  unlinkSync(gone);
  const goneTab = async () => (await (await fetch(base + '/api/tabs')).json()).tabs.find(t => t.name === 'gone.html');
  check('a live page whose file is gone: its tab notes the error', !!(await until(async () => /not there/.test((await goneTab())?.load || ''), 15000)),
    JSON.stringify(await goneTab()));
  check('and shows it', /cannot be shown/.test(await ev(`return d.body?.innerText`) || ''), await ev(`return d.body?.innerText`));
  bad = spawnSync(venv, [gone, '--live', '--read', '--port', String(SP)], { env: env('t13'), encoding: 'utf8', timeout: 60000 });
  check('--read of it fails clearly (the file is gone)', bad.status === 1 && /not found/.test(bad.stderr), bad.stderr);
  writeFileSync(gone, '<!doctype html><title>gone</title><p>back again');
  check('the file back: the page is shown again, the error gone', !!(await until(async () => (await goneTab())?.load === '', 15000)), JSON.stringify(await goneTab()));
  writeFileSync(brk, 'still no picture');
  bad = spawnSync(venv, [brk, '--wait', '--timeout', '20', '--no-window', '--port', String(SP)], { env: env('t13'), encoding: 'utf8', timeout: 60000 });
  check('--wait on a picture that cannot be decoded ends with the error, status 1',
    bad.status === 1 && /window cannot show broken\.png/.test(bad.stderr), `${bad.status} ${bad.stdout} ${bad.stderr}`);

  // 13. the place of a comment: the list and n in the order of the page; areas and pictures found again after an edit
  {
    const esc = async () => { await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(200); };
    const focusPage = () => top(`document.querySelector('iframe.on').contentWindow.focus(); return 1`);
    // a text selected in the page, then a and the comment
    const onText = async (q, word, text) => {
      await ev(`const e = d.querySelector(${JSON.stringify(q)}), t = e.firstChild, i = t.data.indexOf(${JSON.stringify(word)}), r = d.createRange();
        r.setStart(t, i); r.setEnd(t, i + ${word.length}); w.getSelection().removeAllRanges(); w.getSelection().addRange(r); return 1`);
      await focusPage(); await realKey('a'); await typeReal(text); await sleep(300); await esc();
    };
    const onArea = async (q, f0, f1, text) => { await focusPage(); await realKey('r'); await dragIn(q, f0, f1); await typeReal(text); await sleep(300); await esc(); };
    const onElement = async (q, text) => { await pointAt(q); await focusPage(); await realKey('a'); await typeReal(text); await sleep(300); await esc(); };
    const rows = () => top(`return [...document.querySelectorAll('#side .it')].map(r => r.dataset.id)`);
    // n from no selection, through the whole list
    const nOrder = async k => { await esc(); const out = []; for (let i = 0; i < k; i++) { await focusPage(); await realKey('n'); await sleep(150); out.push(await selId()); } await esc(); return out; };
    const svg = c => 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="160"><rect width="400" height="160" fill="${c}"/></svg>`).toString('base64');
    const placeDoc = join(site, 'place.html'), fileO = join(site, 'place.live.comments.json');
    const placePage = (v, imgs, above = '') => `<!doctype html><meta charset="utf-8"><title>place</title><style>body{margin:20px;font:16px sans-serif}img{display:block;margin:4px 0}</style>
<h1>${v}</h1><p id="p1">alpha words in the first paragraph</p>
<div id="box">${above}<p>${imgs.map(c => `<img src="${svg(c)}">`).join('')}</p><p class="cap">a caption under the pictures</p></div>
<p id="p2">omega words in the last paragraph</p>`;
    const rewrite = async (v, imgs, above) => { writeFileSync(placeDoc, placePage(v, imgs, above)); utimesSync(placeDoc, new Date(Date.now() - 1000), new Date(Date.now() - 1000));
      return until(async () => (await ev(`return d.querySelector('h1')?.textContent`)) === v, 15000); };
    const imgQ = c => `#box img[src="${svg(c)}"]`;
    writeFileSync(placeDoc, placePage('o1', ['red', 'green']));
    utimesSync(placeDoc, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    run('t14', placeDoc, '--live');
    check('place: the page runs', !!(await until(() => ev(`return d.title === 'place' && !!d.getElementById('__jd_marks')`), 15000)));
    // made in another order than the page's
    await onText('#p2', 'omega', 'O last');
    await onArea(imgQ('green'), [0.1, 0.6], [0.9, 0.9], 'O green area');
    await onElement(imgQ('green'), 'O green element');
    await onText('#p1', 'alpha', 'O first');
    await onArea(imgQ('red'), [0.1, 0.1], [0.5, 0.4], 'O red area');
    const byC = c => stored(fileO).find(a => a.comment === c);
    const want = ['O first', 'O red area', 'O green element', 'O green area', 'O last'].map(c => byC(c)?.id);
    check('place: five comments saved', want.every(Boolean), JSON.stringify(stored(fileO).map(a => a.comment)));
    check('place: the list is in the order of the page (top to bottom, on one picture by the place on it)',
      !!(await until(async () => JSON.stringify(await rows()) === JSON.stringify(want), 3000)), JSON.stringify([await rows(), want]));
    check('place: n goes through them in the same order', JSON.stringify(await nOrder(5)) === JSON.stringify(want), JSON.stringify(want));
    // a click on the window (here the hint bar) leaves the keyboard there: n still works, and the page takes the keyboard back
    {
      await esc();
      const [fx, fy] = await top(`const r = document.getElementById('foot').getBoundingClientRect(); return [r.left + 5, r.top + r.height / 2]`);
      for (const type of ['mousePressed', 'mouseReleased']) await cmd('Input.dispatchMouseEvent', { type, x: fx, y: fy, button: 'left', clickCount: 1 });
      await sleep(150);
      const outside = await top(`return document.activeElement === document.body && document.hasFocus()`);
      await realKey('n'); await sleep(150);
      check('click on the window: n still goes to the first comment', outside && (await selId()) === want[0], JSON.stringify([outside, await selId()]));
      check('click on the window: the page has the keyboard again', await top(`return document.activeElement === document.querySelector('iframe.on')`));
      await esc();
    }
    const ga = byC('O green area'), ge = byC('O green element');
    check('place: an area is anchored to the picture it is drawn on, not to the box around it', ga?.anchor?.tag === 'img' && ga.anchor.id === 'box'
      && near2(ga.anchor.rect, [0.1, 0.6, 0.9, 0.9]) && !!ga.anchor.img && ga.anchor.imgs?.length === 2, JSON.stringify(ga?.anchor).slice(0, 300));
    // the mark of an element comment: on the box of the element
    const elAt = (id, q) => ev(`const m = d.querySelector('#__jd_hl [data-id="${id}"]'), e = d.querySelector(${JSON.stringify(q)}); if (!m || !e) return null;
      const a = m.getBoundingClientRect(), b = e.getBoundingClientRect(); return Math.abs(a.left - b.left + 2) < 1.5 && Math.abs(a.top - b.top + 2) < 1.5 && Math.abs(a.width - b.width - 4) < 1.5`);
    const shown = async id => { await clickAt(await rowAt(id)); await sleep(300); };
    // text put above the pictures, in the same box: the box grows, the area stays on its picture
    await rewrite('o2', ['red', 'green'], '<p>new text above the pictures</p><p>and a second line of it</p>');
    await shown(ga.id);
    check('place: text put above a picture in its box: the area stays on the picture', !!(await until(() => areaAt(ga.id, imgQ('green'), ga.anchor.rect), 5000)));
    await shot('14-place-area-after-insert.png');
    // a picture put before it: the element comment and the area find the picture by its src
    await rewrite('o3', ['red', 'blue', 'green']);
    await shown(ge.id);
    check('place: a picture put before it: the element comment stays on its picture', !!(await until(() => elAt(ge.id, imgQ('green')), 5000)));
    check('place: and the area too', !!(await until(() => areaAt(ga.id, imgQ('green'), ga.anchor.rect), 3000)) && !byC('O green element').detached);
    await shot('15-place-picture-inserted.png');
    // the picture drawn again (a new src at its place): the comments stay on it
    await rewrite('o4', ['red', 'lime']);
    check('place: a picture drawn again at its place keeps its comments', !!(await until(() => elAt(ge.id, imgQ('lime')), 5000)) && !byC('O green element').detached);
    // its place taken by a picture that was there before: detached, not put on the other picture
    await rewrite('o5', ['blue', 'red']);
    check('place: a picture that was there already at the place: the comment is detached',
      !!(await until(() => byC('O green element')?.detached === true && byC('O green area')?.detached === true, 10000)), JSON.stringify(stored(fileO).map(a => [a.comment, a.detached])));
    check('place: the area on the picture that moved stays on it', !!(await until(() => areaAt(byC('O red area').id, imgQ('red'), byC('O red area').anchor.rect), 3000)) && !byC('O red area').detached);
    check('place: the detached ones are at the end of the list', !!(await until(async () => (await rows()).slice(-2).sort().join() === [ga.id, ge.id].sort().join(), 3000)), JSON.stringify(await rows()));
    await shot('16-place-detached.png');

    // a deck: by slide, also the hidden ones, then by the place on the slide
    const deckO = join(site, 'deckO.html'), fileD = join(site, 'deckO.live.comments.json');
    writeFileSync(deckO, deck("window.jdReveal = el => show(S.indexOf(el.closest('.slide')));"));
    utimesSync(deckO, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    run('t15', deckO, '--live');
    check('place deck: the page runs', !!(await until(() => ev(`return d.title === 'deck' && !!d.getElementById('__jd_marks') && typeof w.show === 'function'`), 15000)));
    const slide = async k => { await ev(`w.show(${k}); return 1`); await sleep(300); };
    await slide(2); await onText('#s3 p', 'gamma', 'D gamma');
    await slide(0); await onArea('#s1 .pt', [0.5, 0.1], [0.9, 0.9], 'D alpha area');
    await onText('#s1 h1', 'Alpha', 'D alpha heading');
    await slide(1); await onElement('#s2 .pt', 'D beta element');
    await onArea('#s2 .pt', [0.1, 0.1], [0.4, 0.9], 'D beta area');
    const byD = c => stored(fileD).find(a => a.comment === c);
    const wantD = ['D alpha heading', 'D alpha area', 'D beta area', 'D beta element', 'D gamma'].map(c => byD(c)?.id);
    // on the paragraph of slide 2: the area starts at 10 % of its height, the element comment's point is at 50 %
    check('place deck: the list is by slide, then by the place on it', !!(await until(async () => JSON.stringify(await rows()) === JSON.stringify(wantD), 3000)),
      JSON.stringify([await rows(), wantD, stored(fileD).map(a => a.comment)]));
    await slide(2);
    check('place deck: the same with another slide shown', JSON.stringify(await rows()) === JSON.stringify(wantD));
    check('place deck: n goes through them in that order, showing their slides', JSON.stringify(await nOrder(5)) === JSON.stringify(wantD));
  }

  // ---- comments are never lost: the window's requests for the comments fail as a test wants ----
  {
    const docS = join(site, 'safe.html'), fileS = join(site, 'safe.live.comments.json');
    writeFileSync(docS, '<!doctype html><meta charset="utf-8"><title>safe</title><p id="s1">First paragraph of the page.</p><p id="s2">Second paragraph of the page.</p><input name="f1">');
    utimesSync(docS, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    run('t16', docS, '--live');
    const runs = () => until(() => ev(`return d.title === 'safe' && !!d.getElementById('__jd_marks') && d.hasFocus()`), 15000);
    check('safe: the page runs', !!(await runs()));
    const net = mode => top(`if (!window.realFetch) { window.realFetch = window.fetch; window.calls = [];
        window.fetch = (u, o) => { const m = o?.method || 'GET'; calls.push(m + ' ' + String(u).split('?')[0]);
          if (/annotations/.test(u)) {
            if (window.net === 'down') return Promise.reject(new TypeError('down'));
            if (window.net === '502') return Promise.resolve(new Response('{}', { status: 502 }));
            // a just-doc from before the merged list: the answer to a save has no list
            if (window.net === 'old' && m === 'POST') { const b = JSON.parse(o.body); return realFetch(u, { ...o, body: JSON.stringify({ annots: b.annots }) }).then(() => new Response('{"ok": true}')); } }
          return realFetch(u, o); }; }
      window.net = ${JSON.stringify(mode)}; return 1`);
    const state = () => top(`return document.getElementById('fsave').textContent`);
    const comment = c => stored(fileS).find(a => a.comment === c);
    const write = async text => { await until(() => ev(`return !!d.getElementById('ed')`), 3000); await ev(`const e = d.getElementById('ed'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new w.Event('input')); return 1`); };
    const list = () => top(`return document.getElementById('list').textContent`);

    // a while a field is open: its text is saved first, for the same comment the field just keeps the keyboard
    await select('s1', 0, 5); await press('a'); await write('first field');
    await ev(`d.activeElement.blur(); return 1`); await press('a');
    check('safe: a on the comment whose field is open goes back to the field', (await ev(`return d.activeElement.id + ' ' + d.activeElement.value`)) === 'ed first field');
    await select('s2', 0, 6); await press('a');
    check('safe: a on other text saves what the open field held', !!(await until(() => comment('first field'), 5000)), JSON.stringify(stored(fileS)));
    // a list that comes in meanwhile keeps the comment that is being written
    await write('second field');
    run('t16', docS, '--live', '--reply', '1', 'while you write', '--from', 'bot');
    await until(async () => (await list()).includes('while you write'), 8000);
    check('safe: a reply from outside leaves the open field as it is', (await ev(`return d.getElementById('ed')?.value`)) === 'second field' && stored(fileS).length === 1);

    await net('down');
    await typeIn('second field');
    check('safe: the key bar says that a comment is not saved yet', !!(await until(async () => /^not saved yet, trying again/.test(await state()), 5000)), await state());
    await shot('17-not-saved.png');
    run('t16', docS, '--live', '--reply', '1', 'during the outage', '--from', 'bot');
    await sleep(700);
    check('safe: it stays in the list meanwhile', (await list()).includes('second field'));
    const handed = () => top(`return calls.filter(c => c === 'POST api/answers').length`);
    const ctrlEnter = (o = '') => ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true${o} })); return 1`);
    await ctrlEnter();
    check('safe: Ctrl+Enter does not hand over what is not saved', !!(await until(() => top(`return /^Not handed over: the comments are not saved yet/.test(document.getElementById('toast').textContent)`), 5000)) && (await handed()) === 0);
    check('safe: the window does not load a new version of itself meanwhile', (await top(`return unsaved()`)) === true);
    await net('');
    check('safe: it is saved when the server is back, and the message goes',
      !!(await until(async () => comment('second field')?.n === 2 && !(await state()), 15000)) && comment('first field').replies.length === 2, JSON.stringify(stored(fileS)));
    await net('502');
    await top(`LIVE.refresh(active); return 1`);
    check('safe: an error answer to a load keeps the list', !!(await until(async () => /cannot be read, trying again/.test(await state()), 5000)) && (await list()).includes('second field'));
    await net('');
    await until(async () => !(await state()), 12000);

    await ctrlEnter(); await ctrlEnter(', repeat: true'); await ctrlEnter();
    await until(async () => (await handed()) > 0, 5000); await sleep(400);
    await ctrlEnter(); await sleep(300);
    check('safe: a double press of Ctrl+Enter hands over once', (await handed()) === 1, String(await handed()));
    await sleep(1300); await ctrlEnter();
    check('safe: a later Ctrl+Enter without changes hands over again', !!(await until(async () => (await handed()) === 2, 5000)));

    // an older just-doc on the other machine
    await net('old');
    await select('s2', 7, 16); await press('a'); await typeIn('to an older one');
    check('safe: a server that answers a save without the list: the list is loaded', !!(await until(async () => /#3/.test(await list()), 5000)) && comment('to an older one')?.n === 3);

    // the window is loaded again before the save worked
    await net('down');
    await select('s1', 6, 15); await press('a'); await typeIn('over a reload');
    await until(async () => /^not saved yet/.test(await state()), 5000);
    await cmd('Page.reload');
    check('safe: what was not saved is saved after a reload of the window', !!(await until(() => comment('over a reload'), 20000)));
    check('safe: nothing else is lost', stored(fileS).length === 4 && comment('first field').replies.length === 2, JSON.stringify(stored(fileS)));
  }

  // ---- nothing disturbs typing ----
  {
    const docT = join(site, 'typing.html'), fileT = join(site, 'typing.live.comments.json'), docU = join(site, 'other.html');
    let version = 0;
    const write = (note = 'default') => { writeFileSync(docT, `<!doctype html><meta charset="utf-8"><title>typing ${++version}</title><p id="p1">First paragraph of the page.</p><p id="p2">Second paragraph of the page.</p>
<input name="note" value="note"><input name="free" value="${note}"><input type="password" name="pw"><input id="noname"><textarea name="long"></textarea>
<select name="sel"><option>one</option><option>two</option></select><label><input type="radio" name="pick" value="A">A</label><label><input type="radio" name="pick" value="B">B</label>
<input type="checkbox" name="box"><a id="out" href="http://localhost:${SP}/x.html">another site</a><div style="height:2000px"></div>`); };
    const shows = n => until(() => ev(`return d.title === 'typing ${n}' && !!d.getElementById('__jd_marks')`), 15000);
    const field = () => ev(`const t = d.getElementById('ed'); return t && [t.value, d.activeElement === t && d.hasFocus(), t.selectionStart, t.selectionEnd].join()`);
    const pill = cls => top(`return document.querySelector('.tab em${cls}')?.textContent || ''`);
    const active = () => top(`return tabs.find(t => t.id === active).name`);
    const real = async (q, text) => { const p = await ev(`const r = d.querySelector(${JSON.stringify(q)}).getBoundingClientRect(), F = f.getBoundingClientRect(); return [F.left + r.left + r.width / 2, F.top + r.top + r.height / 2]`);
      for (const type of ['mousePressed', 'mouseReleased']) await cmd('Input.dispatchMouseEvent', { type, x: p[0], y: p[1], button: 'left', clickCount: 1 });
      if (text) await cmd('Input.insertText', { text }); };
    write(); utimesSync(docT, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    writeFileSync(docU, '<!doctype html><title>other</title><p>other</p>'); utimesSync(docU, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    run('t17', docT, '--live');
    check('typing: the page runs', !!(await shows(1)));

    // the file changes while a comment is written
    await select('p1', 0, 5); await press('a'); await until(async () => /true/.test(await field()), 3000);
    await cmd('Input.insertText', { text: 'written while' });
    write();
    check('typing: a newer version waits while a comment is written, the tab says so', !!(await until(async () => (await pill('.stale')) === 'newer version', 10000)));
    await shot('18-newer-waits.png');
    run('t17', docU, '--live');
    check('typing: a page opened meanwhile does not take the window, its tab is marked new, a message names it',
      !!(await until(async () => (await pill(':not(.stale)')) === 'new', 8000)) && (await active()) === 'typing.html' && /other\.html/.test(await top(`return document.getElementById('toast').textContent`)), await active());
    await shot('19-new-tab-marked.png');
    await sleep(500);
    check('typing: page and field are as they were', (await ev(`return d.title`)) === 'typing 1' && /^written while,true/.test(await field()), await field());
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    check('typing: the new version shows once the comment is closed, which is saved', !!(await shows(2)) && !!(await until(() => stored(fileT)[0]?.comment === 'written while', 5000)) && !(await pill('.stale')));

    // a reply comes in for the comment whose field is open: the card is built again
    run('t17', docT, '--live', '--reply', '1', 'first answer', '--from', 'bot');
    await until(() => top(`return /first answer/.test(document.getElementById('list').textContent)`), 8000);
    await top(`const st = document.querySelector('#list .it'); st.click(); return 1`); await press('a'); await until(async () => /true/.test(await field()), 3000);
    await cmd('Input.insertText', { text: 'abcdef' });
    await sleep(400);
    await ev(`d.getElementById('ed').setSelectionRange(2, 4); return 1`);
    run('t17', docT, '--live', '--reply', '1', 'second answer', '--from', 'bot');
    await until(() => ev(`return /second answer/.test(d.querySelector('#__jd_card').textContent)`), 8000);
    check('typing: a card built again keeps text, caret and keyboard', (await field()) === 'abcdef,true,2,4', await field());
    // the tab is not shown: its card does not take the keyboard, and has it again when it is shown
    await top(`show(tabs.find(t => t.name === 'other.html').id); return 1`); await sleep(400);
    run('t17', docT, '--live', '--reply', '1', 'third answer', '--from', 'bot');
    await sleep(900);
    const where = await top(`return [document.activeElement === frames[active], frames[active].contentDocument.title].join()`);
    await top(`show(tabs.find(t => t.name === 'typing.html').id); return 1`);
    check('typing: the card of a tab that is not shown does not take the keyboard', where === 'true,other', where);
    check('typing: its field has it when the tab is shown again', !!(await until(async () => /^abcdef,true/.test(await field()), 3000)), await field());
    // zoomed out, the card is in the window; the page loads itself again
    await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: '-', ctrlKey: true, bubbles: true })); return 1`);
    const hosted = () => top(`const t = document.querySelector('.jdhost #ed'); return !!t && document.activeElement === t && t.value`);
    const inHost = await until(hosted, 3000);
    await ev(`w.gone = 1; w.location.reload(); return 1`);
    await until(() => ev(`return !w.gone && !!d.getElementById('__jd_marks')`), 8000); await sleep(400);
    check('typing: a page that loads again does not take the keyboard from the card beside it', inHost === 'abcdef' && (await hosted()) === 'abcdef', `${inHost} ${await hosted()}`);
    await top(`document.querySelector('.jdhost #ed').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1`);
    await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true })); return 1`);

    // a just-doc that was started again counts the opened documents from the start
    await top(`sync({ tabs, groups, opened: 1, focus: tabs.find(t => t.name === 'other.html').id }); return 1`);
    check('typing: the connection to a restarted just-doc does not change the tab', (await active()) === 'typing.html');

    await press('Escape');   // the card covers the fields
    await until(() => ev(`return !d.querySelector('#__jd_card .card')`), 3000);
    // what was filled in outlasts a new version and a reload of the window
    await real('[name=note]', '!'); await real('[name=pw]', 'secret'); await real('#noname', 'unnamed'); await real('[name=pick][value=B]'); await real('[name=box]');
    await ev(`const s = d.querySelector('[name=sel]'); s.value = 'two'; s.dispatchEvent(new w.Event('change', { bubbles: true })); return 1`);
    await real('[name=long]', 'long text'); await ev(`d.activeElement.setSelectionRange(4, 4); return 1`);
    const form = () => ev(`const v = n => d.querySelector('[name=' + n + ']').value; return [v('note'), v('free'), v('pw'), d.getElementById('noname').value, v('long'), v('sel'), d.querySelector('[name=pick]:checked')?.value, d.querySelector('[name=box]').checked].join('|')`);
    const filled = await form();
    write('new default');
    await shows(3);
    const note = (await form()).split('|')[0];
    check('typing: the changed fields stay after a new version, the others have its values, no password', note.length === 5 && (await form()) === `${note}|new default||unnamed|long text|two|B|true`, filled + ' -> ' + await form());
    check('typing: the field that was written in has the keyboard and its caret', (await ev(`const a = d.activeElement; return [a.name, a.selectionStart, d.hasFocus()].join()`)) === 'long,4,true');
    check('typing: a password is not stored', !(await top(`return JSON.stringify({ ...sessionStorage, ...localStorage })`)).includes('secret'));
    await cmd('Page.reload'); await shows(3);
    check('typing: they stay after a reload of the window too', !!(await until(async () => (await form()) === `${note}|new default||unnamed|long text|two|B|true`, 5000)), await form());
    // opened by a command while a text field is written in
    await real('[name=long]'); const docV = join(site, 'third.html'); writeFileSync(docV, '<!doctype html><title>third</title><p>third</p>');
    run('t17', docV, '--live'); await until(async () => (await pill('')) === 'new', 8000);
    check('typing: a page opened while a field of the page is written in does not take the window', (await active()) === 'typing.html' && (await pill('')) === 'new', await active());
    await ev(`d.activeElement.blur(); return 1`);
    run('t17', docU, '--live');
    check('typing: else the opened page is shown, as before', !!(await until(async () => (await active()) === 'other.html', 8000)), await active());
    await top(`show(tabs.find(t => t.name === 'typing.html').id); return 1`);

    // handed over: the next version shows its own values
    await ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })); return 1`);
    await until(() => top(`return /^Handed over/.test(document.getElementById('toast').textContent)`), 5000);
    write('after'); await shows(4);
    check('typing: after a hand-over the next version shows its own values', (await form()) === 'note|after||unnamed||one||false', await form());

    // a without a move of the mouse after the page was loaded again
    const p2 = await ev(`const r = d.getElementById('p2').getBoundingClientRect(), F = f.getBoundingClientRect(); return [F.left + r.left + 20, F.top + r.top + r.height / 2]`);
    await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p2[0], y: p2[1] });
    write('again'); await shows(5);
    await press('Escape'); await press('a');
    check('typing: a works after a new version without moving the mouse', !!(await until(async () => /true/.test(await field()), 3000)));
    await ev(`d.getElementById('ed').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1`);

    // gb twice at once
    await press('g'); await press('b'); await press('g'); await press('b'); await sleep(900);
    check('typing: gb pressed twice quickly leaves the page as it is now', (await top(`return document.querySelectorAll('iframe.ol').length`)) === 0);
    await press('g'); await press('b');
    check('typing: gb still shows the page as it was', !!(await until(() => top(`return document.querySelectorAll('iframe.ol').length === 1`), 5000)));
    await top(`const w = document.querySelector('iframe.ol').contentWindow; return 1`); await press('Escape');

    // a link to another site, and a frame that went there
    await ev(`w.opened = []; w.open = (...a) => { w.opened.push(a[0]); }; d.getElementById('out').click(); return 1`); await sleep(400);
    check('typing: a link to another site opens outside the frame', (await ev(`return d.title + ' ' + w.opened.join()`)) === `typing 5 http://localhost:${SP}/x.html`);
    await top(`const t = tabs.find(t => t.name === 'other.html'); tabs.splice(0, 0, tabs.splice(tabs.indexOf(t), 1)[0]); frames[t.id].contentWindow.location = 'http://localhost:${SP}/'; return 1`);
    await until(() => top(`return !frames[tabs.find(t => t.name === 'other.html').id].contentDocument`), 5000);
    writeFileSync(docU, '<!doctype html><title>other 2</title><p>other</p>'); write('last');
    check('typing: a frame that went to another site does not stop the other tabs', !!(await shows(6)));
    check('typing: it shows its page again when its file changes', !!(await until(() => top(`return frames[tabs.find(t => t.name === 'other.html').id].contentDocument?.title === 'other 2'`), 8000)));
  }

  // ---- the marks follow the page: what its scripts draw again, scrolled boxes, long pages ----
  {
    const at = new Date(Date.now() - 60000);
    const show = async (name, body, annots) => {
      const f = join(site, name + '.html'), json = join(site, name + '.live.comments.json');
      if (annots) writeFileSync(json, JSON.stringify({ doc: name + '.html', kind: 'live', annots: annots.map((a, i) => ({ id: 'k' + i, n: i + 1, kind: 'text', comment: 'c' + i, created: '2026-01-01T00:00:00Z', replies: [], ...a })) }));
      writeFileSync(f, `<!doctype html><meta charset="utf-8"><title>${name}</title><style>body { margin: 30px; font: 16px sans-serif }</style>${body}`); utimesSync(f, at, at);
      run('t18', f, '--live');
      await until(() => ev(`return d.title === '${name}' && !!d.getElementById('__jd_marks')`), 15000);
      return json;
    };
    const quote = (q, id = null, o = {}) => ({ text: q, anchor: { id, src: null, path: null, selector: 'body > p:nth-of-type(1)', tag: 'p', quote: q, prefix: '', suffix: '', ...o } });
    // how far the mark of comment k is from the left top corner of the element, null without a mark
    const off = (k, q) => `(() => { const m = d.querySelector('#__jd_hl [data-id="${k}"]'), e = d.querySelector('${q}'); if (!m || !e) return null; const r = m.getBoundingClientRect(), s = e.getBoundingClientRect(); return Math.round(Math.abs(r.left - s.left) + Math.abs(r.top - s.top)); })()`;
    const lost = () => top(`return (document.getElementById('list').textContent.match(/not found on the page/g) || []).length`);
    const frames = n => ev(`return new Promise(r => { let n = ${n}; (function f() { n-- ? w.requestAnimationFrame(f) : r(1); })(); })`);

    // an element that a script draws some time after the load, draws again, and takes away
    const json = await show('follow', `<div id="top" style="height:20px"></div><div id="box"></div><p id="other">Other words of the page.</p>
<details id="more"><summary>more</summary><div style="height:150px"></div></details>
<div id="scroll" style="height:120px;overflow:auto"><p id="inner">Inner words of a box.</p><div style="height:600px"></div></div><p id="low">Low words of the page.</p><div style="height:2000px"></div>
<script>window.render = () => document.getElementById('box').innerHTML = '<p>Alpha beta gamma delta</p>'; setTimeout(render, 2500);</script>`,
      [quote('Alpha beta'), quote('Inner words', 'inner'), quote('Low words', 'low'), quote('Other words', 'other')]);
    const bytes = () => readFileSync(json, 'utf8'), first = bytes();
    check('a page that sets no background is white, as in a browser',
      (await ev(`return w.getComputedStyle(d.body).backgroundColor`)) === 'rgba(0, 0, 0, 0)' && (await top(`return getComputedStyle(document.querySelector('iframe.on')).backgroundColor`)) === 'rgb(255, 255, 255)');
    check('follow: what a script draws seconds after the load gets its mark at once', !!(await until(() => ev(`return !!d.querySelector('#box p')`), 8000, 20)) && !!(await until(async () => (await ev(`return ${off('k0', '#box p')}`)) < 3, 700, 50)));
    await until(() => top(`return document.querySelectorAll('#list .it').length === 4`), 3000);
    check('follow: the list does not call it lost', (await lost()) === 0);
    await ev(`w.render(); return 1`); await sleep(350);
    check('follow: drawn again by a script it keeps its mark', (await ev(`return ${off('k0', '#box p')}`)) < 3 && (await ev(`return d.querySelectorAll('#__jd_hl [data-id]').length`)) === 4);
    await shot('20-drawn-again.png');

    // scrolled and moved: the mark is there in the next frames, not after the next second
    const scrolled = [];
    for (const y of [40, 10, 60, 25]) { await ev(`d.getElementById('scroll').scrollTop = ${y}; return 1`); await frames(3); scrolled.push(await ev(`return ${off('k1', '#inner')}`)); }
    check('follow: a mark in a scrolled box goes with it at once', scrolled.every(x => x !== null && x < 3), scrolled.join());
    const moved = [];
    for (const js of [`d.getElementById('more').open = true`, `d.getElementById('top').style.height = '90px'`, `d.getElementById('more').open = false`, `d.styleSheets[0].insertRule('#top { padding-top: 33px }')`]) {
      await ev(`${js}; return 1`); await sleep(350); moved.push(await ev(`return ${off('k2', '#low')}`)); }
    check('follow: marks move with the layout (an opened box, a style, a style sheet)', moved.every(x => x !== null && x < 3), moved.join());

    // a field that is written in while the page draws itself all the time; nothing is saved by that
    await sleep(2500);
    check('follow: placing saves nothing when every comment is found', bytes() === first);
    await select('other', 0, 5); await press('a');
    await until(() => ev(`return d.activeElement?.id === 'ed'`), 3000); await sleep(400);
    await cmd('Input.insertText', { text: 'half a comment' });
    await ev(`const e = d.getElementById('ed'); e.setSelectionRange(3, 5); e.mine = 1; w.n = 0; (function f() { w.render(); if (++w.n % 20 === 0) d.getElementById('box').replaceChildren(); if (!w.stop) w.requestAnimationFrame(f); })(); return 1`);
    const before = bytes(); await sleep(2500);
    check('follow: a page that draws itself all the time leaves the open field alone', (await ev(`const e = d.getElementById('ed'); return [e?.mine, e?.value, e?.selectionStart, e?.selectionEnd, d.activeElement === e].join()`)) === '1,half a comment,3,5,true');
    check('follow: and causes no saves', bytes() === before && JSON.parse(before).annots.every(a => !a.detached));
    await ev(`w.stop = 1; d.getElementById('ed').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1`);
    // taken away for good: listed as not found, and back when it is drawn again
    await sleep(300); await ev(`d.getElementById('box').replaceChildren(); return 1`);
    check('follow: an element taken away is listed as not found', !!(await until(async () => (await lost()) === 1, 3000)));
    await ev(`w.render(); return 1`);
    check('follow: and is found when it is drawn again', !!(await until(async () => (await lost()) === 0 && (await ev(`return ${off('k0', '#box p')}`)) < 3, 3000)));

    // a long page: one read of its text for all comments, and few of them while it changes all the time
    const long = Array.from({ length: 1500 }, (_, i) => `<p>Paragraph ${i} ${'with some words in it that make a line of text '.repeat(6)}</p>`).join('');
    const N = 30, near = { selector: 'body > p:nth-of-type(3)' };
    const longJson = await show('long', `<p id="count">0</p>${long}`, [...Array.from({ length: N }, (_, i) => quote(`Paragraph ${i * 40} with`, null, near)), quote('words that are nowhere', null, { selector: 'body > b' })]);
    await until(async () => stored(longJson)[N]?.detached && (await lost()) === 1, 15000);
    check('follow: long page: every comment is placed', (await ev(`return d.querySelectorAll('#__jd_hl [data-id]').length`)) === N);
    await top(`window.slow = []; new PerformanceObserver(l => { for (const e of l.getEntries()) slow.push(Math.round(e.duration)); }).observe({ entryTypes: ['longtask'] }); return 1`);
    run('t18', join(site, 'long.html'), '--live', '--reply', '3', 'an answer', '--from', 'bot');
    await until(() => top(`return /an answer/.test(document.getElementById('list').textContent)`), 8000); await sleep(300);
    const slow = await top(`return slow`);
    check('follow: long page: a reply does not hold up the window', Math.max(0, ...slow) < 400, `longest ${slow} ms`);
    const reads = await ev(`const make = d.createTreeWalker; let n = 0; d.createTreeWalker = function (...a) { n++; return make.apply(this, a); };
      return new Promise(done => { const from = w.performance.now(); let i = 0; (function f() { d.getElementById('count').textContent = ++i; if (w.performance.now() - from < 3000) w.requestAnimationFrame(f); else { delete d.createTreeWalker; done([n, i]); } })(); })`);
    check('follow: a page that changes in every frame is read a few times a second only', reads?.[0] >= 1 && reads[0] <= 24 && reads[1] > 24, `${reads} reads, frames in 3 s`);
  }

  // ---- Ctrl+w: what just-doc does not take closes the whole window ----
  {
    // a picture that never comes: the page stays in loading
    const never = createServer(() => {}); await new Promise(r => never.listen(0, '127.0.0.1', r));
    const page = (name, body) => { const f = join(site, name + '.html'); writeFileSync(f, `<!doctype html><title>${name}</title><p id="p">Words of ${name}</p>${body}`); run('t18', f, '--live'); };
    const shown = name => until(() => top(`return tabs.find(t => t.id === active)?.name === '${name}.html' && !!frames[active].contentDocument?.getElementById('p')`), 10000);
    // presses the key where the keyboard is; returns whether it was taken, and whether the tab is closed
    const ctrlW = async (name, where = '') => {
      await top(`let w = frames[active].contentWindow; ${where} w.focus(); window.took = null; return 1`);
      await sleep(150);
      await top(`let w = frames[active].contentWindow; ${where} const e = new w.KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true, cancelable: true }); w.document.body.dispatchEvent(e); window.took = e.defaultPrevented; return 1`);
      const took = await top('return window.took');
      return [took, !!(await until(() => top(`return !tabs.some(t => t.name === '${name}.html')`), 1500))].join();
    };
    page('w-slow', `<img src="http://127.0.0.1:${never.address().port}/x">`);
    await shown('w-slow');
    const state = await ev('return d.readyState'), slow = await ctrlW('w-slow');
    check('Ctrl+w: closes the tab of a page that is still loading, not the window', state !== 'complete' && slow === 'true,true', `${state} ${slow}`);
    page('w-frame', '<iframe srcdoc="<p>inner</p>"></iframe>');
    await shown('w-frame'); await sleep(500);
    const inner = await ctrlW('w-frame', 'w = w[0];');
    check('Ctrl+w: the same with the keyboard in a frame of the page', inner === 'true,true', inner);
    page('w-open', '');
    await shown('w-open'); await sleep(500);
    await ev(`const r = d.createRange(); r.selectNodeContents(d.getElementById('p')); const s = d.getSelection(); s.removeAllRanges(); s.addRange(r); return 1`);
    await press('a'); await until(() => top('return LIVE.writing(active)'), 3000);
    const open = await ctrlW('w-open');
    check('Ctrl+w: an open comment keeps its tab', open === 'true,false', open);
    never.closeAllConnections?.(); never.close();
  }


  // 13. Ctrl+Enter with nobody waiting wakes the assistant of the other machine, Q stops its --wait
  {
    const sends = () => { try { return readFileSync(hcSends, 'utf8').split('\n').filter(Boolean).map(l => l.split('\t')); } catch { return []; } };
    const agentIs = (term, st) => writeFileSync(join(hcState, 'get-' + term), JSON.stringify({ status: st ? { app: 'claude-code', state: st } : null }));
    const tabsNow = async () => (await (await fetch(base + '/api/tabs')).json()).tabs;
    const said = () => top(`const t = document.getElementById('toast'), f = document.querySelector('iframe.on'), g = f && f.contentDocument && f.contentDocument.getElementById('toast');
      return t.style.display === 'block' ? t.textContent : g && g.style.display === 'block' ? g.textContent : ''`);
    const ctrlEnter = () => ev(`d.activeElement && d.activeElement.blur(); d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); return 1`);
    const bigQ = () => ev(`d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Q', shiftKey: true, bubbles: true})); return 1`);
    const remoteOpen = async (file, term, ...more) => {
      spawnSync(venv, [file, ...more, '--no-window', '--port', String(RP)], { env: { ...env(term), WAYLAND_DISPLAY: '', DISPLAY: '' }, stdio: 'ignore', timeout: 60000 });
      await until(async () => spawnSync(venv, ['--hc-terminal', term, '--print', '--port', String(RP)], { encoding: 'utf8' }).status === 0, 15000);
      const h = hcm(term, 'fake');
      const name = 'fake: ' + file.split('/').pop();
      const t = await until(async () => (await tabsNow()).find(x => x.remote === 'fake' && x.name === name), 10000);
      await until(() => top(`return document.querySelector('iframe.on')?.src.includes('${t.id}') ? 1 : 0`), 5000);
      await sleep(1500);
      return t;
    };
    const quote = x => /^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, `'"'"'`)}'`;
    const before = sends().length, before0 = before;


    // a live page of this machine, in each state of the assistant
    const localOpen = async (name, term) => {
      const file = join(site, name);
      writeFileSync(file, page(name));
      run(term, file, '--live');
      const t = await until(async () => (await tabsNow()).find(x => x.path === file), 10000);
      await until(() => top(`return document.querySelector('iframe.on')?.src.includes('${t.id}') ? 1 : 0`), 10000)
        || await top(`show(${JSON.stringify(t.id)}); return 1`);
      await until(() => ev(`return w.threeOK && !!d.querySelector('#plot .main-svg')`), 20000);
      await sleep(1000);
      return { ...t, file };
    };
    agentIs('lw1', 'done');
    const l1 = await localOpen('local wake.html', 'lw1');
    const helpOpen = await top(`return [document.getElementById('help').classList.contains('open'), document.getElementById('fhint').textContent, document.querySelector('iframe.on')?.src, ${JSON.stringify(l1.id)}]`);
    await ctrlEnter();
    check('live page: the window says the assistant session was told, with the command',
      !!(await until(async () => /^Handed over: the assistant session was told to run --wait/.test(await said()), 8000)), (await said()) + JSON.stringify(helpOpen));
    check('the line has the quoted path and --live', sends().at(-1)?.[0] === 'lw1'
      && sends().at(-1)[1] === `The author handed over comments on local wake.html in just-doc. Run this, then answer them (just-doc --guide says how): just-doc ${quote(l1.file)} --live --wait`, JSON.stringify(sends().slice(-1)));
    check('the light of its tab says so', /told to run --wait/.test(await top(`return document.querySelector('.tab.on u')?.title || [...document.querySelectorAll('u')].map(u => u.title).join('|')`) || ''));
    await shot('wake-live-sent.png');
    await ctrlEnter(); await sleep(1500);
    check('a second Ctrl+Enter sends no second line', sends().length === before0 + 1, JSON.stringify(sends().slice(before0)));
    agentIs('lw2', null);
    await localOpen('local shell.html', 'lw2');
    await ctrlEnter();
    check('live page, plain shell: nobody could be told, and how to start --live --wait',
      !!(await until(async () => /^Handed over, but nobody could be told .*: start just-doc --live --wait$/.test(await said()), 8000)) && sends().length === before0 + 1, await said());
    await shot('wake-live-none.png');
    agentIs('lw3', 'working');
    await localOpen('local busy.html', 'lw3');
    await ctrlEnter();
    check('live page, assistant works: it is told when it is done',
      !!(await until(async () => /^Handed over: the assistant session is busy and is told when it is done/.test(await said()), 8000)) && sends().length === before0 + 1, await said());
    await shot('wake-live-busy.png');
    agentIs('lw3', 'done');
    check('then it is told, and the window says so', !!(await until(async () => /^Handed over: the assistant session was told/.test(await said()), 10000)) && sends().length === before0 + 2, await said());
    agentIs('lw4', 'done');
    writeFileSync(join(hcState, 'fail'), '');
    await localOpen('local fail.html', 'lw4');
    await ctrlEnter();
    check('live page, hc send fails: the window says so',
      !!(await until(async () => /^Handed over, but telling the assistant session failed: start just-doc --live --wait$/.test(await said()), 8000)), await said());
    await shot('wake-live-failed.png');
    rmSync(join(hcState, 'fail'));
    // Q on a live page: ends its --wait with status 3, leaves comments alone, a --wait started later is not stopped
    agentIs('lw5', 'done');
    const l5 = await localOpen('local stop.html', 'lw5');
    await bigQ();
    check('live page: Q with nobody waiting only says so', !!(await until(async () => /^Nobody is waiting; nothing to stop/.test(await said()), 4000)), await said());
    const lw = spawn(venv, [l5.file, '--live', '--wait', '--no-window', '--port', String(SP)], { env: env('lw5'), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(lw);
    let lout = ''; lw.stdout.on('data', c => lout += c); lw.stderr.on('data', c => lout += c);
    let lcode = null; lw.on('exit', c => lcode = c);
    await until(async () => (await tabsNow()).find(x => x.id === l5.id)?.waiting, 15000);
    await sleep(1500);
    check('live page: a Q from before did not stop a --wait that started later', lcode === null);
    await shot('wake-live-waiting.png');
    await bigQ();
    check('live page: Q ends it with status 3', !!(await until(() => lcode === 3, 8000)) && /the author stopped the wait; nothing was handed over/.test(lout), `${lcode} ${lout}`);
    check('live page: the window says so, and the tab is not lit', !!(await until(async () => /^Stopped the wait/.test(await said()), 4000))
      && (await tabsNow()).find(x => x.id === l5.id).waiting === false);
    await shot('stop-live.png');

    const rbefore = sends().length;
    // a live page of the other machine: an assistant that does not work is told there, with --live in the command
    const wpage = join(site, 'remote wake.html');
    writeFileSync(wpage, page('w1'));
    agentIs('rw1', 'done');
    const wt = await remoteOpen(wpage, 'rw1', '--live');
    await ctrlEnter();
    check('remote live page: the window says the assistant session was told',
      !!(await until(async () => /^Handed over: the assistant session was told to run --wait/.test(await said()), 8000)), await said());
    check('the line was sent there, once, with the exact command', sends().length === rbefore + 1 && sends().at(-1)[0] === 'rw1'
      && sends().at(-1)[1] === `The author handed over comments on remote wake.html in just-doc. Run this, then answer them (just-doc --guide says how): just-doc ${quote(wpage)} --live --wait`, JSON.stringify(sends().slice(rbefore)));
    check('the tab list here carries it', (await until(async () => (await tabsNow()).find(x => x.id === wt.id)?.wake === 'sent', 5000)) && (await tabsNow()).find(x => x.id === wt.id).pending);
    await shot('remote-wake-sent.png');

    // a PDF of the other machine: a plain shell, so nobody could be told
    const wpdf = join(site, 'remote wake.pdf');
    spawnSync(join(repo, '.venv', 'bin', 'python'), ['-c', 'import sys; from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(300, 200); w.write(sys.argv[1])', wpdf]);
    agentIs('rw2', null);
    const pt = await remoteOpen(wpdf, 'rw2');
    await until(() => ev(`return w.__ready === true`), 15000);
    await ctrlEnter();
    check('remote PDF: a plain shell, the window says nobody could be told',
      !!(await until(async () => /^Handed over, but nobody could be told .*: start just-doc --wait$/.test(await said()), 8000)), await said());
    check('and nothing was typed into the shell there', sends().length === rbefore + 1);
    await shot('remote-wake-none.png');
    agentIs('rw2', 'working');
    const pk = join(site, 'remote busy.pdf');
    spawnSync(join(repo, '.venv', 'bin', 'python'), ['-c', 'import sys; from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(300, 200); w.write(sys.argv[1])', pk]);
    agentIs('rw3', 'working');
    const bt = await remoteOpen(pk, 'rw3');
    await until(() => ev(`return w.__ready === true`), 15000);
    await ctrlEnter();
    check('remote PDF, assistant works: the window says it is told when it is done',
      !!(await until(async () => /^Handed over: the assistant session is busy and is told when it is done/.test(await said()), 8000)), await said());
    agentIs('rw3', 'done');
    check('and once it is done it is told there', !!(await until(() => sends().length === rbefore + 2, 10000)) && sends().at(-1)[1].endsWith(`just-doc ${quote(pk)} --wait`), JSON.stringify(sends().slice(rbefore)));

    // Q on a remote live page and a remote PDF ends the --wait there with status 3
    for (const [file, term, more] of [[join(site, 'remote q.html'), 'rq1', ['--live']], [join(site, 'remote q.pdf'), 'rq2', []]]) {
      if (file.endsWith('.html')) writeFileSync(file, page('q'));
      else spawnSync(join(repo, '.venv', 'bin', 'python'), ['-c', 'import sys; from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(300, 200); w.write(sys.argv[1])', file]);
      agentIs(term, 'done');
      const qt = await remoteOpen(file, term, ...more);
      if (!file.endsWith('.html')) await until(() => ev(`return w.__ready === true`), 15000);
      const waiter = spawn(venv, [file, ...more, '--wait', '--no-window', '--port', String(RP)], { env: { ...env(term), WAYLAND_DISPLAY: '', DISPLAY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
      procs.push(waiter);
      let out = ''; waiter.stdout.on('data', c => out += c); waiter.stderr.on('data', c => out += c);
      let code = null; waiter.on('exit', c => code = c);
      const what = file.endsWith('.html') ? 'remote live page' : 'remote PDF';
      check(`${what}: its tab here is lit while the --wait waits there`, !!(await until(async () => (await tabsNow()).find(x => x.id === qt.id)?.waiting, 15000)));
      await bigQ();
      check(`${what}: Q ends the --wait there with status 3`, !!(await until(() => code === 3, 10000)) && /the author stopped the wait; nothing was handed over/.test(out), `${code} ${out}`);
      check(`${what}: the window says so, and the light is off`, !!(await until(async () => /^Stopped the wait/.test(await said()), 5000))
        && !!(await until(async () => (await tabsNow()).find(x => x.id === qt.id)?.waiting === false, 8000)), await said());
      await bigQ();
      check(`${what}: Q with nobody waiting there only says so`, !!(await until(async () => /^Nobody is waiting; nothing to stop/.test(await said()), 5000)), await said());
      await shot('remote-stop-' + (file.endsWith('.html') ? 'live' : 'pdf') + '.png');
    }
  }

  check('no uncaught exceptions', excs.length === 0, excs[0]);
} catch (e) {
  check('test run', false, e.stack || String(e));
} finally {
  try { ws?.close(); } catch {}
  for (const p of procs.reverse()) { try { p.kill('SIGTERM'); } catch {} }
  // just-doc runs in the background, not as a child of this test
  for (const p of [SP, SP + 1]) { try { await fetch(`http://127.0.0.1:${p}/api/quit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch {} }
  await sleep(500);
  for (const p of procs) { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {} }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
