// Rovimint shopping assistant chat window. Talks only to assistant.php on this site (CSP: connect-src 'self').
(() => {
  'use strict';
  // This script sits in the site root, next to assistant.php.
  const ENDPOINT = new URL('assistant.php', document.currentScript?.src || location.href).href;
  const STORE = 'rovimint-assistant';
  const SUGGEST = ['What products do you sell?', 'Do you ship to my country?', 'What is your return policy?', 'How can I pay?'];
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  let history = [];
  try { history = JSON.parse(sessionStorage.getItem(STORE)) || []; } catch { history = []; }
  if (!Array.isArray(history)) history = [];
  const save = () => { try { sessionStorage.setItem(STORE, JSON.stringify(history.slice(-20))); } catch {} };
  let ready = null, busy = false;

  const launcher = el('button', 'rva-launch');
  launcher.type = 'button';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'rva-panel');
  launcher.append(el('span', 'rva-dot'), el('span', null, 'Ask Rovimint AI'));

  const panel = el('section', 'rva-panel');
  panel.id = 'rva-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Rovimint shopping assistant');
  const head = el('header', 'rva-head');
  const titles = el('div');
  titles.append(el('strong', null, 'Rovimint Assistant'), el('small', null, 'AI answers can be wrong. Check important details.'));
  const close = el('button', 'rva-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close assistant');
  head.append(titles, close);
  const log = el('div', 'rva-log');
  log.setAttribute('aria-live', 'polite');
  const chips = el('div', 'rva-chips');
  const form = el('form', 'rva-form');
  const input = el('input');
  input.type = 'text';
  input.maxLength = 1000;
  input.placeholder = 'Ask about products, shipping, returns…';
  input.setAttribute('aria-label', 'Your question');
  const send = el('button', 'rva-send', 'Send');
  send.type = 'submit';
  form.append(input, send);
  panel.append(head, log, chips, form);

  // Plain text only: links are built as elements, never as HTML.
  function addText(node, text) {
    const re = /(https:\/\/[^\s<>"')\]]+[^\s<>"').,;:!?\]]|[\w.+-]+@[\w-]+\.[\w.-]*\w)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      node.append(text.slice(last, m.index));
      const a = el('a', null, m[0]);
      if (m[0].startsWith('https://')) {
        a.href = m[0];
        if (!/^https:\/\/rovimint\.baatsllc\.com(\/|$)/.test(m[0])) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      } else a.href = 'mailto:' + m[0];
      node.append(a);
      last = re.lastIndex;
    }
    node.append(text.slice(last));
  }
  function bubble(role, text) {
    const b = el('div', 'rva-msg rva-' + role);
    addText(b, text);
    log.append(b);
    log.scrollTop = log.scrollHeight;
    return b;
  }
  function renderChips() {
    chips.replaceChildren();
    if (history.length || ready === false) return;
    for (const q of SUGGEST) {
      const c = el('button', 'rva-chip', q);
      c.type = 'button';
      c.addEventListener('click', () => ask(q));
      chips.append(c);
    }
  }
  function setEnabled(on) { input.disabled = send.disabled = !on; }

  async function post(body) {
    const r = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, d };
  }

  async function checkReady() {
    if (ready !== null) return;
    try {
      const { ok, d } = await post({ status: true });
      ready = ok && d.ready === true;
    } catch { ready = false; }
    if (!ready) {
      bubble('note', 'Our AI assistant is coming soon. Until then, see the FAQ on our home page or email ceo@baatsllc.com.');
      setEnabled(false);
    }
    renderChips();
  }

  async function ask(q) {
    q = q.trim().slice(0, 1000);
    if (!q || busy || ready === false) return;
    busy = true;
    setEnabled(false);
    history.push({ role: 'user', content: q });
    save();
    bubble('user', q);
    renderChips();
    const wait = bubble('bot rva-typing', 'Thinking…');
    try {
      const { ok, d } = await post({ messages: history.slice(-12) });
      wait.remove();
      if (ok && typeof d.reply === 'string') {
        history.push({ role: 'assistant', content: d.reply });
        save();
        bubble('bot', d.reply);
      } else {
        history.pop();
        save();
        bubble('note', d.error || 'The assistant is not available right now. Please try again later.');
      }
    } catch {
      wait.remove();
      history.pop();
      save();
      bubble('note', 'Could not reach the assistant. Check your connection and try again.');
    }
    busy = false;
    if (ready !== false) { setEnabled(true); input.focus(); }
  }

  function open() {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    launcher.classList.add('rva-open');
    if (!log.childElementCount) {
      bubble('bot', 'Hi! I am the Rovimint assistant. Ask me about our products, shipping, returns or payment.');
      for (const m of history) bubble(m.role === 'user' ? 'user' : 'bot', m.content);
    }
    renderChips();
    input.focus();
    checkReady();
  }
  function hide() {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.classList.remove('rva-open');
    launcher.focus();
  }
  launcher.addEventListener('click', () => (panel.hidden ? open() : hide()));
  close.addEventListener('click', hide);
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  form.addEventListener('submit', (e) => { e.preventDefault(); const q = input.value; input.value = ''; ask(q); });

  const mount = () => document.body.append(panel, launcher);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
