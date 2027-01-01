// Command palette (⌘K) and keyboard-shortcut help (?). Loaded by every page after the page's own module.
// It lists what js/commands.js has registered, plus notebooks to jump to and, inside a notebook, its chapters
// and topics. It also puts a "Search… ⌘K" button in the page's toolbar. Styles: css/palette.css.
//
// Both overlays are modal <dialog>s: the page behind is inert, focus returns to where it was on close, and
// js/commands.js ignores plain-key shortcuts while a dialog is open (so arrow keys do not turn pages behind them).
import { api } from './api.js';
import { listCommands, registerCommands, runCommand, shortcutLabel } from './commands.js';
import { isMac, openWindow } from './desktop.js';
import { closePopover } from './ui.js';
import { h, icon, registerIcons } from './util.js';

registerIcons({ hash: '<path d="M5 9h14M5 15h14M10 4L8 20M16 4l-2 16"/>' });

const parts = location.pathname.split('/');
/** The notebook this page shows ('' on the library and settings pages). */
const NAME = parts[1] === 'notebooks' ? decodeURIComponent(parts[2] || '') : '';
const PLACE_LABEL = { saved: 'Saved', shared: 'Shared' };
// Registered by js/commands.js on every page; everything else belongs to the page and is listed first.
const GLOBAL_COMMANDS = new Set(['go-library', 'go-settings', 'theme-auto', 'theme-light', 'theme-dark', 'shortcuts-help']);
const RECENT_MAX = 6;
const SECTION_MAX = 50;

// ---- fuzzy matching ---------------------------------------------------------------------------------
const BREAK = /[\s\-_/.:,;()[\]'"·>]/;
const NONE = -1e9;
const S_CONSECUTIVE = 1, S_FIRST = 0.9, S_WORD = 0.8, S_CAMEL = 0.7, GAP_EDGE = -0.005, GAP_INNER = -0.01;

/**
 * Match `q` (lower case, no spaces) as a subsequence of `text`, preferring a prefix, word starts and runs of
 * consecutive characters (the scoring of fzy). Returns { score, at: [index of each matched character] }, or null
 * when `q` is not in `text` or only matches as letters scattered across it.
 */
export function fuzzyMatch(q, text) {
  const t = text.toLowerCase(), n = q.length, m = t.length;
  if (!n || n > m || t.length !== text.length) return null;
  for (let i = 0, j = 0; i < n; i++, j++) { j = t.indexOf(q[i], j); if (j < 0) return null; }

  const bonus = (j) => (j === 0 ? S_FIRST : BREAK.test(t[j - 1]) ? S_WORD : text[j] !== t[j] && text[j - 1] === t[j - 1] && /[a-z]/.test(t[j - 1]) ? S_CAMEL : 0);
  // D[i][j]: best score with q[i] matched at t[j]. M[i][j]: best score for q[0..i] within t[0..j].
  const D = [], M = [];
  for (let i = 0; i < n; i++) {
    const d = (D[i] = new Array(m)), row = (M[i] = new Array(m));
    const gap = i === n - 1 ? GAP_EDGE : GAP_INNER;
    let best = NONE;
    for (let j = 0; j < m; j++) {
      let score = NONE;
      if (q[i] === t[j]) {
        if (i === 0) score = j * GAP_EDGE + bonus(j);
        else if (j > 0) score = Math.max(M[i - 1][j - 1] + bonus(j), D[i - 1][j - 1] + S_CONSECUTIVE);
      }
      d[j] = score;
      row[j] = best = Math.max(score, best + gap);
    }
  }

  const at = new Array(n);
  let needed = false;
  for (let i = n - 1, j = m - 1; i >= 0; i--) {
    for (; j >= 0; j--) {
      if (D[i][j] > NONE / 2 && (needed || D[i][j] === M[i][j])) {
        needed = i > 0 && j > 0 && M[i][j] === D[i - 1][j - 1] + S_CONSECUTIVE;
        at[i] = j--;
        break;
      }
    }
  }

  // Letters that neither follow the previous match nor start a word are "loose". A few are fine (typing "thm"
  // for "theme"); a match made mostly of them is noise, unless it sits tightly at the start of a word ("kbd").
  let loose = 0;
  for (let i = 0; i < n; i++) if (!(i > 0 && at[i] === at[i - 1] + 1) && bonus(at[i]) === 0) loose++;
  // One or two letters are too little to go on: they must be the start of a word, initials, or side by side.
  const tight = n > 2 && bonus(at[0]) > 0 && at[n - 1] - at[0] < 2 * n + 2;
  const allowed = n > 2 ? Math.max(1, Math.floor(n / 3)) : n === 2 && at[1] === at[0] + 1 ? 1 : 0;
  if (loose > allowed && !tight) return null;

  let score = M[n - 1][m - 1];
  if (at[0] === 0 && at[n - 1] === n - 1) score += n === m ? 2 : 1; // a prefix, or the whole title
  return { score: score - m * 0.001, at };
}

/** Every word of the query must be in the title (fuzzy) or in the extra text (keywords, group, folder: whole pieces only). */
function matchItem(words, item) {
  let score = 0;
  const at = new Set();
  for (const w of words) {
    const inTitle = fuzzyMatch(w, item.title);
    const pos = inTitle ? -1 : (item.aux || '').toLowerCase().indexOf(w);
    if (inTitle) { score += inTitle.score; inTitle.at.forEach((i) => at.add(i)); }
    else if (pos >= 0) score += w.length * (pos === 0 || BREAK.test(item.aux[pos - 1]) ? 0.5 : 0.25);
    else return null;
  }
  return { score, at };
}

// ---- data: notebooks, this notebook's chapters, recently opened ------------------------------------------
const NB_CACHE = 'h2g2:palette:notebooks';
const TOC_CACHE = `h2g2:palette:toc:${NAME}`;
const readJson = (store, key) => { try { return JSON.parse(store.getItem(key)); } catch { return null; } };
const writeJson = (store, key, value) => { try { store.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ } };

// null until known. The session cache makes the list complete on the first ⌘K of every page after the first.
const cached = (key) => { const value = readJson(sessionStorage, key); return Array.isArray(value) ? value : null; };
let notebooks = cached(NB_CACHE);
let chapters = NAME ? cached(TOC_CACHE) : null;
let notebooksFailed = false;
let fetchedAt = 0;

/** Chapter tree -> flat list in reading order, each with its depth and topics. */
function flattenChapters(list, depth = 0, out = []) {
  for (const c of list || []) {
    if (!c?.id) continue;
    out.push({ id: c.id, title: c.title || c.id, planned: c.status === 'planned', depth, topics: (c.topics || []).map((t) => ({ id: t.id, title: t.title || t.id })) });
    flattenChapters(c.children, depth + 1, out);
  }
  return out;
}

/** Fetch in the background; the palette is already on screen and fills in when the answers arrive. */
function refreshData() {
  if (Date.now() - fetchedAt < 2000) return;
  fetchedAt = Date.now();
  api.notebooks().then((list) => {
    notebooks = list.map((n) => ({ name: n.name, title: n.title || n.name, folder: n.folder || '', place: n.place || 'local', archived: !!n.archived, tags: n.tags || [], updated: n.updated || '' }));
    notebooksFailed = false;
    writeJson(sessionStorage, NB_CACHE, notebooks);
  }).catch(() => { notebooksFailed = true; }).finally(dataArrived);
  if (!NAME) return;
  api.notebook(NAME).then((nb) => {
    chapters = flattenChapters(nb.toc?.chapters);
    writeJson(sessionStorage, TOC_CACHE, chapters);
  }).catch(() => { chapters ??= []; }).finally(dataArrived);
}

/** The shared `h2g2:recent` record: { "<notebook>": { at, hash } }. Anything malformed counts as empty. */
function recentNotebooks() {
  const value = readJson(localStorage, 'h2g2:recent');
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// ---- items ------------------------------------------------------------------------------------------
// An item: { kind, key, title, icon, sub?, badge?, keys?, aux?, group?, indent?, id? | href?, hash? }
function commandItems() {
  const list = listCommands().filter((c) => c.id !== 'palette');
  const ordered = [...list.filter((c) => !GLOBAL_COMMANDS.has(c.id)), ...list.filter((c) => GLOBAL_COMMANDS.has(c.id))];
  return ordered.map((c) => ({
    kind: 'command', key: `c:${c.id}`, id: c.id, title: String(c.title || c.id), icon: c.icon || 'command', group: c.group || 'Commands',
    keys: shortcutLabel(c), aux: `${[c.keywords].flat().filter(Boolean).join(' ')} ${c.group || ''}`,
  }));
}

function notebookItems() {
  const recent = recentNotebooks();
  return (notebooks || []).map((n) => {
    const hash = typeof recent[n.name]?.hash === 'string' && recent[n.name].hash.startsWith('#') ? recent[n.name].hash : '';
    return {
      kind: 'notebook', key: `n:${n.name}`, title: n.title, icon: 'book', name: n.name, archived: n.archived,
      sub: [n.folder, PLACE_LABEL[n.place]].filter(Boolean).join(' · '), badge: n.archived ? 'archived' : '',
      aux: `${n.name} ${n.folder} ${n.tags.join(' ')}`, href: `/notebooks/${encodeURIComponent(n.name)}/${hash}`,
      at: Number(recent[n.name]?.at) || 0, updated: n.updated,
    };
  });
}

function chapterItems({ topics }) {
  const out = [];
  for (const c of chapters || []) {
    const hash = `#/${encodeURIComponent(c.id)}`;
    out.push({ kind: 'chapter', key: `h:${c.id}`, title: c.title, icon: 'file-text', badge: c.planned ? 'planned' : '', hash, href: `/notebooks/${encodeURIComponent(NAME)}/${hash}`, indent: c.depth });
    if (!topics) continue;
    for (const t of c.topics) {
      const sub = `${hash}/${encodeURIComponent(t.id)}`;
      out.push({ kind: 'topic', key: `t:${c.id}/${t.id}`, title: t.title, icon: 'hash', sub: c.title, hash: sub, href: `/notebooks/${encodeURIComponent(NAME)}/${sub}`, indent: c.depth + 1 });
    }
  }
  return out;
}

/** Notebooks for the empty query: the ones opened lately, or (nothing opened yet) the ones changed lately. */
function suggestedNotebooks() {
  const open = notebookItems().filter((n) => !n.archived && n.name !== NAME);
  const recent = open.filter((n) => n.at).sort((a, b) => b.at - a.at);
  if (recent.length) return { heading: 'Recent notebooks', items: recent.slice(0, RECENT_MAX) };
  return { heading: 'Notebooks', items: open.sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, RECENT_MAX) };
}

/** '>' narrows to commands, '@' to this notebook's chapters and topics. */
function parseQuery(raw) {
  const text = raw.trimStart();
  const scope = text[0] === '>' ? 'commands' : text[0] === '@' ? 'chapters' : 'all';
  const words = (scope === 'all' ? text : text.slice(1)).toLowerCase().split(/\s+/).filter(Boolean);
  return { scope, words };
}

function browseSections(scope) {
  const sections = [];
  if (scope !== 'chapters') {
    const byGroup = new Map();
    for (const item of commandItems()) byGroup.set(item.group, [...(byGroup.get(item.group) || []), item]);
    for (const [heading, items] of byGroup) sections.push({ heading, items });
  }
  if (scope === 'all') {
    if (notebooks) sections.push(suggestedNotebooks());
    else if (!notebooksFailed) sections.push({ heading: 'Notebooks', items: [], loading: true });
    else sections.push({ heading: 'Notebooks', items: [], note: 'The notebooks could not be loaded.' });
  }
  if (NAME && scope !== 'commands') {
    // With '@' the topics sit under their chapter, so they do not repeat its title.
    if (chapters) sections.push({ heading: 'In this notebook', items: chapterItems({ topics: scope === 'chapters' }).map((c) => ({ ...c, sub: '' })) });
    else sections.push({ heading: 'In this notebook', items: [], loading: true });
  }
  return sections.filter((s) => s.items.length || s.loading || s.note);
}

function searchSections(scope, words) {
  const rank = (heading, pool) => {
    const hits = [];
    pool.forEach((item, order) => {
      const m = matchItem(words, item);
      if (m) hits.push({ ...item, indent: 0, marks: m.at, score: m.score, order });
    });
    hits.sort((a, b) => b.score - a.score || a.order - b.order);
    return { heading, items: hits.slice(0, SECTION_MAX), top: hits[0]?.score ?? NONE };
  };
  const sections = [];
  // Under one "Commands" heading the group is no longer visible, so each row names its own.
  if (scope !== 'chapters') sections.push(rank('Commands', commandItems().map((c) => ({ ...c, sub: c.group }))));
  if (scope === 'all') sections.push(rank('Notebooks', notebookItems()));
  if (NAME && scope !== 'commands') sections.push(rank('In this notebook', chapterItems({ topics: true })));
  return sections.filter((s) => s.items.length).sort((a, b) => b.top - a.top);
}

// ---- small view helpers -----------------------------------------------------------------------------
/** '⇧⌘K' -> ['⇧', '⌘', 'K'];  'Ctrl+Shift+K' -> ['Ctrl', 'Shift', 'K'] */
function keyCaps(label) {
  if (!label) return [];
  if (!isMac) return label.split(/\+(?=.)/);
  return [...[...label].filter((ch) => '⌃⌥⇧⌘'.includes(ch)), label.replace(/[⌃⌥⇧⌘]/g, '')].filter(Boolean);
}
const keysEl = (label) => h('span', { class: 'pal-keys' }, keyCaps(label).map((k) => h('kbd', {}, k)));

/** The title with the matched characters wrapped in <mark>. */
function titleEl(item) {
  const el = h('span', { class: 'pal-title' });
  if (!item.marks?.size) { el.textContent = item.title; return el; }
  let run = '', on = false;
  const flush = () => { if (run) el.append(on ? h('mark', {}, run) : run); run = ''; };
  [...item.title].forEach((ch, i, all) => {
    // marks are UTF-16 indexes; titles with astral characters are rare, and then the highlight is only a hint
    const hit = all.length === item.title.length && item.marks.has(i);
    if (hit !== on) { flush(); on = hit; }
    run += ch;
  });
  flush();
  return el;
}

const isModKey = (e) => (isMac ? e.metaKey : e.ctrlKey);
const isCombo = (e, key) => isModKey(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === key;
/** Another dialog (new notebook, confirm…) is up: stay out of its way. */
const blockedByDialog = () => [...document.querySelectorAll('dialog[open]')].some((d) => d !== palette?.el && d !== help);

// ---- the palette ------------------------------------------------------------------------------------
let palette = null; // built on first use: { el, input, list, status, foot }
let items = [];     // the selectable rows, in display order
let rows = [];      // their elements
let active = 0;
let lastPointer = null;

function buildPalette() {
  const input = h('input', {
    class: 'pal-input', type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-list', 'aria-autocomplete': 'list',
    'aria-label': 'Search commands and notebooks', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'go',
    placeholder: NAME ? 'Search commands, notebooks, chapters…' : 'Search commands and notebooks…',
  });
  const list = h('div', { class: 'pal-list', id: 'pal-list', role: 'listbox', 'aria-label': 'Results' });
  const status = h('div', { class: 'pal-sr', role: 'status', 'aria-live': 'polite' });
  const foot = h('div', { class: 'pal-foot', 'aria-hidden': 'true' });
  const el = h('dialog', { class: 'pal', 'aria-label': 'Command palette' },
    h('div', { class: 'pal-field' }, h('span', { class: 'pal-field-ic', html: icon('search', 18) }), input),
    list, foot, status);

  input.addEventListener('input', () => renderResults());
  el.addEventListener('keydown', onPaletteKey);
  el.addEventListener('cancel', (e) => { e.preventDefault(); closePalette(); });
  // A click on the dialog element itself is a click on its backdrop (the panel's children cover the rest).
  el.addEventListener('click', (e) => { if (e.target === el) closePalette(); });
  // Keep the caret in the field when a row is pressed.
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const row = e.target instanceof Element ? e.target.closest('.pal-row') : null;
    if (row) choose(items[Number(row.dataset.i)], { newWindow: isModKey(e) });
  });
  // Hover selects, but only when the pointer itself moved: scrolling the list under a still cursor (or the panel
  // appearing under it) also fires pointer events, and those must not take the selection away from the keyboard.
  el.addEventListener('pointermove', (e) => {
    const moved = lastPointer && (lastPointer.x !== e.screenX || lastPointer.y !== e.screenY);
    lastPointer = { x: e.screenX, y: e.screenY };
    const row = moved && e.target instanceof Element ? e.target.closest('.pal-row') : null;
    if (row) setActive(Number(row.dataset.i), { scroll: false });
  });
  document.body.append(el);
  return { el, input, list, status, foot };
}

function openPalette() {
  if (palette?.el.open) { closePalette(); return; }
  if (blockedByDialog()) return;
  closeHelp();
  closePopover();
  if (!palette?.el.isConnected) palette = buildPalette(); // also when a page has emptied <body> since
  palette.input.value = '';
  lastPointer = null;
  palette.el.showModal();
  palette.input.focus();
  renderResults(); // after showModal: a closed dialog has no layout, so the list could not be scrolled back to the top
  refreshData();
}

function closePalette() {
  if (palette?.el.open) palette.el.close(); // the dialog hands focus back to where it was
}

/** Close first, then act: a command that opens a dialog or a popover must not fight the palette for focus. */
function choose(item, { newWindow = false } = {}) {
  if (!item) return;
  closePalette();
  if (item.kind === 'command') runCommand(item.id);
  else if (newWindow) openWindow(item.href);
  else if (item.hash) location.hash = item.hash;
  else location.href = item.href;
}

function rowEl(item, i) {
  return h('div', { class: `pal-row${item.badge ? ` is-${item.badge}` : ''}`, id: `pal-opt-${i}`, role: 'option', 'aria-selected': 'false', 'data-i': String(i), style: { '--indent': item.indent || null } },
    h('span', { class: 'pal-ic', html: icon(item.icon, 16) }),
    titleEl(item),
    item.sub ? h('span', { class: 'pal-sub' }, item.sub) : null,
    h('span', { class: 'pal-gap' }),
    item.badge ? h('span', { class: 'pal-badge' }, item.badge) : null,
    item.keys ? keysEl(item.keys) : null);
}

function emptyEl(scope, words) {
  const typed = words.join(' ');
  if (scope === 'chapters' && !NAME) return h('div', { class: 'pal-empty' }, h('strong', {}, 'No notebook is open'), h('span', {}, '@ searches the chapters and topics of the notebook you are reading.'));
  return h('div', { class: 'pal-empty' },
    h('strong', {}, typed ? `No results for “${typed}”` : 'Nothing here yet'),
    h('span', {}, scope === 'all' ? 'Try fewer letters, or another word.' : 'Remove the prefix to search everything.'));
}

/**
 * Rebuild the result list. After typing, the best result becomes the active one. When `keep` is set (late data
 * arrived), the row the user is on stays active and stays where it is on screen, whatever appeared above it.
 */
function renderResults({ keep = false } = {}) {
  const { input, list, status } = palette;
  const keptKey = keep ? items[active]?.key : null;
  const keptOffset = keep && rows[active] ? rows[active].offsetTop - list.scrollTop : 0;
  const { scope, words } = parseQuery(input.value);
  const sections = words.length ? searchSections(scope, words) : browseSections(scope);

  items = [];
  rows = [];
  const frag = document.createDocumentFragment();
  sections.forEach((s, n) => {
    const group = h('div', { class: 'pal-group', role: 'group', 'aria-labelledby': `pal-h-${n}` }, h('div', { class: 'pal-heading', id: `pal-h-${n}`, role: 'presentation' }, s.heading));
    for (const item of s.items) {
      const row = rowEl(item, items.length);
      items.push(item);
      rows.push(row);
      group.append(row);
    }
    if (s.loading) group.append(h('div', { class: 'pal-loading', 'aria-hidden': 'true' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })));
    if (s.note) group.append(h('div', { class: 'pal-note' }, s.note));
    frag.append(group);
  });
  if (!items.length && !sections.some((s) => s.loading)) frag.append(emptyEl(scope, words));
  list.replaceChildren(frag);
  status.textContent = items.length ? `${items.length} result${items.length === 1 ? '' : 's'}` : 'No results';

  const kept = keptKey ? items.findIndex((it) => it.key === keptKey) : -1;
  setActive(Math.max(0, kept), { scroll: false });
  list.scrollTop = kept >= 0 ? rows[kept].offsetTop - keptOffset : 0;
}

function dataArrived() {
  if (palette?.el.open) renderResults({ keep: true });
}

function setActive(i, { scroll = true } = {}) {
  rows[active]?.setAttribute('aria-selected', 'false');
  active = Math.max(0, Math.min(items.length - 1, i));
  const row = rows[active];
  row?.setAttribute('aria-selected', 'true');
  if (row) palette.input.setAttribute('aria-activedescendant', row.id); else palette.input.removeAttribute('aria-activedescendant');
  if (row && scroll) {
    // The first row brings its heading along; the rest only scroll as far as needed.
    if (active === 0) palette.list.scrollTop = 0; else row.scrollIntoView({ block: 'nearest' });
  }
  renderFoot(items[active]);
}

let footKind = null;
function renderFoot(item) {
  const kind = item?.kind || '';
  if (kind === footKind) return; // hovering along rows of one kind changes nothing down here
  footKind = kind;
  const hint = (label, ...caps) => h('span', { class: 'pal-hint' }, caps.map((k) => h('kbd', {}, k)), label);
  const verb = !kind ? '' : kind === 'command' ? 'run' : kind === 'notebook' ? 'open' : 'go to';
  palette.foot.replaceChildren(...[
    hint('move', '↑', '↓'),
    verb && hint(verb, '↵'),
    kind && kind !== 'command' && hint('new window', ...keyCaps(shortcutLabel('mod+enter'))),
    h('span', { class: 'pal-gap' }),
    h('span', { class: 'pal-hint pal-scopes' }, h('kbd', {}, '>'), 'commands', NAME ? [h('kbd', {}, '@'), 'chapters'] : null),
    hint('close', 'esc'),
  ].filter(Boolean));
}

function onPaletteKey(e) {
  // Nothing typed here may reach the page's own shortcuts. ⌘K and ⌘/ go through runCommand, whose "ran a moment
  // ago" guard keeps the desktop menu's accelerator for the same key press from opening the palette again.
  e.stopPropagation();
  if (e.isComposing) return;
  const last = items.length - 1;
  const page = Math.max(1, Math.floor(palette.list.clientHeight / (rows[0]?.offsetHeight || 36)) - 1);
  const emacs = isMac && e.ctrlKey && !e.metaKey && !e.altKey ? e.key.toLowerCase() : '';
  const move = (i) => { e.preventDefault(); if (items.length) setActive(i); };
  if (isCombo(e, 'k')) { e.preventDefault(); runCommand('palette'); }
  else if (isCombo(e, '/')) { e.preventDefault(); runCommand('shortcuts-help'); }
  else if (e.key === 'ArrowDown' || emacs === 'n') move(active >= last ? 0 : active + 1);
  else if (e.key === 'ArrowUp' || emacs === 'p') move(active <= 0 ? last : active - 1);
  else if (e.key === 'Home') move(0);
  else if (e.key === 'End') move(last);
  else if (e.key === 'PageDown') move(active + page);
  else if (e.key === 'PageUp') move(active - page);
  else if (e.key === 'Enter') { e.preventDefault(); choose(items[active], { newWindow: isModKey(e) }); }
  else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
  else if (e.key === 'Tab') e.preventDefault(); // the field is the only stop: focus stays in it
}

// ---- keyboard shortcuts help ------------------------------------------------------------------------
let help = null;

/** Every shortcut of a command that works here, e.g. ['?', '⌘/']. */
const labelsOf = (cmd) => [...new Set([cmd.shortcut].flat().filter(Boolean).map((s) => shortcutLabel(String(s))).filter(Boolean))];

function helpGroups() {
  const groups = new Map();
  for (const cmd of listCommands()) {
    const labels = labelsOf(cmd);
    if (!labels.length) continue;
    const name = cmd.group || 'Commands';
    groups.set(name, [...(groups.get(name) || []), { title: String(cmd.title || cmd.id), labels }]);
  }
  // Keys that are not commands. The ask box and the agent chat only exist in a notebook.
  const general = [{ title: 'Close a dialog, menu or panel', labels: [shortcutLabel('escape')] }];
  if (NAME) {
    general.push(
      { title: 'Send the ask box', labels: [shortcutLabel('mod+enter')] },
      { title: 'Send a message in the agent chat', labels: [shortcutLabel('enter')] },
      { title: 'New line in the agent chat', labels: [shortcutLabel('shift+enter')] });
  }
  groups.set('General', [...(groups.get('General') || []), ...general]);
  return groups;
}

function buildHelp() {
  const body = h('div', { class: 'pal-help-body', tabindex: '-1', autofocus: true });
  for (const [name, list] of helpGroups()) {
    body.append(h('section', { class: 'pal-help-group' },
      h('h3', {}, name),
      h('dl', {}, list.map((row) => h('div', { class: 'pal-help-row' },
        h('dt', {}, row.title),
        h('dd', {}, row.labels.flatMap((label, i) => [i ? h('span', { class: 'pal-or' }, 'or') : null, keysEl(label)])))))));
  }
  const close = h('button', { class: 'pal-x', type: 'button', 'aria-label': 'Close', html: icon('close', 16), onclick: () => closeHelp() });
  const more = h('button', { class: 'pal-more', type: 'button', onclick: () => runCommand('palette') },
    keysEl(shortcutLabel('mod+k')), h('span', {}, 'finds every command, notebook and chapter'));
  const el = h('dialog', { class: 'pal-help', 'aria-labelledby': 'pal-help-title' },
    h('header', { class: 'pal-help-head' }, h('h2', { id: 'pal-help-title' }, 'Keyboard shortcuts'), close),
    body,
    h('footer', { class: 'pal-help-foot' }, more));

  el.addEventListener('keydown', (e) => {
    e.stopPropagation(); // as in the palette: the page's shortcuts stay out of it
    if (isCombo(e, 'k')) { e.preventDefault(); runCommand('palette'); }
    else if (isCombo(e, '/')) { e.preventDefault(); runCommand('shortcuts-help'); }
    else if (e.key === '?' || e.key === 'Escape') { e.preventDefault(); closeHelp(); }
    else if (e.key === 'Tab') {
      // Keep Tab inside the overlay (a modal dialog would otherwise let it out to the browser's own controls).
      e.preventDefault();
      const stops = [more, close];
      const at = stops.indexOf(document.activeElement);
      stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    }
  });
  el.addEventListener('cancel', (e) => { e.preventDefault(); closeHelp(); });
  el.addEventListener('click', (e) => { if (e.target === el) closeHelp(); });
  return el;
}

function openHelp() {
  if (help) { closeHelp(); return; }
  if (blockedByDialog()) return;
  closePalette();
  closePopover();
  help = buildHelp();
  document.body.append(help);
  help.showModal();
}

function closeHelp() {
  if (!help) return;
  const el = help;
  help = null;
  el.close(); // hands focus back first; the overlay is rebuilt on every open, so it can go
  el.remove();
}

// ---- the "Search… ⌘K" button in the toolbar ---------------------------------------------------------
// Pages build their toolbar themselves (some after a fetch, some more than once), so the button is put in
// from here and put back whenever the toolbar changes. A page that has its own element with
// [data-palette-trigger] in the toolbar keeps it, and this one stays away.
const shortcut = shortcutLabel('mod+k');
const trigger = h('button', {
  class: 'tbtn pal-trigger', type: 'button', 'aria-label': 'Search notebooks and commands', 'aria-haspopup': 'dialog',
  'aria-keyshortcuts': isMac ? 'Meta+K' : 'Control+K', onclick: () => runCommand('palette'),
  html: `${icon('search', 16)}<span class="pal-trigger-label">Search…</span><span class="pal-trigger-key">${shortcut}</span>`,
});
// Below 860px the toolbar shows icons only (css/base.css): the tooltip then carries the label and the shortcut.
const narrow = matchMedia('(max-width: 860px)');
function labelTrigger() {
  if (narrow.matches) { trigger.dataset.tip = 'Search'; trigger.dataset.tipKey = shortcut; }
  else { delete trigger.dataset.tip; delete trigger.dataset.tipKey; }
}
narrow.addEventListener('change', labelTrigger);
labelTrigger();

const isIconOnly = (btn) => btn.classList.contains('icon') || !btn.querySelector(':scope > span:not(.badge, .spinner)');

function placeTrigger() {
  const bar = document.querySelector('.toolbar');
  if (!bar) return;
  watchToolbar(bar);
  if (bar.querySelector('[data-palette-trigger]')) { trigger.remove(); return; }
  // Before the last icon button of the group on the right (after the last spacer); at the end when there is none.
  const spacer = [...bar.querySelectorAll(':scope > .spacer')].at(-1);
  const after = (el) => !spacer || (spacer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  let before = [...bar.querySelectorAll('.tbtn')].filter((b) => b !== trigger && isIconOnly(b) && after(b)).at(-1) || null;
  while (before && before.parentElement !== bar) before = before.parentElement;
  if (trigger.parentElement === bar && trigger.nextElementSibling === before) return; // already in place
  bar.insertBefore(trigger, before);
}

const barWatch = new MutationObserver(placeTrigger);
const bodyWatch = new MutationObserver(placeTrigger);
let watchedBar = null;
function watchToolbar(bar) {
  if (watchedBar === bar) return;
  watchedBar = bar;
  barWatch.disconnect();
  barWatch.observe(bar, { childList: true, subtree: true });
  // A toolbar that is not directly in <body> can be replaced without <body> itself changing: watch deeper then.
  bodyWatch.observe(document.body, { childList: true, subtree: bar.parentElement !== document.body });
}
bodyWatch.observe(document.body, { childList: true });
placeTrigger();

// Any element marked as the palette's trigger opens it, so a page only needs the attribute.
document.addEventListener('click', (e) => {
  if (e.target instanceof Element && e.target.closest('[data-palette-trigger]')) runCommand('palette');
});

registerCommands([
  { id: 'palette', title: 'Command palette', group: 'Go', icon: 'command', shortcut: 'mod+k', hidden: true, run: openPalette },
  { id: 'shortcuts-help', title: 'Keyboard shortcuts', group: 'Help', icon: 'keyboard', shortcut: ['?', 'mod+/'], run: openHelp },
]);
