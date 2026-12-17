// Test of the hc labels: the just-doc server labels the hc terminal of its documents
// (just-doc=live, just-doc=waiting, removed). It also tests what hc is asked when the author hands
// comments over and nobody waits (the assistant is woken with `hc send`) and the Q that stops a
// --wait. See tests/README.md.
//
// hc is a fake on the PATH that notes its arguments (and answers `hc get` from files); the test
// never inherits the HC_TERMINAL_ID of its own terminal. No browser is needed.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const P = +(process.env.LABELS_PORT || 8968), base = `http://127.0.0.1:${P}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + String(info).slice(0, 400)}`);
  if (!ok) failed++;
};
const tmp = mkdtempSync(join(tmpdir(), 'just-doc-labels-'));
const procs = [];
try {
  const bin = join(tmp, 'bin'), site = join(tmp, 'site'), log = join(tmp, 'hc.log');
  mkdirSync(bin); mkdirSync(site);
  const state = join(tmp, 'hcstate'), sendLog = join(tmp, 'sends.log'), getLog = join(tmp, 'gets.log');
  mkdirSync(state);
  // label: noted as it is; get: the JSON in state/get-<terminal> (none: no such terminal); send: noted, fails when state/fail is there
  writeFileSync(join(bin, 'hc'), `#!/bin/sh
case "$1" in
  label) echo "$@" >> ${JSON.stringify(log)} ;;
  get) echo "$2" >> ${JSON.stringify(getLog)}; [ -f ${JSON.stringify(state)}/get-"$2" ] || exit 1; cat ${JSON.stringify(state)}/get-"$2" ;;
  send) printf '%s\\t%s\\n' "$2" "$3" >> ${JSON.stringify(sendLog)}; [ -f ${JSON.stringify(state)}/fail ] && exit 1; exit 0 ;;
esac
`, { mode: 0o755 });
  const doc = join(site, 'page.html');
  writeFileSync(doc, '<!doctype html><title>p</title><p>page</p>');
  const venv = join(repo, '.venv', 'bin', 'just-doc');
  // the PATH starts with the fake hc, and the terminal of this test is T1, not the real one
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: 'T1',
    XDG_CACHE_HOME: join(tmp, 'cache'), XDG_CONFIG_HOME: join(tmp, 'config') };
  const args = (...a) => [doc, '--live', '--port', String(P), '--no-window', ...a];
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } };
  const last = () => calls().at(-1);
  const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };

  const srv = spawn(venv, args(), { env, stdio: 'ignore' });
  procs.push(srv);
  check('open: the terminal is labelled live', await until(() => last() === 'label T1 just-doc=live'), calls());
  const key = (await (await fetch(base + '/api/tabs')).json()).tabs[0].id;

  const w = spawn(venv, args('--wait'), { env, stdio: 'ignore' });
  procs.push(w);
  check('--wait: waiting', await until(() => last() === 'label T1 just-doc=waiting'), calls());
  const json = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  await fetch(`${base}/api/done?d=${key}`, json);
  check('Ctrl+Enter: live again', await until(() => last() === 'label T1 just-doc=live'), calls());

  await fetch(`${base}/api/close?d=${key}`, json);
  check('the tab closed: the label is removed', await until(() => last() === 'label T1 just-doc='), calls());

  spawnSync(venv, args(), { env });
  check('opened again: live', await until(() => last() === 'label T1 just-doc=live'), calls());
  await fetch(`${base}/api/quit`, json);
  check('quit: the label is removed', await until(() => last() === 'label T1 just-doc='), calls());
  let stopped = false;
  for (let i = 0; i < 50 && !stopped; i++) { await sleep(100); try { await fetch(base + '/api/tabs'); } catch { stopped = true; } }
  check('just-doc stopped', stopped);


  // ---- waking the assistant (Ctrl+Enter with nobody waiting) and Q (stop the wait) ----
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  const tabs = async () => (await (await fetch(base + '/api/tabs')).json()).tabs;
  const tabOf = async key => (await tabs()).find(t => t.id === key);
  const sends = () => { try { return readFileSync(sendLog, 'utf8').split('\n').filter(Boolean).map(l => l.split('\t')); } catch { return []; } };
  const gets = term => { try { return readFileSync(getLog, 'utf8').split('\n').filter(l => l === term).length; } catch { return 0; } };
  const agent = (term, st) => writeFileSync(join(state, 'get-' + term), JSON.stringify({ address: term, status: { app: 'claude-code', state: st } }));
  const shell = term => writeFileSync(join(state, 'get-' + term), JSON.stringify({ address: term, status: null, foreground: { name: 'bash' } }));
  const quote = x => /^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, `'"'"'`)}'`;   // as shlex.quote does
  const open = (file, term, ...more) => {
    spawnSync(venv, [file, ...more, '--port', String(P), '--no-window'], { env: { ...env, HC_TERMINAL_ID: term }, timeout: 30000 });
    return tabs().then(ts => ts.find(t => t.path === file).id);
  };
  const run = (file, term, ...more) => {
    const p = spawn(venv, [file, ...more, '--port', String(P), '--no-window'], { env: { ...env, HC_TERMINAL_ID: term }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', c => p.out += c); p.stderr.on('data', c => p.out += c);
    p.done = new Promise(r => p.on('exit', code => r(code)));
    procs.push(p);
    return p;
  };
  const rname = "my 'odd' page.html";
  const odd = join(site, rname);
  writeFileSync(odd, '<!doctype html><title>odd</title><p>odd</p>');
  const pdf = join(site, 'plain book.pdf');
  writeFileSync(pdf, '%PDF-1.4\n');
  spawn(venv, args(), { env, stdio: 'ignore' });
  await until(async () => { try { return (await tabs()).length === 1; } catch { return false; } }, 8000);

  // an assistant that does not work: told once, with the exact command
  agent('A1', 'done');
  const k1 = await open(odd, 'A1', '--live');
  const h1 = await post(`/api/done?d=${k1}`);
  check('no one waits: the answer says it looks for the session', h1.listening === false && h1.wake === 'checking', JSON.stringify(h1));
  check('an assistant that is not working is told', await until(() => sends().length === 1), sends());
  check('with the hand-over, the quoted path and --live', sends()[0]?.[0] === 'A1'
    && sends()[0][1] === `The author handed over comments on ${rname} in just-doc. Run this, then answer them (just-doc --guide says how): just-doc ${quote(odd)} --live --wait`, sends());
  check('the window gets "sent"', await until(async () => (await tabOf(k1)).wake === 'sent'), JSON.stringify(await tabOf(k1)));
  const h1b = await post(`/api/done?d=${k1}`);
  await sleep(1500);
  check('a second Ctrl+Enter sends no second line', h1b.wake === 'sent' && sends().length === 1, sends());
  // a --wait takes it: no more wake, and the next hand-over is told again
  const w1 = run(odd, 'A1', '--live', '--wait');
  check('a --wait takes the hand-over', await w1.done === 0 && /handed|comment|waiting/i.test(w1.out) && (await tabOf(k1)).wake === '', w1.out);
  const h1c = await post(`/api/done?d=${k1}`);
  check('after it was taken, the next hand-over is told again', await until(() => sends().length === 2) && h1c.wake === 'checking', sends());

  // a PDF: no --live in the command
  agent('A2', 'idle');
  const k2 = await open(pdf, 'A2');
  await post(`/api/done?d=${k2}`);
  check('a PDF: the command has no --live', await until(() => sends().length === 3)
    && sends()[2][1].endsWith(`Run this, then answer them (just-doc --guide says how): just-doc ${quote(pdf)} --wait`), sends());

  // never into a plain shell, and not into a terminal that is gone, and not without a terminal
  shell('S1');
  writeFileSync(join(site, 'two.html'), '<!doctype html><title>two</title>two');
  const k3b = await open(join(site, 'two.html'), 'S1', '--live');
  const h3 = await post(`/api/done?d=${k3b}`);
  check('a plain shell: nobody could be told', await until(async () => (await tabOf(k3b)).wake === 'none') && h3.wake === 'checking', JSON.stringify(await tabOf(k3b)));
  check('and nothing is typed into it', sends().length === 3 && gets('S1') >= 1, sends());
  writeFileSync(join(site, 'three.html'), '<!doctype html><title>three</title>three');
  const k4 = await open(join(site, 'three.html'), 'GONE', '--live');
  await post(`/api/done?d=${k4}`);
  check('a terminal that is gone: nobody could be told', await until(async () => (await tabOf(k4)).wake === 'none') && sends().length === 3);
  writeFileSync(join(site, 'four.html'), '<!doctype html><title>four</title>four');
  const k5 = await open(join(site, 'four.html'), '', '--live');
  const h5 = await post(`/api/done?d=${k5}`);
  check('no hc terminal: told at once that nobody could be', h5.wake === 'none' && (await tabOf(k5)).wake === 'none' && sends().length === 3, JSON.stringify(h5));
  agent('S1', 'done');
  await post(`/api/done?d=${k3b}`);
  check('a new Ctrl+Enter looks again after "none": the shell became an assistant', await until(() => sends().length === 4) && sends()[3][0] === 'S1', sends());

  // the assistant works: not told yet, told once when it stops, if the hand-over is still there
  writeFileSync(join(site, 'five.html'), '<!doctype html><title>five</title>five');
  agent('W1', 'working');
  const k6 = await open(join(site, 'five.html'), 'W1', '--live');
  await post(`/api/done?d=${k6}`);
  check('a working assistant: "busy" in the window', await until(async () => (await tabOf(k6)).wake === 'busy'), JSON.stringify(await tabOf(k6)));
  await sleep(4500);
  check('and nothing is sent while it works', sends().length === 4 && gets('W1') >= 2, [sends(), gets('W1')]);
  agent('W1', 'done');
  check('it is told once it stopped working', await until(() => sends().length === 5, 8000) && sends()[4][0] === 'W1', sends());
  check('"sent" in the window', await until(async () => (await tabOf(k6)).wake === 'sent'));
  await sleep(4000);
  check('and told only once', sends().length === 5, sends());

  // a --wait takes the hand-over while the assistant works: nothing is sent later
  writeFileSync(join(site, 'six.html'), '<!doctype html><title>six</title>six');
  agent('W2', 'working');
  const k7 = await open(join(site, 'six.html'), 'W2', '--live');
  await post(`/api/done?d=${k7}`);
  await until(async () => (await tabOf(k7)).wake === 'busy');
  const w7 = run(join(site, 'six.html'), 'W2', '--live', '--wait');
  check('the assistant runs --wait itself and gets it', await w7.done === 0);
  agent('W2', 'done');
  await sleep(4500);
  check('then it is not told', sends().length === 5 && (await tabOf(k7)).wake === '', sends());

  // the tab is closed while the assistant works
  writeFileSync(join(site, 'seven.html'), '<!doctype html><title>seven</title>seven');
  agent('W3', 'working');
  const k8 = await open(join(site, 'seven.html'), 'W3', '--live');
  await post(`/api/done?d=${k8}`);
  await until(async () => (await tabOf(k8)).wake === 'busy');
  await post(`/api/close?d=${k8}`);
  agent('W3', 'done');
  await sleep(4500);
  check('a closed tab: dropped, nothing is sent', sends().length === 5, sends());

  // sending fails: the window is told, and the next Ctrl+Enter tries again
  writeFileSync(join(site, 'eight.html'), '<!doctype html><title>eight</title>eight');
  agent('F1', 'done');
  writeFileSync(join(state, 'fail'), '');
  const k9 = await open(join(site, 'eight.html'), 'F1', '--live');
  await post(`/api/done?d=${k9}`);
  check('hc send fails: "failed" in the window', await until(async () => (await tabOf(k9)).wake === 'failed') && sends().length === 6, sends());
  rmSync(join(state, 'fail'));
  await post(`/api/done?d=${k9}`);
  check('a new Ctrl+Enter sends again', await until(() => sends().length === 7) && (await until(async () => (await tabOf(k9)).wake === 'sent')), sends());

  // a --wait that listens: the hand-over goes to it, no hc call
  writeFileSync(join(site, 'nine.html'), '<!doctype html><title>nine</title>nine');
  agent('L1', 'done');
  const k10 = await open(join(site, 'nine.html'), 'L1', '--live');
  const w10 = run(join(site, 'nine.html'), 'L1', '--live', '--wait');
  await until(async () => (await tabOf(k10)).waiting);
  const h10 = await post(`/api/done?d=${k10}`);
  check('a --wait listens: nothing is sent', h10.listening === true && h10.wake === '' && await w10.done === 0 && sends().length === 7 && gets('L1') === 0, sends());

  // Q: stops every --wait of the document, without a hand-over
  const stopDoc = join(site, 'stop.html'), comments = join(site, 'stop.live.comments.json');
  writeFileSync(stopDoc, '<!doctype html><title>stop</title>stop');
  writeFileSync(comments, JSON.stringify({ annots: [] }));
  const before = readFileSync(comments, 'utf8');
  const ks = await open(stopDoc, 'T1', '--live');
  const wa = run(stopDoc, 'T1', '--live', '--wait'), wb = run(stopDoc, 'T1', '--live', '--wait', '--json');
  await until(async () => (await tabOf(ks)).waits === 2);
  check('two --wait wait', (await tabOf(ks)).waits === 2 && (await tabOf(ks)).waiting);
  await until(() => last() === 'label T1 just-doc=waiting');
  const q1 = await post(`/api/stopwait?d=${ks}`);
  const after = await tabOf(ks);
  check('Q: the answer says it stopped, the light is off at once', q1.stopped === true && after.waiting === false && after.waits === 0, JSON.stringify(after));
  check('and the hc label changed at once', await until(() => last() === 'label T1 just-doc=live', 1500), calls());
  check('both commands end with status 3', await wa.done === 3 && await wb.done === 3);
  check('with a clear line', /stop\.html: the author stopped the wait; nothing was handed over\. Carry on without waiting/.test(wa.out)
    && wa.out.includes(`just-doc ${quote(stopDoc)} --live --read`), wa.out);
  const jline = wb.out.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l)).pop();
  check('--json: a JSON object', jline?.stopped === true && jline.handed_over === false && /stopped the wait/.test(jline.message), wb.out);
  check('no hand-over was made, and the comments are as they were', (await tabOf(ks)).pending === false && readFileSync(comments, 'utf8') === before);

  // nobody waits: Q only says so; a --wait that starts later is not stopped by it
  const q2 = await post(`/api/stopwait?d=${ks}`);
  check('nobody waits: Q says so', q2.ok === true && q2.stopped === false, JSON.stringify(q2));
  const wc = run(stopDoc, 'T1', '--live', '--wait');
  await until(async () => (await tabOf(ks)).waiting);
  await sleep(2500);
  check('a Q from before does not stop a --wait that starts later', (await tabOf(ks)).waiting && wc.exitCode === null);
  await post(`/api/done?d=${ks}`);
  check('it ends with the hand-over', await wc.done === 0);

  // Q between two polls of the same command: stops it at the next poll
  const poll = (n, s = 1) => fetch(`${base}/api/wait?d=${ks}&s=${s}${n === undefined ? '' : '&n=' + n}`).then(r => r.json());
  const p1 = await poll();
  check('a poll that ran out: no stop, and the count it knows', p1.done === false && p1.stopped === false && Number.isInteger(p1.stops), JSON.stringify(p1));
  const q3 = await post(`/api/stopwait?d=${ks}`);
  const p2 = await poll(p1.stops, 5);
  check('Q in the gap is not lost: the next poll is stopped at once', q3.stopped === true && p2.stopped === true && p2.stops === p1.stops, JSON.stringify([q3, p2]));
  const p3 = await poll(undefined, 1);
  check('a poll without a count (a new command) is not stopped by it', p3.stopped === false, JSON.stringify(p3));
  const p4 = await poll(p2.stops, 1);
  check('and the old count still is', p4.stopped === true);
  // a poll that waits is stopped while it waits
  const wait5 = poll(p3.stops, 20);
  await sleep(500);
  const q4 = await post(`/api/stopwait?d=${ks}`);
  const p5 = await wait5;
  check('a poll that waits is stopped at once', q4.stopped === true && p5.stopped === true);
  const bad = await fetch(`${base}/api/stopwait?d=${ks}`, { method: 'POST', body: '{}' });
  check('Q needs JSON, as /api/quit', bad.status === 400);

  await post('/api/quit');
  for (let i = 0; i < 50; i++) { await sleep(100); try { await fetch(base + '/api/tabs'); } catch { break; } }

  // without hc the document opens as before
  // (own cache folder: the tabs of the part above are not restored)
  const nohc = { ...env, PATH: '/usr/bin:/bin', XDG_CACHE_HOME: join(tmp, 'cache-nohc') };
  const s2 = spawn(venv, args(), { env: nohc, stdio: 'ignore' });
  procs.push(s2);
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { await sleep(100); try { up = (await (await fetch(base + '/api/tabs')).json()).tabs.length === 1; } catch {} }
  check('without hc the document opens', up);
  await fetch(`${base}/api/quit`, json);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
