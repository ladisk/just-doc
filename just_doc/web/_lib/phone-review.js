/* just-doc phone-review.js: comment on a page and answer its fields on a phone, then hand both over.
   Add <script src="/_lib/phone-review.js"></script> to a page. It does something only when the page is
   shown in a frame of another site (the just-chat phone viewer); in a browser, or in the just-doc window,
   it does nothing. "Hand over" posts one message to the parent frame:
   {type: 'jd-review', v: 1, title, comments: [{quote, prefix, suffix, comment}], answers: {name: value}} */
(() => {
  'use strict';
  let phone = false;
  try { phone = window.parent !== window; if (phone) { void window.parent.document; phone = false; } } catch { /* no access to the parent: a frame of another site */ }
  if (!phone) return;

  const MAX_COMMENTS = 50, MAX_CHARS = 2000, MAX_BYTES = 30000;
  const norm = s => s.replace(/\s+/g, ' ').trim();
  const comments = [];
  let pending = null, sent = false;

  const css = `
#jdpr, #jdpr * { box-sizing: border-box; font: 15px/1.4 system-ui, -apple-system, sans-serif; }
#jdpr { color: var(--fg, #1f2328); }
#jdpr button { font-weight: 600; padding: 10px 14px; border-radius: 8px; border: 1px solid var(--line, #d0d7de); background: var(--card, #f6f8fa); color: inherit; }
#jdpr .pr-main { background: var(--accent, #0969da); border-color: transparent; color: #fff; }
#jdpr .pr-float { position: fixed; z-index: 2147483000; box-shadow: 0 2px 10px #0004; }
#jdpr .pr-bar { position: fixed; z-index: 2147483000; left: 0; right: 0; bottom: 0; display: flex; gap: 8px; align-items: center; justify-content: space-between;
  padding: 8px 12px calc(8px + env(safe-area-inset-bottom)); background: var(--bg, #fff); border-top: 1px solid var(--line, #d0d7de); }
#jdpr .pr-sheet { position: fixed; z-index: 2147483000; left: 0; right: 0; bottom: 58px; max-height: 60vh; overflow: auto; padding: 10px 12px;
  background: var(--bg, #fff); border-top: 1px solid var(--line, #d0d7de); box-shadow: 0 -4px 14px #0003; }
#jdpr .pr-item { padding: 8px 0; border-bottom: 1px solid var(--line, #d0d7de); }
#jdpr .pr-quote { color: var(--muted, #656d76); font-size: 13px; }
#jdpr textarea { width: 100%; min-height: 4.5em; margin: 6px 0; padding: 8px; font-size: 16px; color: inherit; background: var(--bg, #fff); border: 1px solid var(--line, #d0d7de); border-radius: 8px; }
#jdpr .pr-row { display: flex; gap: 8px; justify-content: flex-end; }
#jdpr .pr-link { padding: 4px 8px; font-size: 13px; }`;

  function start() {
    const style = document.createElement('style');
    style.textContent = css;
    const root = document.createElement('div');
    root.id = 'jdpr';
    document.head.append(style);
    document.body.append(root);
    document.body.style.paddingBottom = 'calc(80px + env(safe-area-inset-bottom))';

    const el = (tag, attrs = {}, ...kids) => {
      const e = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) k === 'text' ? e.textContent = v : e.setAttribute(k, v);
      e.append(...kids);
      return e;
    };
    const btn = (text, cls, on) => { const b = el('button', { type: 'button', class: cls, text }); b.onclick = on; return b; };

    const float = btn('Comment', 'pr-float pr-main', () => edit(pending, -1));
    float.hidden = true;
    float.addEventListener('pointerdown', e => e.preventDefault());  // keeps the selection
    const count = btn('', '', () => { listOpen = !listOpen; paint(); });
    const hand = btn('Hand over', 'pr-main', handOver);
    const bar = el('div', { class: 'pr-bar' }, count, hand);
    let panel = null, listOpen = false;
    root.append(float, bar);

    function paint() {
      panel?.remove(); panel = null;
      count.textContent = comments.length === 1 ? '1 comment' : comments.length + ' comments';
      if (!listOpen || !comments.length) return;
      panel = el('div', { class: 'pr-sheet' }, ...comments.map((c, i) => {
        const row = el('div', { class: 'pr-item' }, el('div', { class: 'pr-quote', text: '«' + c.quote.slice(0, 120) + '»' }), el('div', { text: c.comment }));
        const r = el('div', { class: 'pr-row' }, btn('Edit', 'pr-link', () => edit(c, i)), btn('Delete', 'pr-link', () => { comments.splice(i, 1); paint(); }));
        row.append(r);
        return row;
      }));
      root.append(panel);
    }

    // the box to write or change one remark; at is the index of the comment, -1: a new one
    function edit(c, at) {
      if (!c) return;
      if (at < 0 && comments.length >= MAX_COMMENTS) return alert('At most ' + MAX_COMMENTS + ' comments.');
      const ta = el('textarea', { maxlength: MAX_CHARS, 'aria-label': 'Comment' });
      ta.value = c.comment || '';
      const box = el('div', { class: 'pr-sheet' }, el('div', { class: 'pr-quote', text: '«' + c.quote.slice(0, 160) + '»' }), ta,
        el('div', { class: 'pr-row' },
          btn('Cancel', '', () => box.remove()),
          btn('Save', 'pr-main', () => {
            const text = ta.value.trim();
            if (!text) return;
            if (at < 0) comments.push({ ...c, comment: text }); else comments[at].comment = text;
            box.remove(); getSelection().removeAllRanges(); float.hidden = true; pending = null; listOpen = false; paint();
          })));
      root.append(box);
      ta.focus();
    }

    function onSelect() {
      const s = getSelection(), text = s.rangeCount && !s.isCollapsed ? norm(s.toString()) : '';
      const r = text ? s.getRangeAt(0) : null;
      if (!r || root.contains(r.commonAncestorContainer)) {
        if (!root.querySelector('textarea')) float.hidden = true;  // not while a remark is being written
        return;
      }
      const before = document.createRange(), after = document.createRange();
      before.setStart(document.body, 0); before.setEnd(r.startContainer, r.startOffset);
      after.setStart(r.endContainer, r.endOffset); after.setEndBefore(root);
      pending = { quote: text.slice(0, 500), prefix: norm(before.toString()).slice(-32), suffix: norm(after.toString()).slice(0, 32) };
      const box = r.getBoundingClientRect();
      float.hidden = false;
      float.style.left = Math.max(8, Math.min(innerWidth - 110, box.left)) + 'px';
      float.style.top = Math.min(innerHeight - 120, box.bottom + 14) + 'px';
    }
    let timer = 0;
    document.addEventListener('selectionchange', () => { clearTimeout(timer); timer = setTimeout(onSelect, 150); });

    // the named fields of the page, by the rules of just-doc's own answers
    function answers() {
      const out = {}, els = [...document.querySelectorAll('input[name], textarea[name], select[name]')], boxes = {};
      for (const e of els) if (e.type === 'checkbox') boxes[e.name] = (boxes[e.name] || 0) + 1;
      for (const e of els) {
        const n = e.name;
        if (['button', 'submit', 'reset', 'image', 'file'].includes(e.type)) continue;
        if (e.type === 'checkbox') {
          if (boxes[n] > 1) { out[n] = out[n] || []; if (e.checked) out[n].push(e.value); } else out[n] = e.checked;
        } else if (e.type === 'radio') {
          if (!(n in out)) out[n] = null;
          if (e.checked) out[n] = e.value;
        } else if (e.tagName === 'SELECT' && e.multiple) out[n] = [...e.selectedOptions].map(o => o.value);
        else out[n] = e.value;
      }
      return out;
    }

    function handOver() {
      if (sent) return;
      const msg = { type: 'jd-review', v: 1, title: document.title, comments: comments.slice(0, MAX_COMMENTS), answers: answers() };
      for (const k in msg.answers) if (typeof msg.answers[k] === 'string') msg.answers[k] = msg.answers[k].slice(0, MAX_CHARS);
      if (JSON.stringify(msg).length > MAX_BYTES) return alert('Too much text to hand over (about 30 KB at most).');
      sent = true;
      parent.postMessage(msg, '*');
      hand.textContent = 'Handed over';
      setTimeout(() => { sent = false; hand.textContent = 'Hand over'; }, 3000);
    }
    paint();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
