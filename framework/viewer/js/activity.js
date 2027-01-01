// Agent panel: the ACP session's event stream as a timeline per request (status, thinking, tool calls, plans,
// permission requests, the answer), with a follow-up chat box. Docked beside the reader on wide windows, an
// overlay on narrow ones.
import { h, icon, registerIcons, toast } from './util.js';
import { api } from './api.js';
import { agentPref, autoApprovePref, autoApproveToggle, autosize } from './ask.js';
import { renderMarkdown } from './render/markdown.js';
import { confirmDialog } from './ui.js';
import { registerCommands, shortcutLabel } from './commands.js';
import { isDesktop, notify, setBadge } from './desktop.js';

registerIcons({
  'ag-thought': '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.8 1.3 1.6 1.5 2.5h5c.2-.9.7-1.7 1.5-2.5A6 6 0 0 0 12 3z"/>',
  'ag-shield': '<path d="M12 3l7 3v5.5c0 4.3-2.9 7.7-7 9.5-4.1-1.8-7-5.2-7-9.5V6z"/>',
  'ag-move': '<path d="M4 12h16M15 7l5 5-5 5M9 7l-5 5 5 5"/>',
  'ag-tool': '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  'ag-circle': '<circle cx="12" cy="12" r="8"/>',
  'ag-minus': '<path d="M7 12h10"/>',
});

// Tool kinds of the Agent Client Protocol: icon, and the words for a collapsed group ("Read 4 files").
const TOOLS = {
  read: ['file-text', 'Read', 'file', 'files'],
  edit: ['pen', 'Edited', 'file', 'files'],
  delete: ['trash', 'Deleted', 'file', 'files'],
  move: ['ag-move', 'Moved', 'file', 'files'],
  search: ['search', 'Ran', 'search', 'searches'],
  execute: ['terminal', 'Ran', 'command', 'commands'],
  think: ['ag-thought', 'Thought through', 'step', 'steps'],
  fetch: ['globe', 'Fetched', 'page', 'pages'],
  other: ['ag-tool', 'Used', 'tool', 'tools'],
};
const toolOf = (kind) => TOOLS[kind] || TOOLS.other;
// "The agent wants to …" on a permission request.
const WANTS = {
  read: 'read a file', edit: 'edit a file', delete: 'delete a file', move: 'move a file', search: 'search',
  execute: 'run a command', fetch: 'fetch a web page',
};
const FINISHED = new Set(['completed', 'failed', 'stopped']);
const STATE_ICONS = { completed: 'check', failed: 'close', stopped: 'ag-minus' };
const stateIcon = (status) => (FINISHED.has(status) ? icon(STATE_ICONS[status], 14) : '<span class="spinner"></span>');

// Quick prompts of the empty panel; `chapter` ones only make sense on a written chapter.
const STARTERS = [
  { text: 'Explain this page more simply', chapter: true },
  { text: 'Add a worked example', chapter: true },
  { text: 'Quiz me on this chapter', chapter: true },
  { text: 'What should I read next?' },
  { text: 'What is missing from this learning plan?' },
];

const PANEL_KEY = 'h2g2:agentPanel'; // { open, width }: remembered across notebooks
const WIDTH = { initial: 420, min: 340, max: 0.45 };
// Wide windows dock the panel beside the reader; css/agent.css uses the same breakpoint.
const docked = matchMedia('(min-width: 1000px)');
const panelPrefs = {
  read() { try { return JSON.parse(localStorage.getItem(PANEL_KEY)) || {}; } catch { return {}; } },
  write(patch) { try { localStorage.setItem(PANEL_KEY, JSON.stringify({ ...this.read(), ...patch })); } catch { /* not remembered */ } },
};

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function lasted(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const shortPath = (p) => { const parts = String(p).split('/'); return parts.length > 4 ? `…/${parts.slice(-3).join('/')}` : p; };
const typing = () => !!document.activeElement?.closest?.('input, textarea, select, [contenteditable]');

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* no clipboard permission: use the old way */ }
  const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

export class Activity {
  constructor({ notebook, agents, modes, defaultAgent, currentChapter, onNotebookChanged, onFrameworkChanged, onBusy }) {
    Object.assign(this, { notebook, agents, modes, defaultAgent, currentChapter, onNotebookChanged, onFrameworkChanged, onBusy });
    this.jobs = new Map();
    this.perms = new Map(); // requestId -> permission card, while the panel shows it
    this.lastJob = null;
    this.stick = true;      // follow new content; false once the reader scrolls up
    this.lastTop = 0;
    this.body = h('div', { class: 'agent-body' });
    this.jump = h('button', { class: 'agent-jump', type: 'button', hidden: true, onclick: () => this.#toEnd(), html: `${icon('chevron-down', 14)}<span>Jump to latest</span>` });
    this.chat = this.#chatBox();
    this.emptyEl = this.#emptyState();
    this.el = h('aside', { class: 'agent-panel', 'aria-label': 'Agent', inert: true },
      this.#resizer(), this.#header(),
      h('div', { class: 'agent-scroll' }, this.body, this.jump),
      this.chat.el);
    this.scrim = h('div', { class: 'agent-scrim', onclick: () => this.close() });
    document.body.append(this.scrim, this.el);
    this.body.addEventListener('scroll', () => this.#scrolled(), { passive: true });

    this.#setWidth(panelPrefs.read().width || WIDTH.initial);
    this.#empty();
    this.#updateHint();
    this.#paintHeader();
    this.#commands();
    this.#watchWindow();
    if (docked.matches && panelPrefs.read().open) this.open();
    // Slide only after the first paint: a panel that was left open should simply be there on load.
    requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('agent-anim')));

    api.autoApprove(notebook, autoApprovePref.get(notebook)).catch(() => {});
    this.connect();
    this.#watchVisibility();
  }

  // ---------------------------------------------------------------- panel
  get isOpen() { return this.el.classList.contains('open'); }

  /** opts.focus: put the cursor in the chat box (a deliberate open, e.g. ⌘J). */
  open({ focus = false } = {}) {
    if (!this.isOpen) {
      if (!this.el.contains(document.activeElement)) this.returnFocus = document.activeElement;
      this.el.classList.add('open');
      this.el.inert = false;
      document.body.classList.add('agent-open');
      if (docked.matches) panelPrefs.write({ open: true });
    }
    if (this.stick) this.#toEnd();
    if (focus) this.chat.focus();
  }

  close({ remember = true } = {}) {
    if (!this.isOpen) return;
    const hadFocus = this.el.contains(document.activeElement);
    this.el.classList.remove('open');
    this.el.inert = true;
    document.body.classList.remove('agent-open');
    if (remember && docked.matches) panelPrefs.write({ open: false });
    if (hadFocus && this.returnFocus?.isConnected) this.returnFocus.focus({ preventScroll: true });
  }

  toggle() { if (this.isOpen) this.close(); else this.open({ focus: true }); }

  #header() {
    this.statusEl = h('span', { class: 'agent-status', role: 'status' });
    this.stopBtn = h('button', { class: 'agent-stop', type: 'button', hidden: true, 'aria-label': 'Stop the agent', onclick: () => this.#stop(), html: `${icon('stop', 13)}<span>Stop</span>` });
    return h('header', { class: 'agent-head' },
      h('h3', {}, 'Agent'), this.statusEl, h('span', { class: 'spacer' }), this.stopBtn,
      h('button', { class: 'tbtn icon', type: 'button', 'aria-label': 'Start a new agent session', 'data-tip': 'New session', onclick: () => this.#reset(), html: icon('reset', 17) }),
      h('button', { class: 'tbtn icon', type: 'button', 'aria-label': 'Close the agent panel', 'data-tip': 'Close', 'data-tip-key': shortcutLabel('mod+j'), onclick: () => this.close(), html: icon('close', 18) }));
  }

  /** Drag the left edge to resize; double-click (or Enter) goes back to the initial width. Arrow keys work too. */
  #resizer() {
    const grip = h('div', { class: 'agent-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the agent panel', tabindex: '0' });
    const most = () => innerWidth * WIDTH.max;
    const drag = (e) => this.#setWidth(Math.min(innerWidth - e.clientX, most()));
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      document.body.classList.add('agent-resizing');
      grip.addEventListener('pointermove', drag);
    });
    const drop = () => {
      grip.removeEventListener('pointermove', drag);
      document.body.classList.remove('agent-resizing');
      panelPrefs.write({ width: this.width });
    };
    grip.addEventListener('pointerup', drop);
    grip.addEventListener('pointercancel', drop);
    grip.addEventListener('dblclick', () => this.#setWidth(WIDTH.initial, true));
    grip.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
      if (step) this.#setWidth(Math.min(this.el.offsetWidth + step, most()), true);
      else if (e.key === 'Enter') this.#setWidth(WIDTH.initial, true);
      else return;
      e.preventDefault();
      e.stopPropagation(); // arrows turn pages elsewhere in the reader
    });
    return grip;
  }

  /** The width the reader chose. The stylesheet fits it to the window (at most 45% of it), so a small window does not lose the choice. */
  #setWidth(px, remember = false) {
    this.width = Math.round(Math.max(WIDTH.min, px));
    document.body.style.setProperty('--agent-w-pref', `${this.width}px`);
    if (remember) panelPrefs.write({ width: this.width });
  }

  #watchWindow() {
    // As an overlay the panel covers the page: Escape puts it away (a dialog, menu or floating note takes Escape first).
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || docked.matches || !this.isOpen || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      this.close();
    });
    // Tiling the window to half a screen must not leave an overlay over the page; going wide again brings a docked panel back.
    docked.addEventListener('change', () => {
      if (!docked.matches) this.close({ remember: false });
      else if (panelPrefs.read().open) this.open();
    });
    window.addEventListener('h2g2:agent', () => this.#updateHint());
    addEventListener('pagehide', () => setBadge(0));
  }

  #commands() {
    registerCommands([
      { id: 'toggle-agent', title: 'Toggle agent panel', group: 'View', icon: 'panel-right', shortcut: 'mod+j', keywords: 'ai assistant chat sidebar', run: () => this.toggle() },
      { id: 'agent-chat', title: 'Focus agent chat', group: 'Agent', icon: 'message', keywords: 'follow up ask question', run: () => this.open({ focus: true }) },
      { id: 'agent-stop', title: 'Stop the agent', group: 'Agent', icon: 'stop', keywords: 'cancel abort', when: () => this.#isBusy(), run: () => this.#stop() },
      { id: 'agent-new-session', title: 'Start a new agent session', group: 'Agent', icon: 'reset', keywords: 'reset forget context', run: () => this.#reset() },
    ]);
  }

  async #stop() {
    this.stopBtn.disabled = true;
    try { await api.cancel(this.notebook); } catch (err) { toast(`Could not stop the agent: ${err.message}`, { kind: 'error' }); }
    this.stopBtn.disabled = false;
  }

  async #reset() {
    const ok = await confirmDialog({
      title: 'Start a new agent session?',
      message: `The agent forgets this conversation.${this.#isBusy() ? ' The request that is running, and any that are queued, are stopped.' : ''} Your notebook is not changed.`,
      confirm: 'New session', danger: true,
    });
    if (!ok) return;
    try { await api.reset(this.notebook); } catch (err) { toast(`Could not start a new session: ${err.message}`, { kind: 'error' }); }
  }

  // ---------------------------------------------------------------- follow-up chat
  // Continues the same ACP session (same agent as the last request) so the agent keeps context.
  #chatBox() {
    const text = h('textarea', { rows: 1, 'aria-label': 'Message to the agent' });
    const send = h('button', { class: 'chat-send', type: 'submit', 'aria-label': 'Send', 'data-tip': 'Send', 'data-tip-key': '↵', html: icon('arrow-up', 17) });
    const hint = h('div', { class: 'chat-hint' });
    const err = h('div', { class: 'chat-err', role: 'alert', hidden: true });
    const el = h('form', { class: 'agent-chat' },
      h('div', { class: 'chat-field' }, text, send),
      err, hint,
      h('div', { class: 'chat-foot' }, h('span', { class: 'chat-keys' }, 'Enter to send · Shift+Enter for a new line'), autoApproveToggle(this.notebook)));
    const fit = autosize(text, 160);
    const fail = (content) => { err.hidden = !content; err.replaceChildren(...[content || []].flat()); };
    text.addEventListener('input', () => { if (!err.hidden) fail(null); });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); el.requestSubmit(); }
    });
    let sending = false;
    el.addEventListener('submit', async (e) => {
      e.preventDefault();
      const message = text.value.trim();
      if (!message || sending) return text.focus();
      const agent = this.agents.find((a) => a.id === this.#chatAgent());
      if (agent && !agent.available) {
        return fail([`${agent.name} was not found on this machine. Pick another agent in a note on the page, or set its command in `, h('a', { href: '/settings' }, 'Settings'), '.']);
      }
      sending = true;
      send.disabled = true;
      el.classList.add('sending');
      try {
        const chapter = this.currentChapter?.();
        await api.ask(this.notebook, {
          agentId: this.#chatAgent(), autoApprove: autoApprovePref.get(this.notebook), mode: 'followup', message,
          chapterId: chapter?.status === 'planned' ? this.lastJob?.chapterId : (chapter?.id || this.lastJob?.chapterId),
        });
        text.value = '';
        fail(null);
        fit();
        this.stick = true;
      } catch (ex) {
        fail(`Not sent: ${ex.message}`);
      } finally {
        sending = false;
        send.disabled = false;
        el.classList.remove('sending');
        text.focus();
      }
    });
    const fill = (value) => { text.value = value; fit(); text.focus(); text.setSelectionRange(value.length, value.length); };
    return { el, text, hint, fill, fit, focus: () => text.focus() };
  }

  #chatAgent() { return this.lastJob?.agentId || agentPref.get(this.notebook, this.defaultAgent); }

  /** Under the chat box: who answers, whether the conversation continues, and which page it is about. */
  #updateHint() {
    const ch = this.currentChapter?.();
    const written = ch && ch.status !== 'planned';
    this.chat.hint.replaceChildren(
      h('span', { class: 'who' }, this.#agentName(this.#chatAgent())),
      h('span', {}, this.lastJob ? 'continues this session' : 'new session'),
      ...(written ? [h('span', { class: 'about', 'data-tip': ch.title }, `about “${ch.title}”`)] : []));
    const placeholder = this.#isBusy() ? 'Queue another request…' : this.lastJob ? 'Ask a follow-up, or ask for a change…' : 'Ask about this notebook…';
    if (this.chat.text.placeholder !== placeholder) { this.chat.text.placeholder = placeholder; this.chat.fit(); }
    for (const chip of this.emptyEl.querySelectorAll('[data-chapter]')) chip.hidden = !written;
  }

  /** Called by the viewer when the reader turns to another page. */
  pageChanged() { this.#updateHint(); }

  // ---------------------------------------------------------------- scrolling
  /** Scrolling up means "let me read": stop following. Back near the end means "keep me there". */
  #scrolled() {
    const b = this.body, top = b.scrollTop;
    if (b.scrollHeight - top - b.clientHeight < 120) { this.stick = true; this.jump.hidden = true; }
    else if (top < this.lastTop) this.stick = false;
    this.lastTop = top;
  }

  #toEnd() {
    this.stick = true;
    this.jump.hidden = true;
    requestAnimationFrame(() => { this.body.scrollTop = this.body.scrollHeight; });
  }

  /** New content arrived: stay at the end if the reader is there, else offer a way back to it. */
  #follow() {
    if (this.stick) this.#toEnd();
    else this.jump.hidden = false;
  }

  // ---------------------------------------------------------------- empty state
  #emptyState() {
    return h('div', { class: 'agent-empty' },
      h('div', { class: 'art', html: icon('agent', 26) }),
      h('h4', {}, 'Your guide to this notebook'),
      h('p', {}, 'Ask a question here, or use the sticky note on any page to ask for a new chapter or a change.'),
      h('p', {}, 'The agent’s work shows up here while it reads, writes and answers.'),
      h('div', { class: 'starters' }, STARTERS.map((s) => h('button', {
        class: 'starter', type: 'button', 'data-chapter': s.chapter ? '' : null, onclick: () => this.chat.fill(s.text),
      }, s.text))));
  }

  #empty() {
    if (!this.jobs.size) this.body.replaceChildren(this.emptyEl);
  }

  #clear() {
    this.jobs.clear();
    this.perms.clear();
    this.lastJob = null;
    this.stick = true;
    this.lastTop = 0;
    this.jump.hidden = true;
    this.body.replaceChildren();
    this.#pendingChanged();
  }

  // ---------------------------------------------------------------- event stream
  /**
   * Browsers allow ~6 HTTP/1.1 connections per origin, shared by every tab. A tab left open in the background must
   * not hold its event stream forever, or a handful of tabs starve every other request (page loads, API calls,
   * navigating back to the library). So the stream lives only while the tab is visible; coming back to the tab
   * reconnects and replays what was missed.
   *
   * The desktop app is the exception: a window that is minimised or covered by another app counts as hidden, and
   * that is exactly when "the agent finished" has to reach the reader as a notification. It has a window or two,
   * not a row of forgotten tabs, so there the stream stays open.
   */
  #paused() { return document.hidden && !isDesktop; }

  #watchVisibility() {
    const sync = () => (this.#paused() ? this.#disconnect() : this.connect());
    document.addEventListener('visibilitychange', sync);
    addEventListener('pagehide', () => this.#disconnect());
    addEventListener('pageshow', (e) => { if (e.persisted && !this.#paused()) this.connect(); });
    if (this.#paused()) this.#disconnect();
  }

  #disconnect() {
    if (!this.es) return;
    this.es.close();
    this.es = null;
    this.pausedAt ??= Date.now();
  }

  /** Notebook-change events that arrive in a burst (catch-up after a pause, an agent writing files) refresh the page once. */
  #notebookChanged(files) {
    (this.changedFiles ||= new Set());
    for (const f of files) this.changedFiles.add(f);
    clearTimeout(this.changedTimer);
    this.changedTimer = setTimeout(() => {
      const all = [...this.changedFiles];
      this.changedFiles.clear();
      this.onNotebookChanged?.(all);
    }, 150);
  }

  connect() {
    if (this.es && this.es.readyState !== EventSource.CLOSED) return;
    this.es?.close();
    if (this.#paused()) return;
    this.es = api.events(this.notebook);
    this.es.addEventListener('hello', () => {
      this.connectedAt = Date.now();
      // After a pause, events since the tab was hidden still count as live (the reader hasn't seen them).
      this.liveFrom = this.pausedAt ?? this.connectedAt;
      this.pausedAt = null;
      this.#clear();
      this.#empty();
      this.#busy();
    });
    this.es.onmessage = (m) => {
      try { this.#handle(JSON.parse(m.data)); } catch (err) { console.error('[h2g2] event', err); }
    };
  }

  #live(ev) { return ev.ts >= (this.liveFrom ?? this.connectedAt ?? 0) - 500; }

  #agentName(id) { return this.agents.find((a) => a.id === id)?.name || id; }

  // ---------------------------------------------------------------- one request = one timeline
  #job(id, job, ts) {
    let j = this.jobs.get(id);
    if (j) return j;
    if (!this.jobs.size) this.body.replaceChildren();
    const state = h('span', { class: 'job-state' });
    const body = h('div', { class: 'job-body' });
    const meta = job ? [this.modes[job.mode]?.label || job.mode, this.#agentName(job.agentId), clock(job.createdAt || ts)] : [];
    const el = h('section', { class: 'job' },
      h('div', { class: 'job-head' },
        h('div', { class: 'q' }, job?.message || '(request)'),
        h('div', { class: 'job-meta' }, h('span', { class: 'what' }, meta.join(' · ')), state)),
      body);
    this.body.append(el);
    if (job) { this.lastJob = job; }
    j = { id, job, el, stateEl: state, body, tools: new Map(), group: null, msg: null, lastMsg: null, thought: null, plan: null, stderr: null, state: 'queued', label: '', startedAt: 0, endedAt: 0 };
    this.jobs.set(id, j);
    this.#paintState(j);
    if (job) this.#updateHint();
    return j;
  }

  #setState(j, state, label = '') {
    j.state = state;
    j.label = label;
    this.#paintState(j);
    this.#busy();
  }

  /** The right end of a request's header: a spinner and the time so far, what it waits for, or how it ended. */
  #stateOf(j) {
    const ms = j.startedAt ? (j.endedAt || Date.now()) - j.startedAt : 0;
    if (j.state === 'queued') return ['queued', icon('clock', 13), 'Queued'];
    if (j.state === 'running') {
      const waiting = [...this.perms.values()].some((p) => p.jobId === j.id && !p.resolved);
      if (waiting) return ['waiting', icon('ag-shield', 13), 'Needs you'];
      return ['running', '<span class="spinner"></span>', j.startedAt ? lasted(ms) : 'Starting…'];
    }
    const [name, word] = { done: ['check', 'Done'], cancelled: ['ag-minus', 'Cancelled'], error: ['close', 'Failed'] }[j.state];
    return [j.state, icon(name, 13), [j.label || word, ms >= 1000 ? lasted(ms) : ''].filter(Boolean).join(' · ')];
  }

  #paintState(j) {
    const [cls, ic, text] = this.#stateOf(j);
    const key = `${cls}|${text}`;
    if (j.painted === key) return;
    j.painted = key;
    j.stateEl.className = `job-state ${cls}`;
    j.stateEl.replaceChildren(h('span', { class: 'ic', html: ic }), h('span', {}, text));
  }

  #isBusy() { return [...this.jobs.values()].some((j) => j.state === 'running' || j.state === 'queued'); }

  #busy() {
    const busy = this.#isBusy();
    this.stopBtn.hidden = !busy;
    this.#paintHeader();
    this.#updateHint();
    // While something runs, its elapsed time ticks.
    if (busy && !this.ticker) this.ticker = setInterval(() => { for (const j of this.jobs.values()) if (j.state === 'running') this.#paintState(j); }, 1000);
    if (!busy && this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    this.onBusy?.(busy);
  }

  #paintHeader() {
    const jobs = [...this.jobs.values()];
    const waiting = [...this.perms.values()].some((p) => !p.resolved);
    const [cls, text] = waiting ? ['waiting', 'Needs you']
      : jobs.some((j) => j.state === 'running') ? ['running', 'Working…']
        : jobs.some((j) => j.state === 'queued') ? ['running', 'Queued'] : ['idle', 'Idle'];
    this.statusEl.className = `agent-status ${cls}`;
    this.statusEl.textContent = text;
    this.el.dataset.state = cls;
  }

  // ---------------------------------------------------------------- timeline rows
  /** Something new starts in the timeline: whatever was streaming before it (a tool group, a thought, a message) is over. */
  #begin(j, kind) {
    if (kind !== 'tool') this.#closeGroup(j);
    if (kind !== 'msg') j.msg = null;
    if (kind !== 'thought' && j.thought) { j.thought.el.classList.remove('live'); j.thought = null; }
  }

  /** A row with an icon in the gutter. */
  #row(j, cls, iconHtml, content) {
    this.#begin(j, cls);
    const el = h('div', { class: `ev ${cls}` }, h('span', { class: 'ev-ic', html: iconHtml || '' }), h('div', { class: 'ev-main' }, content));
    j.body.append(el);
    return el;
  }

  /** A quiet line; `tip` holds what was too long to show (a full path, a command line). */
  #status(j, text, iconName = '', tip = '') {
    if (!j) return;
    const row = this.#row(j, 'ev-status', iconName ? icon(iconName, 14) : '<i class="dot"></i>', text);
    if (tip && tip !== text) row.dataset.tip = tip;
  }

  /** Status lines from the server; "Starting <agent> (<its whole command line>)…" keeps the command for the tooltip. */
  #started(j, text) {
    const lead = `Starting ${this.#agentName(j?.job?.agentId)} (`;
    if (!j || !text.startsWith(lead)) return this.#status(j, text);
    return this.#status(j, `${lead.slice(0, -2)}…`, '', text.slice(lead.length).replace(/\)…$/, ''));
  }

  #message(j, ev) {
    if (!j.msg) {
      this.#begin(j, 'msg');
      const content = h('div', { class: 'ev-msg-body' });
      const m = { text: '', content, raf: 0 };
      const label = h('span', {}, 'Copy');
      const copy = h('button', { class: 'ev-copy', type: 'button', html: icon('copy', 13) }, label);
      copy.addEventListener('click', async () => {
        if (!(await copyText(m.text.trim()))) return toast('Could not copy', { kind: 'error' });
        copy.classList.add('copied');
        copy.firstElementChild.outerHTML = icon('check', 13);
        label.textContent = 'Copied';
        setTimeout(() => { copy.classList.remove('copied'); copy.firstElementChild.outerHTML = icon('copy', 13); label.textContent = 'Copy'; }, 1600);
      });
      m.el = h('div', { class: 'ev-msg' }, content, h('div', { class: 'ev-msg-actions' }, copy));
      j.body.append(m.el);
      j.msg = j.lastMsg = m;
    }
    const m = j.msg;
    m.text += ev.text;
    cancelAnimationFrame(m.raf);
    m.raf = requestAnimationFrame(() => {
      m.content.innerHTML = renderMarkdown(m.text);
      // Web links leave the app (the desktop shell hands them to the browser); #/… links turn pages here.
      for (const a of m.content.querySelectorAll('a[href]')) {
        if (/^(https?:|mailto:)/i.test(a.getAttribute('href'))) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      }
    });
  }

  #thought(j, ev) {
    if (!j.thought) {
      this.#begin(j, 'thought');
      const pre = h('div', { class: 'ev-thought-text' });
      const el = h('details', { class: 'ev ev-thought live' },
        h('summary', {}, h('span', { class: 'ev-ic', html: icon('ag-thought', 14) }), h('span', { class: 'l' }), h('span', { class: 'chev', html: icon('chevron-right', 12) })),
        pre);
      j.body.append(el);
      j.thought = { pre, el };
    }
    j.thought.pre.textContent += ev.text;
  }

  // Consecutive tool calls form a group; once they are finished and something else follows, it folds to one line.
  #tool(j, ev) {
    let t = j.tools.get(ev.toolCallId);
    if (!t) {
      this.#begin(j, 'tool');
      const g = (j.group ||= this.#group(j));
      const ic = h('span', { class: 'ev-ic' }), title = h('span', { class: 't' }), st = h('span', { class: 'st' });
      t = { el: h('div', { class: 'ev-tool' }, ic, title, st), ic, title, st, kind: ev.kind, status: 'pending', group: g };
      g.list.append(t.el);
      g.tools.push(t);
      j.tools.set(ev.toolCallId, t);
    }
    if (ev.kind) t.kind = ev.kind;
    if (ev.status) t.status = ev.status;
    if (ev.title) t.title.textContent = ev.title;
    else if (!t.title.textContent) t.title.textContent = t.kind || 'Tool call';
    if (ev.locations?.length) t.el.dataset.tip = ev.locations.map(shortPath).join(' · ');
    this.#paintTool(t);
  }

  #paintTool(t) {
    t.ic.innerHTML = icon(toolOf(t.kind)[0], 14);
    t.st.innerHTML = stateIcon(t.status);
    t.el.dataset.status = t.status;
    this.#paintGroup(t.group);
  }

  #group(j) {
    const state = h('span', { class: 'st' }), label = h('span', { class: 'l' });
    const summary = h('summary', {}, h('span', { class: 'ev-ic', html: icon('chevron-right', 13) }), label, state);
    const list = h('div', { class: 'tool-list' });
    const el = h('details', { class: 'ev-tools', open: true }, summary, list);
    const g = { el, label, state, list, tools: [], closed: false, touched: false };
    summary.addEventListener('click', () => { g.touched = true; });
    j.body.append(el);
    return g;
  }

  #closeGroup(j) {
    const g = j.group;
    if (!g) return;
    j.group = null;
    g.closed = true;
    this.#paintGroup(g);
  }

  #paintGroup(g) {
    const running = g.tools.some((t) => !FINISHED.has(t.status));
    const failed = g.tools.filter((t) => t.status === 'failed').length;
    const counts = new Map();
    for (const t of g.tools) { const k = TOOLS[t.kind] ? t.kind : 'other'; counts.set(k, (counts.get(k) || 0) + 1); }
    const parts = [...counts].map(([k, n]) => `${TOOLS[k][1]} ${plural(n, TOOLS[k][2], TOOLS[k][3])}`);
    const text = parts.map((p, i) => (i ? p[0].toLowerCase() + p.slice(1) : p)).join(', ');
    g.label.textContent = failed ? `${text} · ${failed} failed` : text;
    g.state.innerHTML = stateIcon(running ? 'in_progress' : failed ? 'failed' : 'completed');
    g.el.dataset.count = g.tools.length;
    g.el.classList.toggle('failed', failed > 0);
    // One call needs no summary line (the stylesheet hides it); several fold away once they are all done.
    if (g.closed && !running && !g.touched && g.tools.length > 1) g.el.open = false;
  }

  #plan(j, ev) {
    this.#begin(j, 'plan');
    const done = ev.entries.filter((e) => e.status === 'completed').length;
    const list = h('div', { class: 'ev-plan' },
      h('div', { class: 'ev-plan-head' }, h('span', { html: icon('list', 13) }), `Plan · ${done} of ${ev.entries.length} done`),
      h('ul', {}, ev.entries.map((e) => h('li', { class: e.status },
        h('span', { class: 'ev-ic', html: e.status === 'completed' ? icon('check-circle', 14) : e.status === 'in_progress' ? '<span class="spinner"></span>' : icon('ag-circle', 14) }),
        h('span', {}, e.content)))));
    if (j.plan?.isConnected) j.plan.replaceWith(list); else j.body.append(list);
    j.plan = list;
  }

  #validation(j, ev) {
    const item = (cls, name, text) => h('li', { class: cls }, h('span', { class: 'ev-ic', html: icon(name, 14) }), h('span', {}, text));
    const n = ev.errors.length + ev.warnings.length;
    this.#row(j, 'ev-valid', icon('warning', 14), [
      h('div', { class: 't' }, `The notebook check found ${plural(n, 'problem', 'problems')}`),
      h('ul', {}, ev.errors.map((e) => item('err', 'x-circle', e)), ev.warnings.map((w) => item('warn', 'warning', w))),
    ]);
  }

  #stderr(j, ev) {
    if (!j.stderr?.isConnected) {
      const pre = h('pre');
      j.stderr = h('details', { class: 'ev ev-stderr' }, h('summary', {}, h('span', { class: 'ev-ic', html: icon('terminal', 14) }), h('span', { class: 'l' }, 'Agent logs'), h('span', { class: 'chev', html: icon('chevron-right', 12) })), pre);
      j.body.append(j.stderr);
    }
    const pre = j.stderr.querySelector('pre');
    pre.textContent = (pre.textContent + ev.text).slice(-8000);
  }

  // ---------------------------------------------------------------- permission requests
  #permission(j, ev, live) {
    const tc = ev.toolCall || {};
    const allows = (o) => !!o.kind?.startsWith('allow');
    const primary = ev.options.find((o) => o.kind === 'allow_once') || ev.options.find(allows);
    const p = { requestId: ev.requestId, jobId: j.id, options: ev.options, title: tc.title || 'a tool call', resolved: false, buttons: [] };
    // Allow first, so Tab and the eye meet the usual answer before the others.
    const ordered = [...ev.options].sort((a, b) => Number(allows(b)) - Number(allows(a)));
    p.buttons = ordered.map((o) => {
      const b = h('button', { type: 'button', class: `pill${o === primary ? ' primary' : ''}`, onclick: () => this.#answer(p, o) }, o.name);
      if (o === primary) p.primary = b;
      return b;
    });
    p.card = this.#row(j, 'ev-perm', icon('ag-shield', 15), [
      h('div', { class: 't' }, `The agent wants to ${WANTS[tc.kind] || 'use a tool'}`),
      tc.title ? h('div', { class: 'what' }, tc.title) : null,
      tc.locations?.length ? h('div', { class: 'loc' }, tc.locations.map((l) => h('div', { 'data-tip': l }, shortPath(l)))) : null,
      h('div', { class: 'opts', role: 'group', 'aria-label': 'Answer the permission request' }, p.buttons),
    ]);
    p.card.dataset.req = ev.requestId;
    this.perms.set(ev.requestId, p);
    this.#pendingChanged();
    if (!live) return;
    const review = () => { this.open(); p.card.scrollIntoView({ block: 'nearest' }); (p.primary || p.buttons[0])?.focus(); };
    this.open();
    // The answer is one key press away, but never take the keyboard from someone who is typing.
    // The toast stays until the request is answered.
    if (typing()) p.toast = toast('The agent is asking for permission', { action: 'Review', onAction: review, timeout: 0 });
    else review();
    notify({ title: 'The agent needs your permission', body: `It wants to ${WANTS[tc.kind] || 'use a tool'}: ${p.title}`, onClick: review });
  }

  async #answer(p, option) {
    p.hadFocus = p.card.contains(document.activeElement); // a disabled button drops the focus
    for (const b of p.buttons) b.disabled = true;
    try {
      await api.permission(this.notebook, p.requestId, option.optionId);
    } catch (err) {
      for (const b of p.buttons) b.disabled = false;
      toast(err.message, { kind: 'error' });
    }
  }

  /** The request was answered (by the reader, by auto-approve, or by a cancel): the card shrinks to one line. */
  #resolved(requestId, optionId) {
    const p = this.perms.get(requestId);
    if (!p || p.resolved) return;
    p.resolved = true;
    p.toast?.remove();
    const hadFocus = p.hadFocus || p.card.contains(document.activeElement);
    const option = p.options.find((o) => o.optionId === optionId);
    const allowed = !!option?.kind?.startsWith('allow');
    const verdict = !option ? 'Not answered' : allowed ? (option.kind === 'allow_always' ? 'Always allowed' : 'Allowed') : 'Rejected';
    p.card.className = `ev ev-perm-done ${allowed ? 'ok' : 'no'}`;
    p.card.replaceChildren(h('span', { class: 'ev-ic', html: icon(allowed ? 'check' : 'close', 14) }), h('div', { class: 'ev-main' }, h('b', {}, verdict), ` · ${p.title}`));
    if (hadFocus) this.chat.focus();
    this.#pendingChanged();
  }

  /** The dock badge counts the requests that wait for the reader. */
  #pendingChanged() {
    const waiting = [...this.perms.values()].filter((p) => !p.resolved).length;
    if (waiting !== this.badge) setBadge((this.badge = waiting));
    if (!this.statusEl) return;
    for (const j of this.jobs.values()) this.#paintState(j);
    this.#paintHeader();
  }

  // ---------------------------------------------------------------- endings
  /** The request is over: nothing of it is still "in progress", and its last message is the answer. */
  #finish(j, ts) {
    j.endedAt = ts;
    this.#begin(j, 'end');
    for (const t of j.tools.values()) if (!FINISHED.has(t.status)) { t.status = 'stopped'; this.#paintTool(t); }
    for (const p of this.perms.values()) if (p.jobId === j.id) this.#resolved(p.requestId, null);
    for (const li of j.plan?.querySelectorAll('li.in_progress') || []) {
      li.classList.remove('in_progress');
      li.firstElementChild.innerHTML = icon('ag-circle', 14);
    }
    j.lastMsg?.el.classList.add('final');
  }

  #done(j, ev, live) {
    const cancelled = ev.stopReason === 'cancelled';
    this.#finish(j, ev.ts);
    if (cancelled) this.#setState(j, 'cancelled');
    else this.#setState(j, 'done', ev.stopReason === 'end_turn' ? '' : String(ev.stopReason).replace(/_/g, ' '));
    if (!live || cancelled) return;
    const follow = () => this.open({ focus: true });
    // Beside the page, the panel must not take the keyboard from someone who is reading (arrows turn pages).
    if (!this.isOpen) toast('The agent finished', { action: 'Follow up', onAction: follow });
    else if (this.el.contains(document.activeElement) || (!docked.matches && !typing())) this.chat.focus();
    notify({ title: 'The agent finished', body: j.job?.message || '', onClick: follow });
  }

  #error(j, ev, live) {
    this.#row(j, 'ev-err', icon('x-circle', 15), ev.error);
    this.#finish(j, ev.ts);
    this.#setState(j, 'error');
    if (!live) return;
    this.open();
    toast('The agent request failed', { kind: 'error' });
    notify({ title: 'The agent request failed', body: String(ev.error || ''), onClick: () => this.open() });
  }

  #sessionReset(ev, live) {
    for (const j of this.jobs.values()) {
      if (j.state !== 'running' && j.state !== 'queued') continue;
      this.#finish(j, ev.ts);
      this.#setState(j, 'cancelled');
    }
    this.lastJob = null;
    if (this.jobs.size) this.body.append(h('div', { class: 'agent-divider' }, h('span', {}, 'New session · the agent starts fresh')));
    this.#updateHint();
    if (live) toast('Started a new agent session');
  }

  #handle(ev) {
    const live = this.#live(ev);
    const j = ev.jobId ? this.#job(ev.jobId, ev.job, ev.ts) : null;
    switch (ev.type) {
      case 'job_queued':
        if (ev.position > 1) this.#status(j, `Queued behind ${plural(ev.position - 1, 'request', 'requests')}`, 'clock');
        if (live) this.stick = true; // the reader just asked: show it
        this.#busy();
        break;
      case 'job_started':
        j.startedAt = ev.ts;
        this.#setState(j, 'running');
        break;
      case 'status': this.#started(j, ev.text); break;
      case 'session_ready':
        this.#status(j, `Connected${ev.agentInfo?.name ? ` to ${ev.agentInfo.title || ev.agentInfo.name} ${ev.agentInfo.version || ''}`.trimEnd() : ''}`);
        break;
      case 'message': if (j) this.#message(j, ev); break;
      case 'thought': if (j) this.#thought(j, ev); break;
      case 'tool_call': case 'tool_call_update': if (j) this.#tool(j, ev); break;
      case 'plan': if (j) this.#plan(j, ev); break;
      case 'permission_request': if (j) this.#permission(j, ev, live); break;
      case 'permission_resolved': this.#resolved(ev.requestId, ev.optionId); break;
      case 'permission_auto': this.#status(j, `Auto-approved: ${ev.title || ev.optionId}`, 'ag-shield'); break;
      case 'file_written': this.#status(j, `Wrote ${shortPath(ev.path)}`, 'file-text', ev.path); break;
      case 'validation': if (j) this.#validation(j, ev); break;
      case 'stderr': if (j) this.#stderr(j, ev); break;
      case 'job_done': this.#done(j, ev, live); break;
      case 'job_error': this.#error(j, ev, live); break;
      case 'session_reset': this.#sessionReset(ev, live); break;
      case 'notebook_changed': if (live) this.#notebookChanged(ev.files || []); break;
      case 'framework_changed': if (live) this.onFrameworkChanged?.(); break;
      default: break;
    }
    if (j || ev.type === 'session_reset') this.#follow();
  }
}
