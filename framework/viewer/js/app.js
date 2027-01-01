// Notebook reader: toolbar, outline, paper pages with page turns, topic progress, sticky-note asks, find, live refresh.
import { api } from './api.js';
import { h, $, $$, icon, toast, prefs, PREF_OPTIONS, onPrefsChange, isDark, colorsFor } from './util.js';
import { popover } from './ui.js';
import { registerCommands, commandsReady, shortcutLabel } from './commands.js';
import { isDesktop } from './desktop.js';
import { Progress, loadPlace, savePlace, touchRecent } from './progress.js';
import { renderMarkdown } from './render/markdown.js';
import { Finder } from './render/find.js';
import { hydrate } from './primitives/index.js';
import { slugify } from './shared/slug.js';
import { turn, onSwipe } from './pageflip.js';
import { createComposer, openFloatingComposer } from './ask.js';
import { Activity } from './activity.js';
import { freeBookDialog } from './free-book.js';

const NAME = decodeURIComponent(location.pathname.split('/')[2] || '');
const BASE = new URL(`/notebooks/${encodeURIComponent(NAME)}/`, location.origin);
const SKELETON_AFTER_MS = 140;   // a page that takes longer than this to build shows a skeleton sheet first
const OVERLAY_BELOW = 860;       // workspace narrower than this: the outline floats over the page
const WORDS_PER_MIN = 220;
const OUTLINE_W = { min: 220, max: 440, normal: 300 };
const KEYS = { outline: ['[', 'mod+\\'], prev: 'arrowleft', next: 'arrowright', find: 'mod+f', agent: 'mod+j', library: 'mod+shift+l', settings: 'mod+,' };
const keyOf = (shortcut) => shortcutLabel({ shortcut });

// S.index is the page the reader asked for (the chrome follows it at once); S.shown is the page whose sheet is on
// the stage. They differ for a moment while a page is being built.
const S = {
  nb: null, pages: [], chapters: [], written: [], files: new Map(), refIndex: new Map(),
  index: -1, shown: -1, stepTo: -1, loading: false, sheet: null, scroll: null, pageEl: null, restore: null, spy: '',
  agents: [], modes: {}, defaultAgent: 'rovo', activity: null, finder: null, overlay: null, sizeClass: '',
  progress: new Progress(NAME), newIds: new Set(JSON.parse(sessionStorage.getItem(`h2g2:new:${NAME}`) || '[]')),
};
const ui = {}; // the long-lived elements of the shell (toolbar parts, outline, desk, stage…)

const flat = (chapters, depth = 0, out = []) => {
  for (const c of chapters || []) { out.push({ ...c, depth }); flat(c.children, depth + 1, out); }
  return out;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const isPlanned = (c) => c?.status === 'planned';
const pageLabel = (p) => (p.type === 'contents' ? 'Contents' : p.type === 'references' ? 'References' : p.chapter.title);
const tip = (label, key) => ({ 'aria-label': label, 'data-tip': label, 'data-tip-key': key || null });

// ---------------------------------------------------------------- data
function buildPages() {
  const chapters = flat(S.nb.toc.chapters);
  S.chapters = chapters;
  S.written = chapters.filter((c) => !isPlanned(c));
  S.pages = [{ type: 'contents', id: '' }, ...chapters.map((c, i) => ({ type: 'chapter', id: c.id, chapter: c, n: i + 1 })), { type: 'references', id: 'references' }];
  S.files = new Map(chapters.map((c) => [c.file, c.id]));
  S.refIndex = new Map();
  let n = 0;
  for (const cat of S.nb.references.categories || []) for (const ref of cat.items || []) S.refIndex.set(ref.id, { n: ++n, ref, cat });
}

async function load() {
  S.nb = await api.notebook(NAME);
  buildPages();
}

function ctx(chapter, pageState) {
  return {
    notebook: NAME, baseUrl: BASE, chapter, refIndex: S.refIndex, files: S.files,
    pageState, dark: isDark(), navigate: (hash) => { location.hash = hash; },
  };
}

const currentPage = () => S.pages[S.index];
const currentChapter = () => (currentPage()?.type === 'chapter' && !isPlanned(currentPage().chapter) ? currentPage().chapter : null);
const minutes = (chapter) => Math.ceil((chapter.words || 0) / WORDS_PER_MIN);
const pageNumber = (id) => S.pages.findIndex((p) => p.id === id);

// ---------------------------------------------------------------- shell & toolbar
function toolbar() {
  ui.outlineBtn = h('button', { class: 'tbtn icon', type: 'button', ...tip('Outline', keyOf(KEYS.outline)), 'aria-controls': 'outline', onclick: toggleOutline, html: icon('sidebar') });
  ui.nbName = h('span', { class: 'nb-name' }, h('span', { class: 'skeleton nb-loading' }));
  ui.nbChapter = h('span', { class: 'nb-chapter' });
  ui.optionsBtn = h('button', { class: 'tbtn icon', type: 'button', ...tip('Reading options'), 'aria-haspopup': 'dialog', onclick: () => readingOptions(), html: icon('text-size') });
  ui.bookBtn = h('button', { class: 'tbtn icon', type: 'button', disabled: true, ...tip('Lesson from a free book'), onclick: freeBook, html: icon('book') });
  ui.agentBtn = h('button', { class: 'tbtn keep-label', type: 'button', disabled: true, ...tip('Agent panel', keyOf(KEYS.agent)), onclick: () => S.activity?.toggle(), html: `${icon('agent')}<span>Agent</span>` });
  return h('header', { class: 'toolbar' },
    ui.outlineBtn,
    h('a', { class: 'tbtn icon', href: '/', ...tip('Library', keyOf(KEYS.library)), html: icon('shelf') }),
    h('div', { class: 'title nb-title' }, ui.nbName, ui.nbChapter),
    h('span', { class: 'spacer' }),
    ui.optionsBtn, ui.bookBtn, ui.agentBtn);
}

/** Everything that does not need the notebook's data, so the window is never blank while it loads. */
function buildShell() {
  ui.outline = h('nav', { class: 'outline', id: 'outline', 'aria-label': 'Outline' }, outlineSkeleton());
  ui.resizer = h('div', { class: 'outline-resizer', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Outline width', tabindex: '0', 'data-tip': 'Drag to resize' });
  ui.scrim = h('div', { class: 'outline-scrim', onclick: () => closeOverlayOutline(ui.outlineBtn) });
  ui.tabs = h('nav', { class: 'tabs', 'aria-label': 'Chapter tabs' });
  ui.readbar = h('div', { class: 'read-progress idle', 'aria-hidden': 'true' }, h('i'));
  ui.stage = h('div', { class: 'stage' }, ui.tabs, ui.readbar);
  ui.desk = h('main', { class: 'desk' }, ui.stage);
  // The notebook's own colours, the pair on its library cover; notebook.css derives readable variants from them.
  const [nb1, nb2] = colorsFor(NAME);
  ui.ws = h('div', { class: 'workspace', style: { '--nb-1': nb1, '--nb-2': nb2 } }, ui.outline, ui.resizer, ui.scrim, ui.desk);
  document.body.append(toolbar(), ui.ws);
  initOutlineLayout();
  const s = makeSheet();
  fillSheet(s, skeletonPage(), -1);
  Object.assign(S, { sheet: s.sheet, scroll: s.scroll, pageEl: s.page });
  ui.stage.append(s.sheet);
  S.finder = new Finder({ host: ui.stage, root: () => S.pageEl, scroller: () => S.scroll });
}

function updateTitle() {
  const page = currentPage();
  const nb = S.nb.meta.title;
  const label = page.type === 'contents' ? '' : pageLabel(page);
  ui.nbName.textContent = nb;
  ui.nbChapter.textContent = label;
  document.title = label ? `${label} · ${nb}` : `${nb} · H2G2`;
}

function freeBook() {
  freeBookDialog({ notebook: NAME, onSent: () => S.activity.open() }).catch((err) => toast(err.message, { kind: 'error' }));
}

// ---------------------------------------------------------------- reading options (popover)
const OPTIONS = {
  textSize: [['s', 'Small'], ['m', 'Medium'], ['l', 'Large'], ['xl', 'Extra large']],
  theme: [['auto', 'Auto', 'monitor'], ['light', 'Light', 'sun'], ['dark', 'Dark', 'moon']],
};

/** A radio group drawn as a segmented control, bound to one preference. Arrow keys move the choice. */
function segmented(name, label) {
  const face = ([, text, glyph]) => (name === 'textSize' ? 'A' : glyph ? [h('span', { class: 'ic', html: icon(glyph, 14) }), text] : text);
  const buttons = OPTIONS[name].map((o) => h('button', { type: 'button', role: 'radio', 'data-value': o[0], 'aria-label': o[1], onclick: () => { prefs[name] = o[0]; } }, face(o)));
  const el = h('div', { class: `seg ro-seg ro-${name}`, role: 'radiogroup', 'aria-label': label }, buttons);
  const sync = () => buttons.forEach((b) => {
    const on = b.dataset.value === prefs[name];
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  el.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault(); // also keeps ← / → from turning the page under the popover
    const i = buttons.findIndex((b) => b.dataset.value === prefs[name]);
    const next = buttons[(i + step + buttons.length) % buttons.length];
    prefs[name] = next.dataset.value;
    next.focus();
  });
  sync();
  return { el, sync };
}

function readingOptions() {
  const groups = [segmented('textSize', 'Text size'), segmented('theme', 'Theme')];
  const row = (label, control) => h('div', { class: 'ro-row' }, h('span', { class: 'ro-label' }, label), control);
  const panel = h('div', { class: 'ro-panel' },
    row('Text size', groups[0].el), row('Theme', groups[1].el),
    h('a', { class: 'ro-more', href: '/settings#appearance' }, h('span', {}, 'All settings…'), keyOf(KEYS.settings) ? h('kbd', {}, keyOf(KEYS.settings)) : null));
  const pop = popover(ui.optionsBtn, panel, { align: 'end', className: 'reading-options', onClose: () => off() });
  const off = pop ? onPrefsChange(() => groups.forEach((g) => g.sync())) : () => {};
  if (pop) $('[aria-checked="true"]', panel)?.focus({ preventScroll: true });
}

function stepTextSize(step) {
  const sizes = PREF_OPTIONS.textSize;
  prefs.textSize = sizes[Math.max(0, Math.min(sizes.length - 1, sizes.indexOf(prefs.textSize) + step))];
}

// ---------------------------------------------------------------- outline: open / closed, overlay, width
const OUTLINE_KEY = 'h2g2:outline'; // { wide: bool, compact: bool, width: px }: open per window size class, and its width
const outlinePrefs = () => { try { return JSON.parse(localStorage.getItem(OUTLINE_KEY)) || {}; } catch { return {}; } };
const saveOutline = (patch) => { try { localStorage.setItem(OUTLINE_KEY, JSON.stringify({ ...outlinePrefs(), ...patch })); } catch { /* storage off */ } };
const sizeClass = () => (innerWidth >= 1200 ? 'wide' : 'compact');
const outlineOpen = () => !ui.ws.classList.contains('outline-closed');

function applyOutline(open) {
  ui.ws.classList.toggle('outline-closed', !open);
  ui.outline.inert = !open;
  ui.outlineBtn.setAttribute('aria-expanded', String(open));
}

/** Open or close the outline. Docked, the choice is remembered for this window size; floating, it is not. */
function setOutline(open) {
  if (open === outlineOpen()) return;
  const before = ui.stage.getBoundingClientRect().left;
  applyOutline(open);
  if (S.overlay) return;
  saveOutline({ [S.sizeClass]: open });
  // The desk takes its new place at once; the page slides there from where it was, so nothing reflows mid-animation.
  const dx = before - ui.stage.getBoundingClientRect().left;
  if (dx && !reducedMotion()) ui.stage.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.3, .8, .3, 1)' });
}

function toggleOutline() {
  const open = !outlineOpen();
  setOutline(open);
  if (!S.overlay) return;
  if (open) ($('.ol-item.active > .ol-row', ui.outline) || $('a', ui.outline))?.focus({ preventScroll: true });
  else ui.outlineBtn.focus({ preventScroll: true });
}

function closeOverlayOutline(focusTarget) {
  if (!S.overlay || !outlineOpen()) return false;
  setOutline(false);
  focusTarget?.focus({ preventScroll: true });
  return true;
}

/** Docked or floating, open or closed: decided from the room there is. Runs at start and when the room changes. */
function syncOutlineLayout() {
  const overlay = ui.ws.clientWidth < OVERLAY_BELOW;
  const cls = sizeClass();
  if (overlay === S.overlay && cls === S.sizeClass) return;
  S.overlay = overlay;
  S.sizeClass = cls;
  ui.ws.classList.add('snap'); // no slide for a change the reader did not ask for
  ui.ws.classList.toggle('outline-overlay', overlay);
  applyOutline(overlay ? false : outlinePrefs()[cls] ?? cls === 'wide');
  void ui.outline.offsetWidth; // take the new state in without a transition, then allow transitions again
  ui.ws.classList.remove('snap');
}

function initOutlineLayout() {
  const setWidth = (w) => {
    const v = Math.round(Math.max(OUTLINE_W.min, Math.min(OUTLINE_W.max, w)));
    ui.ws.style.setProperty('--outline-w', `${v}px`);
    ui.resizer.setAttribute('aria-valuenow', String(v));
    return v;
  };
  ui.resizer.setAttribute('aria-valuemin', String(OUTLINE_W.min));
  ui.resizer.setAttribute('aria-valuemax', String(OUTLINE_W.max));
  let width = setWidth(Number(outlinePrefs().width) || OUTLINE_W.normal);
  const commit = (w) => { width = setWidth(w); saveOutline({ width }); };

  ui.resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    ui.resizer.setPointerCapture(e.pointerId);
    ui.ws.classList.add('resizing');
    const left = ui.ws.getBoundingClientRect().left;
    const move = (ev) => { width = setWidth(ev.clientX - left); };
    const up = () => {
      ui.resizer.removeEventListener('pointermove', move);
      ui.ws.classList.remove('resizing');
      saveOutline({ width });
    };
    ui.resizer.addEventListener('pointermove', move);
    ui.resizer.addEventListener('pointerup', up, { once: true });
    ui.resizer.addEventListener('pointercancel', up, { once: true });
  });
  ui.resizer.addEventListener('dblclick', () => commit(OUTLINE_W.normal));
  ui.resizer.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (!step) return;
    e.preventDefault(); // the arrows resize here instead of turning the page
    commit(width + step);
  });

  syncOutlineLayout();
  new ResizeObserver(syncOutlineLayout).observe(ui.ws);
  window.addEventListener('resize', syncOutlineLayout);
  // Floating: picking a chapter or topic puts the outline away and hands the keyboard to the page.
  ui.outline.addEventListener('click', (e) => { if (e.target.closest('a[href]')) closeOverlayOutline(S.scroll); });
}

// ---------------------------------------------------------------- outline & tabs content
function ring(fr) {
  const r = 6.5, c = 2 * Math.PI * r;
  return `<svg class="ring" viewBox="0 0 16 16" role="img" aria-label="${Math.round(fr * 100)}% read"><circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-opacity=".2" stroke-width="2"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--ok)" stroke-width="2" stroke-dasharray="${c * fr} ${c}" transform="rotate(-90 8 8)" stroke-linecap="round"/></svg>`;
}
const readLabel = () => {
  const { done, total } = S.progress.counts(S.written);
  return total ? `${done} of ${total} topic${total === 1 ? '' : 's'} read` : '';
};
const progressBar = (fr) => h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Read', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(fr * 100)) }, h('i', { style: { width: `${fr * 100}%` } }));

function outlineSkeleton() {
  const bar = (w, hgt = 14) => h('div', { class: 'skeleton', style: { width: w, height: `${hgt}px` } });
  return h('div', { class: 'ol-skeleton', 'aria-hidden': 'true' }, bar('70%', 18), bar('55%', 10), bar('100%', 6), bar('82%'), bar('64%'), bar('76%'), bar('58%'));
}

function outlineTopics(c) {
  return h('ul', { class: 'ol-topics' }, c.topics.map((t) => {
    const cb = h('input', { type: 'checkbox', class: 'check', 'aria-label': `Mark “${t.title}” as read`, 'data-k': `cb:${c.id}/${t.id}` });
    cb.checked = S.progress.isTopicRead(c.id, t.id);
    cb.onchange = () => S.progress.setTopicRead(c, t.id, cb.checked);
    return h('li', { 'data-topic': t.id }, cb, h('a', { href: `#/${c.id}/${t.id}`, 'data-k': `#/${c.id}/${t.id}` }, t.title));
  }));
}

function outlineItem(c, cur) {
  const planned = isPlanned(c);
  const active = cur?.id === c.id;
  const li = h('li', { class: `ol-item${active ? ' active' : ''}${planned ? ' planned' : ''}` },
    h('a', { class: 'ol-row', href: `#/${c.id}`, 'data-k': `#/${c.id}`, 'aria-current': active ? 'page' : null, 'data-tip': planned && c.summary ? c.summary : null },
      h('span', { class: 'ol-num' }, String(pageNumber(c.id))),
      h('span', { class: 'ol-title' }, c.title),
      S.newIds.has(c.id) ? h('span', { class: 'ol-new' }, 'new') : null,
      planned ? h('span', { class: 'tag-planned' }, 'planned') : h('span', { class: 'ol-ring', html: ring(S.progress.chapterFraction(c)) })));
  if (active && c.topics?.length) li.append(outlineTopics(c));
  if (c.children?.length) li.append(h('ul', { class: 'ol-children' }, c.children.map((ch) => outlineItem(S.chapters.find((x) => x.id === ch.id), cur))));
  return li;
}

function renderOutline() {
  const cur = currentPage();
  const fr = S.progress.overall(S.written);
  const fixed = (type, href, glyph, label) => h('li', { class: `ol-item${cur?.type === type ? ' active' : ''}` },
    h('a', { class: 'ol-row', href, 'data-k': href, 'aria-current': cur?.type === type ? 'page' : null }, h('span', { class: 'ol-num' }, glyph), h('span', { class: 'ol-title' }, label)));
  // Re-rendering must not drop the keyboard's place (ticking a topic re-renders the list).
  const focusKey = ui.outline.contains(document.activeElement) ? document.activeElement.dataset.k : null;
  const n = S.chapters.length;
  ui.outline.replaceChildren(
    h('h2', {}, S.nb.meta.title),
    h('div', { class: 'meta' }, `${S.written.length} of ${n} chapter${n === 1 ? '' : 's'} written · ${S.nb.meta.scope === 'org' ? 'org-specific' : 'general'}`),
    progressBar(fr),
    h('div', { class: 'progress-label' }, readLabel() || 'Nothing to read yet'),
    h('ul', { class: 'ol-list' },
      fixed('contents', '#/', '✦', 'Contents'),
      S.nb.toc.chapters.map((c) => outlineItem(S.chapters.find((x) => x.id === c.id), cur)),
      fixed('references', '#/references', '§', 'References')));
  if (focusKey) $(`[data-k="${CSS.escape(focusKey)}"]`, ui.outline)?.focus({ preventScroll: true });
  markSpy();
}

/** Scroll-spy: the topic being read is marked in the outline. */
function markSpy() {
  for (const li of $$('.ol-topics li', ui.outline)) li.classList.toggle('spy', !!S.spy && li.dataset.topic === S.spy);
}

function topLevelOf(id) {
  const walk = (list, root) => {
    for (const c of list || []) {
      if (c.id === id) return root || c.id;
      const hit = walk(c.children, root || c.id);
      if (hit) return hit;
    }
    return null;
  };
  return walk(S.nb.toc.chapters, null);
}

function renderTabs() {
  const cur = currentPage();
  const curTop = cur?.chapter ? topLevelOf(cur.chapter.id) : null;
  const top = S.nb.toc.chapters.slice(0, 14);
  // --t: how far along the pair of cover colours this tab sits, so the edge shades from one to the other.
  const tab = (text, label, hash, { active, planned, t }) => h('button', {
    type: 'button', class: `tab${active ? ' active' : ''}${planned ? ' planned' : ''}`, style: { '--t': `${Math.round(t * 100)}%` }, ...tip(label),
    'aria-current': active ? 'page' : null, onclick: () => { location.hash = hash; },
  }, text);
  ui.tabs.replaceChildren(
    tab('✦', 'Contents', '#/', { active: cur?.type === 'contents', t: 0 }),
    ...top.map((c, i) => tab(String(pageNumber(c.id)), isPlanned(c) ? `${c.title} (planned)` : c.title, `#/${c.id}`,
      { active: curTop === c.id, planned: isPlanned(c), t: (i + 1) / (top.length + 1) })),
    tab('§', 'References', '#/references', { active: cur?.type === 'references', t: 1 }));
}

function composer(extra) {
  return createComposer({ notebook: NAME, modes: S.modes, agents: S.agents, defaultAgent: S.defaultAgent, onSent: () => S.activity.open(), ...extra }).el;
}

// ---------------------------------------------------------------- sheets
function makeSheet() {
  const page = h('div', { class: 'page' });
  // tabindex: the page takes the keyboard after a turn, so ↑ ↓ Space and Page Up/Down scroll it.
  const scroll = h('div', { class: 'sheet-scroll', tabindex: '-1' }, page);
  return { sheet: h('div', { class: 'sheet' }, scroll, h('div', { class: 'shade' })), scroll, page };
}

function fillSheet(s, content, i) {
  const next = i >= 0 ? S.pages[i + 1] : null; // i < 0: a skeleton or an error, with nowhere to turn to
  const dogear = next ? h('button', { type: 'button', class: 'dogear', ...tip(`Next page: ${pageLabel(next)}`, keyOf(KEYS.next)), onclick: () => step(1) }) : null;
  s.page.replaceChildren(...[content, dogear].filter(Boolean));
}

function skeletonPage() {
  const bar = (w, hgt = 14, gap = 14) => h('div', { class: 'skeleton', style: { width: w, height: `${hgt}px`, marginTop: `${gap}px` } });
  return h('div', { class: 'skeleton-page', role: 'status', 'aria-label': 'Loading the page' },
    bar('130px', 12, 0), bar('64%', 46, 16), bar('100%', 14, 36), bar('96%'), bar('90%'), bar('42%'),
    bar('100%', 132, 30), bar('95%', 14, 30), bar('99%'), bar('72%'));
}

/** Bottom of every page: read checkbox and page number, then previous / next with their keys. quiet: the page has
    another primary action, so "Next" is not one. */
function pageFooter(i, { markRead = null, quiet = false } = {}) {
  const prev = S.pages[i - 1], next = S.pages[i + 1];
  const planned = next?.type === 'chapter' && isPlanned(next.chapter);
  // A plain click turns the page; with a modifier it stays a link (a new tab or window).
  const turnTo = (d) => (e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); step(d); };
  const pager = i > 0 ? h('span', { class: 'pager' }, `Page ${i} of ${S.pages.length - 1}`) : null;
  return h('footer', { class: 'page-foot' },
    markRead || pager ? h('div', { class: 'foot-status' }, markRead || h('span'), pager) : null,
    h('nav', { class: 'foot-nav', 'aria-label': 'Previous and next page' },
      prev ? h('a', { class: 'pill foot-prev', href: `#/${prev.id}`, onclick: turnTo(-1), 'aria-label': `Previous page: ${pageLabel(prev)}` },
        h('span', { class: 'ic', html: icon('back', 14) }), h('span', { class: 'lbl' }, h('span', { class: 'ttl' }, pageLabel(prev))), h('kbd', {}, keyOf(KEYS.prev))) : null,
      next ? h('a', { class: `pill foot-next${quiet ? '' : ' primary'}`, href: `#/${next.id}`, onclick: turnTo(1), 'aria-label': `Next page: ${pageLabel(next)}${planned ? ' (planned)' : ''}` },
        h('span', { class: 'lbl' }, h('span', { class: 'pre' }, 'Next:'), h('span', { class: 'ttl' }, pageLabel(next)), planned ? h('span', { class: 'post' }, '· planned') : null),
        h('kbd', {}, keyOf(KEYS.next)), h('span', { class: 'ic', html: icon('next', 14) })) : null));
}

// ---------------------------------------------------------------- contents & references pages
function contentsList() {
  const top = S.nb.toc.chapters;
  // "Coming up" heads the planned tail of the plan (the usual shape: written chapters first, then the rest).
  let tail = top.length;
  while (tail > 0 && isPlanned(top[tail - 1])) tail -= 1;
  const row = (c) => {
    const planned = isPlanned(c);
    const written = planned ? null : S.chapters.find((x) => x.id === c.id);
    return h('li', { class: planned ? 'planned' : '' },
      h('a', { class: 'row', href: `#/${c.id}` },
        h('span', { class: 'n' }, String(pageNumber(c.id))),
        h('span', { class: 't' }, c.title, c.summary ? h('span', { class: 's' }, c.summary) : null),
        S.newIds.has(c.id) ? h('span', { class: 'ol-new' }, 'new') : null,
        !planned && written?.words ? h('span', { class: 'min' }, `${minutes(written)} min`) : null,
        planned ? h('span', { class: 'tag-planned' }, 'planned') : h('span', { class: 'ol-ring', html: ring(S.progress.chapterFraction(written)) })),
      c.children?.length ? h('ul', { class: 'contents' }, c.children.map(row)) : null);
  };
  const comingUp = tail < top.length ? h('li', { class: 'contents-label' }, h('span', {}, 'Coming up'), h('span', { class: 'why' }, 'written one at a time, when you ask')) : null;
  return h('ul', { class: 'contents' }, top.slice(0, tail).map(row), comingUp, top.slice(tail).map(row));
}

/** The contents page's one primary action: start with the first chapter, or go back to the one being read. */
function startButton() {
  if (!S.written.length) return null;
  const last = loadReading();
  const chapter = S.written.find((c) => c.id === last?.id);
  const target = chapter || S.written[0];
  const onclick = () => {
    if (chapter && last.top > 0) S.restore = { idx: pageNumber(chapter.id), top: last.top };
    go(pageNumber(target.id));
  };
  return h('div', { class: 'cover-start' },
    h('button', { type: 'button', class: 'pill primary', onclick },
      h('span', { class: 'lbl' }, chapter ? `Continue: ${chapter.title}` : 'Start reading'), h('span', { class: 'ic', html: icon('next', 15) })));
}

function contentsPage() {
  const { meta } = S.nb;
  const n = S.chapters.length;
  const label = readLabel();
  return h('div', { class: 'contents-page' },
    h('div', { class: 'page-head' }, h('span', { class: 'page-kicker' }, 'The Hitchhiker’s Guide to')),
    h('h1', { class: 'cover-title' }, meta.title),
    meta.description ? h('p', { class: 'cover-desc' }, meta.description) : null,
    h('div', { class: 'cover-meta' },
      h('span', { class: `scope ${meta.scope}` }, meta.scope === 'org' ? 'org-specific' : 'general'),
      n ? h('span', {}, `${S.written.length} of ${n} chapter${n === 1 ? '' : 's'} written`) : null),
    label ? h('div', { class: 'cover-progress' }, progressBar(S.progress.overall(S.written)), h('span', { class: 'progress-label' }, label)) : null,
    startButton(),
    n ? contentsList() : h('div', { class: 'empty-page' },
      h('div', { class: 'big' }, 'Fresh notebook. Don’t panic.'),
      h('p', { class: 'why' }, 'Tell the agent what you want to learn and it will write the first chapter.')),
    composer({ mode: 'new-chapter', title: n ? 'What next?' : 'What do you want to learn?' }),
    pageFooter(0, { quiet: S.written.length > 0 }));
}

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function referenceItem(r) {
  const titleOf = (id) => S.chapters.find((c) => c.id === id)?.title || id;
  const host = r.url ? hostOf(r.url) : '';
  return h('li', { id: `ref-${r.id}`, class: 'ref' },
    h('span', { class: 'rn' }, `${S.refIndex.get(r.id)?.n}.`),
    h('div', { class: 'rb' },
      h('div', { class: 'rt' },
        r.url ? h('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, r.title) : h('strong', {}, r.title),
        r.source ? h('span', { class: 'src' }, r.source) : null),
      host ? h('span', { class: 'host' }, host) : null,
      r.note ? h('span', { class: 'note' }, r.note) : null,
      r.chapters?.length ? h('span', { class: 'used' }, 'Used in ', r.chapters.flatMap((id, i) => [i ? ', ' : '', h('a', { href: `#/${id}` }, titleOf(id))])) : null));
}

function referencesPage() {
  const cats = (S.nb.references.categories || []).filter((c) => c.items?.length);
  const total = cats.reduce((sum, c) => sum + c.items.length, 0);
  const sections = cats.map((cat) => h('section', { class: 'refs-cat' },
    h('h2', {}, cat.title, h('span', { class: 'count' }, String(cat.items.length))),
    h('ol', {}, cat.items.map(referenceItem))));
  const none = h('p', { class: 'refs-none', hidden: true }, 'No reference matches.');
  const filter = total > 8 ? h('input', { class: 'table-filter refs-filter', type: 'search', placeholder: `Filter ${total} references…`, 'aria-label': 'Filter references' }) : null;
  filter?.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    let shown = 0;
    for (const sec of sections) {
      let inSec = 0;
      for (const li of $$('li.ref', sec)) {
        const hit = !q || li.textContent.toLowerCase().includes(q);
        li.hidden = !hit;
        if (hit) inSec += 1;
      }
      sec.hidden = !inSec;
      shown += inSec;
    }
    none.hidden = shown > 0;
  });
  return h('div', { class: 'references-page' },
    h('div', { class: 'page-head' }, h('span', { class: 'page-kicker' }, 'Sources')),
    h('h1', { class: 'cover-title small' }, 'References'),
    total ? h('p', { class: 'cover-desc' }, `${total} source${total === 1 ? '' : 's'} cited in this notebook. Numbers match the citations in the chapters.`)
      : h('p', { class: 'cover-desc' }, 'No references yet. Sources appear here as chapters cite them.'),
    filter, sections, none,
    pageFooter(S.pages.length - 1));
}

// ---------------------------------------------------------------- chapter pages
/** Fetch, render and hydrate a chapter's markdown into a fresh .md element (off the page, so nothing flashes). */
async function chapterBody(chapter) {
  const res = await fetch(new URL(`${chapter.file}?t=${Date.now()}`, BASE));
  const md = res.ok ? await res.text() : `# ${chapter.title}\n\n> [!WARNING]\n> Chapter file \`${chapter.file}\` is missing.`;
  const mdEl = h('div', { class: 'md' });
  mdEl.pageState = {}; // runtime state shared by the page's runnable blocks (Python globals, SQL database, JS realm)
  mdEl.innerHTML = renderMarkdown(md);
  const title = $(':scope > h1', mdEl);
  if (title) title.after(chapterMeta(chapter)); else mdEl.prepend(chapterMeta(chapter));
  decorateTopics(mdEl, chapter);
  await hydrate(mdEl, ctx(chapter, mdEl.pageState));
  return mdEl;
}
/** Free what a page's runnable blocks left outside the page (the hidden JS realm iframe). */
const disposeBodies = (root) => { for (const el of $$('.md', root)) el.pageState?.jsFrame?.remove(); };

function decorateTopics(mdEl, chapter) {
  $$(':scope > h2', mdEl).forEach((el, i) => {
    const t = chapter.topics?.[i] || { id: slugify(el.textContent), title: el.textContent };
    el.id = t.id;
    const cb = h('input', { type: 'checkbox', class: 'check', 'aria-label': `Mark “${t.title}” as read` });
    cb.checked = S.progress.isTopicRead(chapter.id, t.id);
    el.classList.toggle('is-read', cb.checked);
    cb.onchange = () => S.progress.setTopicRead(chapter, t.id, cb.checked);
    const ask = h('button', { type: 'button', class: 'topic-ask', ...tip('Ask about this topic'), html: icon('pen', 16) });
    ask.onclick = () => openFloatingComposer(ask, { notebook: NAME, chapter, topic: t, modes: S.modes, agents: S.agents, defaultAgent: S.defaultAgent, mode: 'add-topic', onSent: () => S.activity.open() });
    el.prepend(h('span', { class: 'topic-ctl' }, cb, ask));
  });
}

const pageHead = (page) => h('div', { class: 'page-head' }, h('span', { class: 'page-num' }, `${page.n}.`), h('span', { class: 'page-kicker' }, S.nb.meta.title));

/** "Chapter 2 of 7 · 6 min read · 4 topics" */
function chapterMeta(chapter) {
  const topics = chapter.topics?.length || 0;
  return h('p', { class: 'chapter-meta' }, [
    `Chapter ${pageNumber(chapter.id)} of ${S.chapters.length}`,
    isPlanned(chapter) ? 'planned' : chapter.words ? `${minutes(chapter)} min read` : '',
    topics ? `${topics} topic${topics === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' · '));
}

function plannedPage(page, i) {
  const { chapter } = page;
  const content = h('div', { class: 'planned-page' },
    pageHead(page),
    h('div', { class: 'md' }, h('h1', {}, chapter.title), chapterMeta(chapter)),
    chapter.summary ? h('div', { class: 'plan-what' }, h('div', { class: 'plan-label' }, 'What this chapter will cover'), h('p', { class: 'cover-desc' }, chapter.summary)) : null,
    h('p', { class: 'plan-note' }, 'Not written yet. Ask for it below, and say what you want it to focus on.'),
    composer({ chapter, mode: 'new-chapter', allowedModes: ['new-chapter', 'answer'], title: 'Write this chapter', message: `Write the planned chapter "${chapter.title}".` }),
    pageFooter(i, { quiet: true }));
  content.dataset.chapter = chapter.id;
  return content;
}

async function chapterPage(page, i) {
  const { chapter } = page;
  if (isPlanned(chapter)) return plannedPage(page, i);
  const readCb = h('input', { type: 'checkbox', class: 'check' });
  readCb.checked = S.progress.isChapterRead(chapter);
  readCb.onchange = () => S.progress.setChapterRead(chapter, readCb.checked);
  const content = h('div', { class: 'chapter-page' },
    pageHead(page),
    await chapterBody(chapter),
    pageFooter(i, { markRead: h('label', { class: 'mark-read' }, readCb, 'I’ve read this page') }),
    composer({ chapter, mode: 'new-chapter' }));
  content.dataset.chapter = chapter.id;
  return content;
}

async function buildContent(i) {
  const page = S.pages[i];
  if (page.type === 'contents') return contentsPage();
  if (page.type === 'references') return referencesPage();
  return chapterPage(page, i);
}

function errorContent(err) {
  return h('div', { class: 'empty-page error-page', role: 'alert' },
    h('div', { class: 'big' }, 'This page didn’t load.'),
    h('p', { class: 'why' }, err?.message || String(err)),
    h('div', { class: 'error-actions' }, h('button', { class: 'pill primary', type: 'button', onclick: () => { S.shown = -1; route(); } }, 'Try again')));
}

// ---------------------------------------------------------------- reading position: progress bar, scroll-spy, place
/** Top of `el` inside `ancestor` in layout pixels (unaffected by a page turn's transform). */
function offsetWithin(el, ancestor) {
  let top = 0;
  for (let n = el; n && n !== ancestor; n = n.offsetParent) top += n.offsetTop;
  return top;
}

function updateReadingPosition() {
  const sc = S.scroll;
  if (!sc) return;
  const max = sc.scrollHeight - sc.clientHeight;
  ui.readbar.classList.toggle('idle', max < 40 || S.loading);
  ui.readbar.firstChild.style.transform = `scaleX(${max > 0 ? Math.min(1, sc.scrollTop / max) : 0})`;
  const heads = $$('.chapter-page > .md > h2', S.pageEl);
  let spy = '';
  const line = sc.scrollTop + Math.min(160, sc.clientHeight * 0.3);
  for (const el of heads) {
    if (offsetWithin(el, S.pageEl) > line) break;
    spy = el.id;
  }
  if (heads.length && max > 0 && max - sc.scrollTop < 4) spy = heads.at(-1).id; // at the end: the last topic, however short
  if (spy === S.spy) return;
  S.spy = spy;
  markSpy();
}

// h2g2:reading:<name> = { id, top }: the last written chapter read, for "Continue" on the contents page. The place above
// it (h2g2:place) is the last page of any kind, so opening the contents replaces it.
const READING_KEY = `h2g2:reading:${NAME}`;
function loadReading() {
  try {
    const v = JSON.parse(localStorage.getItem(READING_KEY));
    return typeof v?.id === 'string' ? { id: v.id, top: Number(v.top) || 0 } : null;
  } catch { return null; }
}
function saveReading(page, top) {
  if (page.type !== 'chapter' || isPlanned(page.chapter)) return;
  try { localStorage.setItem(READING_KEY, JSON.stringify({ id: page.id, top: Math.round(top) })); } catch { /* storage off */ }
}

let scrollFrame = 0;
let placeTimer = 0;
function rememberPlace() {
  clearTimeout(placeTimer);
  const page = S.pages[S.shown];
  if (!page || S.loading || S.restore) return;
  savePlace(NAME, { hash: `#/${page.id}`, top: S.scroll.scrollTop });
  saveReading(page, S.scroll.scrollTop);
}
function onSheetScroll() {
  if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; updateReadingPosition(); });
  clearTimeout(placeTimer);
  placeTimer = setTimeout(rememberPlace, 300);
}

// Figures take their final height a moment after a page is shown (they are built off the page). While that
// settles, keep the reader at the place we put them, unless they start scrolling themselves.
let releaseHold = null;
function holdScroll(getTop) {
  releaseHold?.();
  const sc = S.scroll;
  const apply = () => { sc.scrollTop = getTop(); };
  const ro = new ResizeObserver(apply);
  const events = ['wheel', 'pointerdown', 'keydown', 'touchstart'];
  const stop = () => {
    ro.disconnect();
    clearTimeout(timer);
    for (const ev of events) sc.removeEventListener(ev, stop);
    if (releaseHold === stop) releaseHold = null;
  };
  const timer = setTimeout(stop, 1500);
  for (const ev of events) sc.addEventListener(ev, stop, { passive: true });
  releaseHold = stop;
  ro.observe(S.pageEl);
  apply();
}

function flash(el) {
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
}

/** Put the shown page where the address says: a topic or reference, the remembered place, or the top. */
function settle(sub, { fresh }) {
  const restore = S.restore;
  S.restore = null;
  const page = S.pages[S.shown];
  const target = sub ? S.pageEl.querySelector(page.type === 'references' ? `#ref-${CSS.escape(sub)}` : `#${CSS.escape(sub)}`) : null;
  if (target) {
    const top = () => Math.max(0, offsetWithin(target, S.pageEl) - 24);
    if (fresh || reducedMotion()) holdScroll(top); else { releaseHold?.(); S.scroll.scrollTo({ top: top(), behavior: 'smooth' }); }
    flash(target);
  } else if (restore?.idx === S.shown) {
    holdScroll(() => restore.top);
  } else {
    releaseHold?.();
    S.scroll.scrollTop = 0;
  }
  updateReadingPosition();
}

// ---------------------------------------------------------------- navigation
function parseHash() {
  const [id = '', sub = ''] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  const idx = Math.max(0, S.pages.findIndex((p) => p.id === id));
  return { idx, sub };
}

function go(i) {
  const p = S.pages[i];
  if (p) location.hash = `#/${p.id}`;
}

/** Turn to the next (1) or previous (-1) page: the one move that flips the sheet. Everything else is a jump. */
function step(d) {
  const i = parseHash().idx + d; // from the page asked for last, which a burst of presses may not have reached yet
  if (!S.pages[i]) return;
  S.stepTo = i;
  go(i);
}

/** The reader asked for page idx: the chrome follows at once, whatever the page itself still has to load. */
function setCurrent(idx) {
  S.index = idx;
  const page = S.pages[idx];
  if (S.newIds.delete(page.id)) sessionStorage.setItem(`h2g2:new:${NAME}`, JSON.stringify([...S.newIds]));
  renderOutline();
  renderTabs();
  updateTitle();
  S.activity?.pageChanged();
  $('.ol-item.active > .ol-row', ui.outline)?.scrollIntoView({ block: 'nearest' });
  const hash = `#/${page.id}`;
  touchRecent(NAME, hash);
  const top = S.restore?.idx === idx ? S.restore.top : 0;
  savePlace(NAME, { hash, top });
  saveReading(page, top);
}

function showSheet(s, idx, dir) {
  const old = S.sheet;
  const active = document.activeElement;
  const takeFocus = !active || active === document.body || old?.contains(active) || ui.tabs.contains(active);
  Object.assign(S, { sheet: s.sheet, scroll: s.scroll, pageEl: s.page, shown: idx, spy: '' });
  s.scroll.addEventListener('scroll', onSheetScroll, { passive: true });
  releaseHold?.();
  turn(ui.stage, old, s.sheet, dir).then(() => { if (old) disposeBodies(old); });
  if (takeFocus) s.scroll.focus({ preventScroll: true });
}

let navToken = 0;
async function route() {
  const { idx, sub } = parseHash();
  const token = ++navToken;
  const dir = S.stepTo === idx && S.shown >= 0 ? Math.sign(idx - S.shown) : 0;
  S.stepTo = -1;
  if (idx !== S.index) { rememberPlace(); setCurrent(idx); }
  if (idx === S.shown) {
    if (!S.loading) settle(sub, { fresh: false }); // while loading, the fill below settles it
    return;
  }
  const pending = buildContent(idx).catch(errorContent);
  const ready = await Promise.race([pending, sleep(SKELETON_AFTER_MS)]);
  if (token !== navToken) return; // the reader moved on; this page is not shown
  const s = makeSheet();
  fillSheet(s, ready || skeletonPage(), ready ? idx : -1);
  S.loading = !ready;
  showSheet(s, idx, dir);
  if (!ready) {
    const content = await pending;
    if (S.sheet !== s.sheet) return;
    fillSheet(s, content, idx);
    S.loading = false;
  }
  const now = parseHash();
  settle(now.idx === idx ? now.sub : '', { fresh: true });
  S.finder.refresh();
}

/** Replace the shown page's content in place (live refresh, theme change), keeping the scroll position. */
async function rerenderCurrent() {
  const page = currentPage();
  if (!page || S.shown !== S.index || S.loading) return; // a turn is under way; it builds from fresh data anyway
  const sheet = S.sheet;
  const oldMd = $('.chapter-page > .md', S.pageEl);
  const sameChapter = oldMd && page.type === 'chapter' && !isPlanned(page.chapter) && $('.chapter-page', S.pageEl)?.dataset.chapter === page.id;
  if (sameChapter) {
    // Only the body: the sticky note below keeps whatever the reader is typing in it.
    const mdEl = await chapterBody(page.chapter).catch((err) => { toast(`Reload failed: ${err.message}`, { kind: 'error' }); return null; });
    if (!mdEl || S.sheet !== sheet || !oldMd.isConnected) return;
    const top = S.scroll.scrollTop;
    oldMd.pageState?.jsFrame?.remove();
    oldMd.replaceWith(mdEl);
    const all = $('.mark-read .check', S.pageEl);
    if (all) {
      // The chapter's topic list may have changed: the page's checkbox must tick the topics there are now.
      all.checked = S.progress.isChapterRead(page.chapter);
      all.onchange = () => S.progress.setChapterRead(page.chapter, all.checked);
    }
    holdScroll(() => top);
  } else {
    const content = await buildContent(S.index).catch(errorContent);
    if (S.sheet !== sheet) return;
    const top = S.scroll.scrollTop;
    keepComposer(S.pageEl, content);
    disposeBodies(S.pageEl);
    fillSheet({ page: S.pageEl }, content, S.index);
    S.scroll.scrollTop = top;
  }
  updateReadingPosition();
  S.finder.refresh();
}

/** A half-written ask survives a refresh of the page around it (same kind of page: its sticky note asks the same thing). */
function keepComposer(oldRoot, newRoot) {
  if (oldRoot.firstElementChild?.className !== newRoot.className) return;
  const old = $('.sticky:not(.floating)', oldRoot), fresh = $('.sticky:not(.floating)', newRoot);
  const text = old && $('textarea', old);
  if (!old || !fresh || !text || (!text.value.trim() && document.activeElement !== text)) return;
  const focused = document.activeElement === text;
  fresh.replaceWith(old);
  if (focused) requestAnimationFrame(() => text.focus({ preventScroll: true }));
}

// ---------------------------------------------------------------- live updates
async function onNotebookChanged(files) {
  const beforeIds = new Set(S.chapters.map((c) => c.id));
  const curId = currentPage()?.id;
  const shownId = S.pages[S.shown]?.id;
  try { await load(); } catch (err) { return toast(`Reload failed: ${err.message}`, { kind: 'error' }); }
  const added = S.chapters.filter((c) => !beforeIds.has(c.id));
  for (const c of added) S.newIds.add(c.id);
  sessionStorage.setItem(`h2g2:new:${NAME}`, JSON.stringify([...S.newIds]));
  S.index = S.pages.findIndex((p) => p.id === curId);
  S.shown = S.shown < 0 ? -1 : S.pages.findIndex((p) => p.id === shownId);
  if (S.index < 0) {
    // The page being read is gone (a planned chapter was dropped or renamed): back to the contents.
    S.shown = -1;
    if (location.hash.replace(/^#\/?/, '')) location.hash = '#/'; else route();
    return;
  }
  const page = currentPage();
  const touched = page.type !== 'chapter' || files.some((f) => f === page.chapter.file || f.endsWith('.json') || f.startsWith('assets/'));
  if (touched) await rerenderCurrent();
  renderOutline();
  renderTabs();
  updateTitle();
  for (const c of added) toast(`New chapter: ${c.title}`, { action: 'Open', onAction: () => { location.hash = `#/${c.id}`; }, timeout: 9000 });
  if (!added.length && touched && page.type === 'chapter') toast('Page updated');
}

/** One standing toast, however many framework files change. */
let frameworkToast = null;
function onFrameworkChanged() {
  if (frameworkToast?.isConnected) return;
  frameworkToast = toast('The framework was updated', { action: 'Reload', onAction: () => location.reload(), timeout: 0 });
}

function onProgressChanged() {
  renderOutline();
  const page = S.pages[S.shown];
  if (page?.type === 'contents') { rerenderCurrent(); return; }
  if (page?.type !== 'chapter') return;
  for (const el of $$('.chapter-page > .md > h2', S.pageEl)) {
    const read = S.progress.isTopicRead(page.chapter.id, el.id);
    el.classList.toggle('is-read', read);
    const cb = $('.topic-ctl .check', el);
    if (cb) cb.checked = read;
  }
  const all = $('.mark-read .check', S.pageEl);
  if (all) all.checked = S.progress.isChapterRead(page.chapter);
}

// ---------------------------------------------------------------- commands & keys
function focusAsk() {
  const form = $('.sticky:not(.floating)', S.pageEl);
  const text = form && $('textarea', form);
  if (!text) { S.activity?.open(); return; }
  S.scroll.scrollTo({ top: Math.max(0, offsetWithin(form, S.pageEl) - 80), behavior: reducedMotion() ? 'auto' : 'smooth' });
  text.focus({ preventScroll: true });
}

function toggleRead() {
  const chapter = currentChapter();
  if (!chapter) return;
  const read = !S.progress.isChapterRead(chapter);
  S.progress.setChapterRead(chapter, read);
  toast(read ? 'Marked as read' : 'Marked as unread', { timeout: 1800 });
}

function registerReaderCommands() {
  const loaded = () => !!S.nb && S.index >= 0;
  // ⌘↑ belongs to the text field while the reader is typing in one.
  const typing = () => !!document.activeElement?.closest?.('input, textarea, select, [contenteditable]');
  registerCommands([
    { id: 'toggle-outline', title: 'Toggle outline', group: 'View', icon: 'sidebar', shortcut: KEYS.outline, keywords: 'sidebar chapters topics', when: loaded, run: toggleOutline },
    { id: 'view-options', title: 'Reading options…', group: 'View', icon: 'text-size', keywords: 'text size font theme dark light appearance', run: readingOptions },
    { id: 'text-larger', title: 'Text size: larger', group: 'Appearance', icon: 'text-size', keywords: 'font bigger zoom', when: () => prefs.textSize !== 'xl', run: () => stepTextSize(1) },
    { id: 'text-smaller', title: 'Text size: smaller', group: 'Appearance', icon: 'text-size', keywords: 'font zoom', when: () => prefs.textSize !== 's', run: () => stepTextSize(-1) },
    // In a browser a second ⌘F, with our field focused, falls through to the browser's own find.
    { id: 'find', title: 'Find in page', group: 'Edit', icon: 'search', shortcut: KEYS.find, keywords: 'search', when: () => loaded() && (isDesktop || !S.finder.hasFocus), run: () => S.finder.open() },
    { id: 'find-next', title: 'Find next', group: 'Edit', shortcut: 'mod+g', hidden: true, when: () => S.finder?.isOpen, run: () => S.finder.step(1) },
    { id: 'find-previous', title: 'Find previous', group: 'Edit', shortcut: 'mod+shift+g', hidden: true, when: () => S.finder?.isOpen, run: () => S.finder.step(-1) },
    { id: 'prev-page', title: 'Previous page', group: 'Go', icon: 'back', shortcut: KEYS.prev, when: () => loaded() && S.index > 0, run: () => step(-1) },
    { id: 'next-page', title: 'Next page', group: 'Go', icon: 'next', shortcut: KEYS.next, when: () => loaded() && S.index < S.pages.length - 1, run: () => step(1) },
    { id: 'go-contents', title: 'Go to Contents', group: 'Go', icon: 'list', keywords: 'toc chapters start', when: () => loaded() && S.index !== 0, run: () => go(0) },
    { id: 'go-references', title: 'Go to References', group: 'Go', icon: 'link', keywords: 'sources citations', when: () => loaded() && S.index !== S.pages.length - 1, run: () => go(S.pages.length - 1) },
    { id: 'scroll-top', title: 'Scroll to the top of the page', group: 'Go', icon: 'arrow-up', shortcut: 'mod+arrowup', when: () => loaded() && !typing(), run: () => S.scroll.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' }) },
    { id: 'mark-read', title: 'Mark this page read or unread', group: 'Notebook', icon: 'check-circle', shortcut: 'm', keywords: 'done progress', when: () => loaded() && !!currentChapter(), run: toggleRead },
    { id: 'ask', title: 'Ask the agent about this page', group: 'Notebook', icon: 'message', shortcut: '/', keywords: 'question chapter topic write', when: loaded, run: focusAsk },
    { id: 'free-book', title: 'Lesson from a free book…', group: 'Notebook', icon: 'book', keywords: 'cmux', when: loaded, run: freeBook },
  ]);
}

function onEscape(e) {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if ($('dialog[open], .figure.fullscreen, .sticky.floating')) return; // they close themselves
  if (closeOverlayOutline(ui.outlineBtn)) e.preventDefault();
  else if (S.finder.isOpen) { S.finder.close(); e.preventDefault(); }
}

// ---------------------------------------------------------------- boot
function bootError(err) {
  const missing = /^No notebook/i.test(err.message);
  document.title = 'Notebook not found · H2G2';
  ui.nbName.textContent = NAME;
  applyOutline(false);
  ui.ws.classList.add('no-outline');
  ui.outlineBtn.disabled = true;
  fillSheet({ page: S.pageEl }, h('div', { class: 'empty-page error-page', role: 'alert' },
    h('div', { class: 'big' }, 'Don’t panic.'),
    h('h1', {}, missing ? 'This notebook isn’t in your library' : 'This notebook couldn’t be opened'),
    h('p', { class: 'why' }, missing ? `There is no notebook called “${NAME}”. It may have been renamed, moved or deleted.` : err.message),
    h('div', { class: 'error-actions' },
      h('a', { class: 'pill primary', href: '/' }, h('span', { class: 'ic', html: icon('back', 14) }), 'Back to the Library'),
      h('button', { class: 'pill', type: 'button', onclick: () => location.reload() }, 'Try again'))), -1);
  $('.error-actions a', S.pageEl)?.focus();
}

function start() {
  ui.ws.classList.remove('no-outline');
  ui.bookBtn.disabled = false;
  ui.agentBtn.disabled = false;
  S.activity = new Activity({
    notebook: NAME, agents: S.agents, modes: S.modes, defaultAgent: S.defaultAgent,
    currentChapter: () => (currentPage()?.type === 'chapter' ? currentPage().chapter : null),
    onNotebookChanged,
    onFrameworkChanged,
    onBusy: (busy) => {
      ui.agentBtn.classList.toggle('on', busy);
      ui.agentBtn.setAttribute('aria-busy', String(busy));
      ui.agentBtn.innerHTML = `${busy ? '<span class="spinner"></span>' : icon('agent')}<span>Agent</span>`;
    },
  });
  S.progress.addEventListener('change', onProgressChanged);

  // Wheel over the desk scrolls the page; swipes turn pages (the arrow keys are commands).
  ui.desk.addEventListener('wheel', (e) => {
    if (!S.scroll || S.sheet.contains(e.target) || e.ctrlKey) return;
    releaseHold?.();
    S.scroll.scrollBy({ top: e.deltaY });
  }, { passive: true });
  onSwipe(ui.desk, step);
  document.addEventListener('keydown', onEscape);
  window.addEventListener('hashchange', route);
  window.addEventListener('pagehide', rememberPlace);
  document.addEventListener('visibilitychange', () => { if (document.hidden) rememberPlace(); });

  // Diagrams and visualizations are drawn for a theme: redraw them when it changes.
  const redrawFigures = () => { if (currentChapter()) rerenderCurrent(); };
  onPrefsChange(({ name }) => {
    if (name === 'theme') redrawFigures();
    else if (name === 'textSize') requestAnimationFrame(updateReadingPosition);
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (prefs.theme === 'auto') redrawFigures(); });

  // Come back to where the reader was: the last page when no page was asked for, and the scroll position on it.
  const place = loadPlace(NAME);
  if (place && location.hash.length < 2) history.replaceState(null, '', place.hash); // '#/' is a request for the contents
  const { idx, sub } = parseHash();
  if (place && !sub && place.top > 0 && place.hash === `#/${S.pages[idx].id}`) S.restore = { idx, top: place.top };
  route();
}

async function boot() {
  if (!NAME) { location.replace('/'); return; }
  buildShell();
  registerReaderCommands();
  try {
    const [, agents, modes, settings] = await Promise.all([load(), api.agents(), api.modes(), api.settings()]);
    S.agents = agents.agents;
    S.modes = modes;
    S.defaultAgent = settings.defaultAgent;
  } catch (err) {
    console.warn('[h2g2] notebook', err.message); // an expected state (a stale link), shown on the page
    bootError(err);
    commandsReady();
    return;
  }
  start();
  commandsReady();
}

boot();
