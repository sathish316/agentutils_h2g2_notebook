// Find in page (⌘F). The desktop app has no browser find bar, so the reader brings its own.
// Matches are painted with the CSS Custom Highlight API: ranges over the existing text nodes, no DOM rewriting, so
// primitives, read-state and event handlers on the page are untouched. Styles: ::highlight(h2g2-find*) in notebook.css.
import { h, icon } from '../util.js';
import { shortcutLabel } from '../commands.js';

const HL = 'h2g2-find';
const HL_CURRENT = 'h2g2-find-current';
const MAX_MATCHES = 2000;
// Text that is not on the page as far as a reader is concerned: form fields, raw fence source, our own chrome.
const SKIP = 'textarea, input, select, script, style, .prim-src, .findbar, .zp-hint, .skeleton-page';
const BLOCK_BREAK = '\u0000'; // sits between blocks in the searched text, so a match never runs across two paragraphs

const highlights = () => (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function' ? CSS.highlights : null);

/** Visible text nodes under root, in document order. Collapsed <details>, hidden figures and the like are left out. */
function textNodes(root) {
  const shown = new Map();
  const isShown = (el) => {
    if (!shown.has(el)) shown.set(el, !el.closest(SKIP) && (el.checkVisibility?.({ visibilityProperty: true }) ?? true));
    return shown.get(el);
  };
  const out = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.data && n.parentElement && isShown(n.parentElement)) out.push(n);
  }
  return out;
}

/** The nearest ancestor that starts a new line (anything that is not inline). */
function blockOf(el, cache) {
  if (cache.has(el)) return cache.get(el);
  let b = el;
  while (b.parentElement && /^(inline|contents)$/.test(getComputedStyle(b).display)) b = b.parentElement;
  cache.set(el, b);
  return b;
}

/** One string for the whole page plus where each text node starts in it. */
function haystack(root) {
  const blocks = new Map();
  const spans = [];
  let text = '';
  let last = null;
  for (const node of textNodes(root)) {
    const block = blockOf(node.parentElement, blocks);
    if (last && block !== last) text += BLOCK_BREAK;
    last = block;
    spans.push({ node, start: text.length });
    text += node.data;
  }
  return { text, spans };
}

/** Index of the span that holds character `pos`. */
function spanAt(spans, pos) {
  let lo = 0, hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid].start <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function findRanges(root, query) {
  const needle = query.trim();
  if (!needle) return [];
  // Any run of white space in the query matches any run on the page (markdown wraps lines inside a paragraph).
  const pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(pattern, 'gi');
  const { text, spans } = haystack(root);
  const ranges = [];
  for (let m = re.exec(text); m && ranges.length < MAX_MATCHES; m = re.exec(text)) {
    if (!m[0]) { re.lastIndex += 1; continue; }
    const a = spans[spanAt(spans, m.index)];
    const b = spans[spanAt(spans, m.index + m[0].length - 1)];
    const range = document.createRange();
    range.setStart(a.node, m.index - a.start);
    range.setEnd(b.node, m.index + m[0].length - b.start);
    ranges.push(range);
  }
  return ranges;
}

/**
 * The find field and its matches. opts: { host (element the field sits in), root() (element to search),
 * scroller() (the page's scroll container) }. root and scroller are functions because the page changes.
 */
export class Finder {
  constructor({ host, root, scroller }) {
    Object.assign(this, { host, root, scroller });
    this.ranges = [];
    this.index = -1;
    this.isOpen = false;
  }

  #build() {
    const btn = (name, label, key, onclick) => h('button', { type: 'button', class: 'find-btn', 'aria-label': label, 'data-tip': label, 'data-tip-key': key, onclick, html: icon(name, 16) });
    this.input = h('input', { type: 'text', class: 'find-input', placeholder: 'Find in page', 'aria-label': 'Find in page', spellcheck: 'false', autocomplete: 'off' });
    this.count = h('span', { class: 'find-count', role: 'status', 'aria-live': 'polite' });
    this.prevBtn = btn('chevron-up', 'Previous match', shortcutLabel('shift+enter'), () => this.step(-1));
    this.nextBtn = btn('chevron-down', 'Next match', shortcutLabel('enter'), () => this.step(1));
    this.el = h('div', { class: 'findbar', role: 'search' },
      h('span', { class: 'find-icon', html: icon('search', 15) }),
      this.input, this.count, this.prevBtn, this.nextBtn,
      btn('close', 'Close', shortcutLabel('escape'), () => this.close()));
    let timer = 0;
    this.input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.#search({ reveal: true }), 70);
    });
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.step(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
  }

  get hasFocus() { return !!this.el?.contains(document.activeElement); }

  open() {
    if (!this.el) this.#build();
    if (!this.isOpen) {
      this.isOpen = true;
      this.host.append(this.el);
      // Start from the reader's selection, as browsers do.
      const picked = String(getSelection?.() || '').trim();
      if (picked && picked.length < 80 && !picked.includes('\n')) this.input.value = picked;
    }
    this.input.focus();
    this.input.select();
    this.#search({ reveal: !!this.input.value });
  }

  close() {
    if (!this.isOpen) return;
    const hadFocus = this.hasFocus;
    this.isOpen = false;
    this.el.remove();
    this.#paint([], -1);
    if (hadFocus) this.scroller()?.focus({ preventScroll: true });
  }

  /** The page was re-rendered or turned: search again, staying on the same match number where possible. */
  refresh() {
    if (this.isOpen) this.#search({ reveal: false });
  }

  step(dir) {
    if (!this.isOpen) return;
    if (!this.ranges.length) { this.#search({ reveal: true }); return; }
    this.#paint(this.ranges, (this.index + dir + this.ranges.length) % this.ranges.length);
    this.#reveal();
  }

  #search({ reveal }) {
    const root = this.root();
    const ranges = root ? findRanges(root, this.input.value) : [];
    let index = -1;
    if (ranges.length) index = reveal ? this.#firstInView(ranges) : Math.min(Math.max(this.index, 0), ranges.length - 1);
    this.#paint(ranges, index);
    if (reveal) this.#reveal();
  }

  /** The first match at or below the top of what the reader sees (else the first one). */
  #firstInView(ranges) {
    const top = this.scroller()?.getBoundingClientRect().top ?? 0;
    const i = ranges.findIndex((r) => r.getBoundingClientRect().bottom >= top);
    return i < 0 ? 0 : i;
  }

  #paint(ranges, index) {
    this.ranges = ranges;
    this.index = index;
    const reg = highlights();
    if (reg) {
      reg.delete(HL);
      reg.delete(HL_CURRENT);
      if (ranges.length) {
        reg.set(HL, new Highlight(...ranges.filter((_, i) => i !== index)));
        const cur = new Highlight(ranges[index]);
        cur.priority = 1;
        reg.set(HL_CURRENT, cur);
      }
    } else if (ranges[index]) {
      // No highlight API: select the current match instead.
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(ranges[index]);
    }
    if (!this.el) return;
    const empty = !this.input.value.trim();
    const capped = ranges.length >= MAX_MATCHES ? '+' : '';
    this.count.textContent = empty ? '' : ranges.length ? `${index + 1} of ${ranges.length}${capped}` : 'No results';
    this.el.classList.toggle('none', !empty && !ranges.length);
    this.prevBtn.disabled = this.nextBtn.disabled = ranges.length < 2;
  }

  #reveal() {
    const range = this.ranges[this.index];
    const sc = this.scroller();
    if (!range || !sc) return;
    // Bring nested scrollers (a wide table, a long code line) along first, then centre the match in the page.
    range.startContainer.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = range.getBoundingClientRect(), v = sc.getBoundingClientRect();
    if (r.top < v.top + 64 || r.bottom > v.bottom - 48) sc.scrollBy({ top: r.top - v.top - v.height * 0.35 });
  }
}
