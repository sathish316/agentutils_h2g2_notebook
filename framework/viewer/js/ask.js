// Sticky-note composer: the reader's side of the two-way channel with the ACP agent.
import { h, icon } from './util.js';
import { api } from './api.js';
import { menu } from './ui.js';
import { shortcutLabel } from './commands.js';

// What the note says about each mode. The modes themselves come from the server (/api/modes: label, writes,
// needsChapter, framework, hidden); a mode this table does not know still works, with its server label.
const MODE_INFO = {
  'new-chapter': { short: 'New chapter', ask: 'What should the next chapter teach?', about: 'Writes one new chapter and adds it to the contents.' },
  'add-topic': { short: 'Add topic', ask: 'What should be added to this chapter?', about: 'Adds one topic to this chapter.' },
  'edit-chapter': { short: 'Change chapter', ask: 'What should change on this page?', about: 'Rewrites the part of this chapter that you describe.' },
  answer: { short: 'Just answer', ask: 'Ask a question…', about: 'Replies in the Agent panel.' },
  framework: { short: 'Framework', ask: 'Describe a new primitive or viewer change…', about: 'Changes the H2G2 app itself (viewer, primitives) for every notebook.' },
};
const infoFor = (id, m) => MODE_INFO[id] || { short: m.label, ask: 'What should the agent do?', about: `${m.label}.` };
const effectOf = (m) => (m.framework ? ['sliders', 'Edits the app'] : m.writes ? ['pen', 'Edits this notebook'] : ['eye', 'Changes nothing']);

// Controls that mirror a per-notebook preference (agent, auto-approve) register here, so one change updates every
// composer on the page. WeakRefs: a composer on a page that was turned away must not be kept alive by its listener.
const mirrors = new Set();
function mirror(el, sync) {
  el.syncPref = sync;
  mirrors.add(new WeakRef(el));
  return el;
}
function syncMirrors() {
  for (const ref of mirrors) {
    const el = ref.deref();
    if (el) el.syncPref(); else mirrors.delete(ref);
  }
}
window.addEventListener('h2g2:auto', syncMirrors);
window.addEventListener('h2g2:agent', syncMirrors);
// Another window of the app changed a preference.
window.addEventListener('storage', (e) => { if (/^h2g2:(auto|agent):/.test(e.key || '')) syncMirrors(); });

export const agentPref = {
  get: (nb, fallback) => localStorage.getItem(`h2g2:agent:${nb}`) || fallback,
  set(nb, id) {
    localStorage.setItem(`h2g2:agent:${nb}`, id);
    window.dispatchEvent(new CustomEvent('h2g2:agent', { detail: { nb, id } }));
  },
};

// Auto-approve permission requests for this notebook (default on). Shared by every composer and the panel's chat.
export const autoApprovePref = {
  get: (nb) => localStorage.getItem(`h2g2:auto:${nb}`) !== 'off',
  set(nb, on) {
    localStorage.setItem(`h2g2:auto:${nb}`, on ? 'on' : 'off');
    window.dispatchEvent(new CustomEvent('h2g2:auto', { detail: { nb, on } }));
    return api.autoApprove(nb, on).catch(() => {});
  },
};

/** A small switch, kept in sync across every composer on the page. */
export function autoApproveToggle(notebook) {
  const cb = h('input', { type: 'checkbox', role: 'switch' });
  cb.checked = autoApprovePref.get(notebook);
  cb.addEventListener('change', () => autoApprovePref.set(notebook, cb.checked));
  const el = h('label', {
    class: 'auto-approve',
    'data-tip': 'On: the agent edits files and runs commands for this notebook without asking. Off: you approve each step.',
  }, cb, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', {}, 'Auto-approve'));
  return mirror(el, () => { cb.checked = autoApprovePref.get(notebook); });
}

/** Grow a textarea with its text, up to `max` pixels; after that it scrolls. Returns a function that re-fits it. */
export function autosize(text, max = 240) {
  const fit = () => {
    if (!text.isConnected) return;
    text.style.height = 'auto';
    const need = text.scrollHeight;
    text.style.height = `${Math.min(need, max)}px`;
    text.style.overflowY = need > max ? 'auto' : 'hidden';
  };
  text.addEventListener('input', fit);
  // Text wraps differently when the width changes, and a note built off-screen has no size until it is shown.
  let width = -1;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w !== width) { width = w; fit(); }
  }).observe(text);
  return fit;
}

/** The agent this notebook uses: the reader's choice, else the default, else the first one there is. */
function pickedAgent(notebook, agents, fallback) {
  const id = agentPref.get(notebook, fallback);
  return agents.find((a) => a.id === id) || agents.find((a) => a.id === fallback) || agents[0] || null;
}

/** A button that shows the notebook's agent and opens a menu to change it. */
function agentPicker(notebook, agents, fallback, onChange) {
  const label = h('span', { class: 'l' });
  const btn = h('button', { class: 'agent-pick', type: 'button', 'aria-haspopup': 'menu', 'data-tip': 'The agent that gets this request' },
    h('span', { class: 'ic', html: icon('agent', 14) }), label, h('span', { class: 'chev', html: icon('chevron-down', 13) }));
  const current = () => pickedAgent(notebook, agents, fallback);
  const draw = () => {
    const a = current();
    label.textContent = a?.name || 'No agent';
    btn.classList.toggle('missing', !a?.available);
    btn.setAttribute('aria-label', `Agent: ${a?.name || 'none'}${a && !a.available ? ' (not found)' : ''}`);
    onChange?.(a);
  };
  btn.addEventListener('click', () => menu(btn, [
    { heading: 'Send to' },
    ...agents.map((a) => ({
      label: a.available ? a.name : `${a.name} (not found)`, checked: a.id === current()?.id, onSelect: () => agentPref.set(notebook, a.id),
    })),
    'separator',
    { label: 'Agent settings…', icon: 'gear', onSelect: () => { location.href = '/settings'; } },
  ], { align: 'start', placement: 'top' }));
  mirror(btn, draw);
  return { el: btn, current, draw };
}

// Unsent text survives a live refresh and a page turn: one draft per page (and per topic), for this tab only.
const drafts = {
  key: ({ notebook, chapter, topic }) => `h2g2:draft:${notebook}:${chapter?.id || ''}:${topic?.id || ''}`,
  get(key) { try { return JSON.parse(sessionStorage.getItem(key)) || null; } catch { return null; } },
  set(key, text, mode) {
    try {
      if (text.trim()) sessionStorage.setItem(key, JSON.stringify({ text, mode })); else sessionStorage.removeItem(key);
    } catch { /* storage full or off: the draft is a convenience */ }
  },
};

/**
 * opts: { notebook, chapter?, topic?, modes, agents, defaultAgent, mode?, allowedModes?, message?, title?, floating?, onSent(jobId), onClose() }
 */
export function createComposer(opts) {
  const { notebook, chapter, topic, modes } = opts;
  const allowed = Object.entries(modes).filter(([id, m]) => !m.hidden && (chapter || !m.needsChapter) && (!opts.allowedModes || opts.allowedModes.includes(id)));
  const everyday = allowed.filter(([, m]) => !m.framework);
  const advanced = allowed.filter(([, m]) => m.framework);
  const draftKey = drafts.key(opts);
  const draft = drafts.get(draftKey);
  const known = (id) => allowed.some(([x]) => x === id);
  let mode = known(draft?.mode) ? draft.mode : known(opts.mode) ? opts.mode : allowed[0][0];

  const text = h('textarea', { rows: 2, 'aria-label': 'Your request to the agent' });
  text.value = draft?.text || opts.message || '';
  const fit = autosize(text, 260);

  // ---- modes: everyday ones are chips, the rest sit behind "More" ----
  const about = h('p', { class: 'mode-about' });
  const chips = new Map(everyday.map(([id, m]) => [id, h('button', { class: 'mode', type: 'button', role: 'radio', 'data-tip': m.label === infoFor(id, m).short ? null : m.label }, infoFor(id, m).short)]));
  const moreLabel = h('span', {}, 'More');
  const more = advanced.length ? h('button', { class: 'mode more', type: 'button', 'aria-haspopup': 'menu' }, moreLabel, h('span', { class: 'chev', html: icon('chevron-down', 13) })) : null;
  function select(id, { focus = true, save = true } = {}) {
    mode = id;
    const m = modes[id], info = infoFor(id, m);
    // One chip is in the Tab order: the chosen one, or the first while a "More" mode is chosen.
    const tabStop = chips.has(id) ? id : chips.keys().next().value;
    for (const [cid, chip] of chips) {
      chip.classList.toggle('on', cid === id);
      chip.setAttribute('aria-checked', String(cid === id));
      chip.tabIndex = cid === tabStop ? 0 : -1;
    }
    if (more) {
      more.classList.toggle('on', !!m.framework);
      moreLabel.textContent = m.framework ? info.short : 'More';
    }
    const [fxIcon, fxLabel] = effectOf(m);
    const planned = id === 'new-chapter' && chapter?.status === 'planned';
    about.replaceChildren(
      h('span', {}, planned ? 'Writes this planned chapter.' : info.about),
      h('span', { class: `fx${m.writes ? ' writes' : ''}`, html: `${icon(fxIcon, 12)}<span>${fxLabel}</span>` }));
    text.placeholder = info.ask;
    if (save) drafts.set(draftKey, text.value, mode);
    if (focus) text.focus();
  }
  for (const [id, chip] of chips) chip.addEventListener('click', () => select(id));
  more?.addEventListener('click', () => menu(more, [
    { heading: 'Advanced' },
    ...advanced.map(([id, m]) => ({ label: m.label, icon: 'sliders', checked: id === mode, onSelect: () => select(id) })),
  ]));
  const modeRow = h('div', { class: 'modes', role: 'radiogroup', 'aria-label': 'What the agent should do' }, [...chips.values()], more);
  // Arrow keys move between chips (and must not turn the page, which is what they do elsewhere in the reader).
  modeRow.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    e.stopPropagation();
    const ids = [...chips.keys()];
    const at = Math.max(0, ids.indexOf(mode));
    const next = ids[(at + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
    if (!next) return;
    select(next, { focus: false });
    chips.get(next).focus();
  });

  // ---- footer: agent, auto-approve, send ----
  const warn = h('div', { class: 'note-msg warn', role: 'status', hidden: true });
  const status = h('div', { class: 'note-msg', role: 'status', hidden: true });
  let statusTimer = 0;
  function say(kind, message, timeout = 0) {
    clearTimeout(statusTimer);
    status.hidden = !message;
    status.className = `note-msg ${kind}`;
    status.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    status.replaceChildren(h('span', { class: 'ic', html: icon(kind === 'err' ? 'x-circle' : 'check-circle', 15) }), h('span', {}, message || ''));
    if (timeout) statusTimer = setTimeout(() => say('', ''), timeout);
  }

  const sendLabel = h('span', {}, 'Send');
  const key = shortcutLabel('mod+enter');
  const send = h('button', { class: 'send', type: 'submit', 'data-tip': 'Send to the agent', 'data-tip-key': key || null }, sendLabel, h('span', { class: 'ic', html: icon('arrow-up', 15) }));
  const picker = agentPicker(notebook, opts.agents, opts.defaultAgent, (a) => {
    // An agent that is not installed cannot take the request: say so here instead of failing after Send.
    const missing = !a || !a.available;
    warn.hidden = !missing;
    send.disabled = missing;
    if (!missing) return;
    warn.replaceChildren(
      h('span', { class: 'ic', html: icon('warning', 15) }),
      h('span', {}, a ? `${a.name} was not found on this machine. Pick another agent, or set its command in ` : 'No agent is set up. Add one in ',
        h('a', { href: '/settings' }, 'Settings'), '.'));
  });
  picker.draw();

  const ctx = topic ? `about “${topic.title}”` : chapter ? `on “${chapter.title}”` : '';
  const form = h('form', { class: `sticky${opts.floating ? ' floating' : ''}` },
    h('div', { class: 'note-head' },
      h('h4', {}, opts.title || (topic ? 'Ask about this topic' : chapter ? 'Ask for more' : 'Start here')),
      ctx ? h('span', { class: 'ctx' }, ctx) : null),
    modeRow, about, text, warn, status,
    h('div', { class: 'row' },
      h('span', { class: 'note-opts' }, picker.el, autoApproveToggle(notebook)),
      h('span', { class: 'note-go' }, key ? h('span', { class: 'key-hint' }, `${key} to send`) : null, send)));
  if (opts.floating) {
    form.append(h('button', { class: 'close', type: 'button', 'aria-label': 'Close', 'data-tip': 'Close', 'data-tip-key': 'Esc', onclick: () => opts.onClose?.(), html: icon('close', 16) }));
  }
  select(mode, { focus: false, save: false });

  text.addEventListener('input', () => {
    drafts.set(draftKey, text.value, mode);
    if (!status.hidden) say('', '');
  });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && opts.floating) { e.stopPropagation(); opts.onClose?.(); }
  });

  let sending = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sending) return;
    const message = text.value.trim();
    if (!message) return text.focus();
    const agent = picker.current();
    if (!agent?.available) return picker.el.focus();
    sending = true;
    send.disabled = true;
    form.classList.add('sending');
    sendLabel.textContent = 'Sending…';
    try {
      const { jobId } = await api.ask(notebook, { agentId: agent.id, autoApprove: autoApprovePref.get(notebook), mode, chapterId: chapter?.id, topicId: topic?.id, message });
      text.value = '';
      drafts.set(draftKey, '', mode);
      fit();
      say('ok', `Sent to ${agent.name}. Its work shows in the Agent panel.`, 7000);
      opts.onSent?.(jobId);
    } catch (err) {
      say('err', `Not sent: ${err.message}`);
      text.focus();
    } finally {
      sending = false;
      form.classList.remove('sending');
      sendLabel.textContent = 'Send';
      send.disabled = !picker.current()?.available;
    }
  });
  return { el: form, focus: () => text.focus() };
}

/** Floating sticky note anchored near an element (topic "ask" buttons). */
export function openFloatingComposer(anchor, opts) {
  document.querySelector('.sticky.floating')?.closeNote?.();
  let composer;
  const place = () => {
    const r = anchor.getBoundingClientRect();
    const el = composer.el, w = el.offsetWidth, hgt = el.offsetHeight;
    el.style.left = `${Math.max(12, Math.min(innerWidth - w - 12, r.left))}px`;
    el.style.top = `${Math.max(70, Math.min(innerHeight - hgt - 12, r.bottom + 8))}px`;
  };
  const close = () => {
    if (!composer.el.isConnected) return;
    const hadFocus = composer.el.contains(document.activeElement);
    composer.el.remove();
    grow.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('hashchange', close);
    if (hadFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  // A menu opened from the note (modes, agents) is outside it in the DOM, but it is part of the note.
  const outside = (e) => { if (!composer.el.contains(e.target) && !e.target.closest?.('.popover')) close(); };
  composer = createComposer({ ...opts, floating: true, onClose: close, onSent: (id) => { opts.onSent?.(id); close(); } });
  composer.el.closeNote = close;
  document.body.append(composer.el);
  place();
  // The note grows with its text: keep it on screen. A turned page takes its topic away, so the note goes too.
  const grow = new ResizeObserver(place);
  grow.observe(composer.el);
  window.addEventListener('resize', place);
  window.addEventListener('hashchange', close);
  setTimeout(() => document.addEventListener('pointerdown', outside, true));
  composer.focus();
  return composer;
}
