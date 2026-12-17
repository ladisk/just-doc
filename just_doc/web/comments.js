// The comments of one document between the window and the server, for the PDF viewer (index.html) and
// the live pages (live.js): one queue for saves and loads, so that nothing written is lost.
//
// The viewer changes the comments in its list and calls save(). What differs from the last known
// state is noted ("edits") and stays noted until the server confirmed it: a list that comes from the
// server never replaces it. A failed request is tried again until it works. The edits that are not
// confirmed are in localStorage too, so that a window that is loaded again goes on with them.
//
// A save sends { annots, changed, edits, deleted }: the whole list (an older just-doc on another machine
// knows only that), the comments changed here, for each of them what was changed (see diff), and the ids of
// the deleted ones. The server merges them into its file and answers with the merged list.
//
//   url()        the address of the comments
//   key          the name of the document in localStorage
//   list()       the comments shown; the array and the comments in it are changed in place
//   unsent(id)   the comment is still being written and is not saved yet
//   open(id)     the field of the comment is open: it stays, also when another window deleted it
//   onList(first)      the list was changed by the server; first: it was loaded for the first time
//   onState(problem)   '' when everything is saved, else what to tell the author
function commentStore({ url, key, list, unsent = () => false, open = () => false, onList, onState }) {
  const copy = x => JSON.parse(JSON.stringify(x));
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const NOT_MINE = ['id', 'n', 'seen', 'replies'];   // the server's, or compared on their own
  const own = a => (a?.replies || []).filter(r => !r.from);
  const join = (x, y) => [...new Set([...x, ...y])];

  const known = new Map();   // id -> the comment as it was when its edits were noted last
  let edits = new Map(), gone = new Set();           // changed here and not sent yet; deleted here
  let sentEdits = new Map(), sentGone = new Set();   // in the request that is under way
  let loaded = false, wantSave = false, wantLoad = true, running = false, stopped = false;
  let problem = '', rev = 0, wake = null, waiting = [];

  // What was changed in a comment since it was known: { fresh, fields, replies }. fresh: the server does not
  // have it yet; replies: the times (at) of the author's replies that were added, changed or removed.
  function diff(a, was) {
    const fields = Object.keys({ ...was, ...a }).filter(k => !NOT_MINE.includes(k) && !same(a[k], was?.[k]));
    const text = (x, at) => own(x).find(r => r.at === at)?.text;
    const replies = join(own(a), own(was)).map(r => r.at).filter((at, i, all) => all.indexOf(at) === i && text(a, at) !== text(was, at));
    return !was || fields.length || replies.length ? { fresh: !was, fields, replies } : null;
  }
  const joined = (e, f) => !e || !f ? e || f : { fresh: e.fresh || f.fresh, fields: join(e.fields, f.fields), replies: join(e.replies, f.replies) };
  const editOf = id => joined(sentEdits.get(id), edits.get(id));

  // note what was changed in the list since the last time
  function note() {
    const here = new Set(list().map(a => a.id));
    for (const a of list()) {
      const e = !unsent(a.id) && diff(a, known.get(a.id));
      if (!e) continue;
      edits.set(a.id, joined(edits.get(a.id), e));
      gone.delete(a.id);
      known.set(a.id, copy(a));
    }
    for (const id of [...known.keys()]) if (!here.has(id)) { known.delete(id); edits.delete(id); gone.add(id); }
  }

  // take over the list of the server, with the edits that are not confirmed on top of it
  function take(server) {
    note();
    const l = list(), mine = new Map(l.map(a => [a.id, a])), out = [];
    let news = false;
    for (const s of server) {
      const a = mine.get(s.id), e = editOf(s.id);
      mine.delete(s.id);
      if (!a && (gone.has(s.id) || sentGone.has(s.id))) continue;
      if (!a) { known.set(s.id, copy(s)); out.push(s); news = true; continue; }
      const to = copy(s);
      if (e) {
        for (const k of e.fields) if (k in a) to[k] = a[k]; else delete to[k];
        if (e.replies.length) to.replies = [...(s.replies || []).filter(r => r.from || !e.replies.includes(r.at)),
          ...own(a).filter(r => e.replies.includes(r.at))].sort((x, y) => (Date.parse(x.at) || 0) - (Date.parse(y.at) || 0));
      }
      // the same object stays, as the viewer holds on to it
      for (const k of Object.keys(a)) if (!(k in to)) { delete a[k]; news = true; }
      for (const k in to) if (!same(a[k], to[k])) { a[k] = to[k]; news = true; }
      known.set(a.id, copy(a));
      out.push(a);
    }
    for (const a of mine.values()) {
      if (!unsent(a.id) && !open(a.id) && !editOf(a.id)) { known.delete(a.id); news = true; continue; }
      // its number was given to another comment meanwhile
      if (a.n && out.some(x => x.n === a.n)) { a.n = Math.max(...out.map(x => x.n || 0)) + 1; news = true; }
      out.push(a);
    }
    l.splice(0, l.length, ...out);
    return news;
  }

  // ---- the edits that are not confirmed, in localStorage: one entry per window ----

  const prefix = `unsaved:${key}:`;
  let slot = prefix, found = [];
  try {
    if (!sessionStorage.getItem('window')) sessionStorage.setItem('window', Math.random().toString(36).slice(2));
    slot += sessionStorage.getItem('window');
    found = Object.keys(localStorage).filter(k => k.startsWith(prefix)).map(k => [k, localStorage.getItem(k)]);
  } catch {}

  function keep() {
    const ids = join(sentEdits.keys(), edits.keys()), away = join(sentGone, gone);
    try {
      if (!ids.length && !away.length) localStorage.removeItem(slot);
      else localStorage.setItem(slot, JSON.stringify({ annots: list().filter(a => ids.includes(a.id)),
        edits: Object.fromEntries(ids.map(id => [id, editOf(id)])), gone: away }));
    } catch {}
  }

  // what an earlier window could not save any more
  for (const [, text] of found) try {
    const o = JSON.parse(text);
    for (const a of o.annots) {
      if (list().some(x => x.id === a.id)) continue;
      list().push(a);
      known.set(a.id, copy(a));
      edits.set(a.id, o.edits[a.id]);
    }
    for (const id of o.gone) gone.add(id);
    wantSave = true;
  } catch {}
  // saved now: the entries of other windows go too, unless such a window wrote again meanwhile
  function dropFound() {
    try { for (const [k, text] of found) if (k !== slot && localStorage.getItem(k) === text) localStorage.removeItem(k); } catch {}
    found = [];
  }

  // ---- the queue ----

  async function ask(body) {
    const r = await fetch(url(), { signal: AbortSignal.timeout(30000), ...(body && { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `the server answered ${r.status}`);
    return j;
  }

  async function load() {
    const j = await ask();
    if (!Array.isArray(j.annots)) throw new Error('the answer of the server has no comments');
    const first = !loaded, news = take(j.annots);
    loaded = true;
    if (news || first) onList(first);
  }

  async function send() {
    note();
    if (!edits.size && !gone.size) return;
    [sentEdits, sentGone, edits, gone] = [edits, gone, new Map(), new Set()];
    const annots = list().filter(a => !unsent(a.id));
    let j;
    try {
      j = await ask({ annots, changed: annots.filter(a => sentEdits.has(a.id)), edits: Object.fromEntries(sentEdits), deleted: [...sentGone] });
    } catch (err) {
      // it may have arrived all the same: what was sent is sent again, together with what came since
      note();
      for (const [id, e] of sentEdits) if (!gone.has(id)) edits.set(id, joined(e, edits.get(id)));
      for (const id of sentGone) if (!edits.has(id)) gone.add(id);
      throw err;
    } finally { sentEdits = new Map(); sentGone = new Set(); }
    // an older just-doc answers without the list
    if (!Array.isArray(j.annots)) wantLoad = true;
    else if (take(j.annots)) onList(false);
  }

  const settle = ok => { for (const f of waiting.splice(0)) f(ok); };

  async function run() {
    if (running) return;
    running = true;
    for (let tries = 0; !stopped && (wantSave || wantLoad);) {
      // a list that was never loaded is not saved
      const saving = loaded && wantSave, loading = wantLoad;
      if (saving) wantSave = false; else wantLoad = false;
      try {
        await (saving ? send() : load());
        tries = 0;
        problem = '';
        if (!wantSave) { keep(); if (!edits.size && !gone.size) dropFound(); onState(''); }
      } catch (err) {
        if (saving) wantSave = true; else wantLoad = loading;
        const why = /^(TypeError|TimeoutError|AbortError)$/.test(err.name) ? 'the server is not responding' : err.message;
        problem = (wantSave ? 'not saved yet, trying again' : loaded ? 'the new comments cannot be read, trying again'
                   : 'the comments cannot be read, trying again') + ': ' + why;
        keep();
        onState(problem);
        settle(false);
        await new Promise(r => { wake = r; setTimeout(r, Math.min(10000, 500 * 2 ** tries++)); });
        wake = null;
      }
    }
    running = false;
    settle(true);
  }

  let handing = false, handed = { at: 0, what: '' };

  return {
    // Ctrl+Enter: calls fn once everything is saved, or failed(why). A second press while it runs, or right
    // after it with nothing changed since, is a double press and does nothing. what: the rest that is handed
    // over with the comments; fn returns whether it worked.
    async handOver(fn, failed, what = '') {
      if (handing || (Date.now() - handed.at < 1500 && handed.what === rev + what)) return;
      handing = true;
      try {
        if (!await this.settled()) failed(problem);
        else if (await fn()) handed = { at: Date.now(), what: rev + what };
      } finally { handing = false; }
    },
    load() { wantLoad = true; run(); },
    save() { rev++; wantSave = true; note(); keep(); run(); },
    // true once everything is saved and loaded, false when the next attempt fails
    settled() { return new Promise(r => { waiting.push(r); wake?.(); run(); }); },
    get loaded() { return loaded; },
    stop() { stopped = true; wake?.(); },
    get unsaved() { return wantSave || sentEdits.size > 0 || sentGone.size > 0; },
    get problem() { return problem; },
    get rev() { return rev; },   // counts the changes made here
  };
}
