import { h, icon } from '../util.js';
import { popover } from '../ui.js';

export const name = 'citations';

// The source is shown where it is cited, so looking at it does not cost the reader their place. Hovering or tabbing to
// a citation shows the card for as long as the pointer or the keyboard stays; a click or Enter keeps it open.
const SHOW_MS = 300;
const HIDE_MS = 220; // time to cross the gap from the number to the card

let card = null; // the open card: { anchor, pop, pinned }
let timer = 0;

const later = (ms, fn) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
const close = () => card?.pop.close();
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function cardContent(id, hit, ctx) {
  if (!hit) {
    return h('div', { class: 'cc missing' },
      h('div', { class: 'cc-top' }, h('span', { class: 'cc-n' }, '?'), 'Missing reference'),
      h('p', { class: 'cc-note' }, 'This chapter cites ', h('code', {}, id), ', but the notebook’s references have no entry with that id.'));
  }
  const { n, ref } = hit;
  const inList = `#/references/${id}`;
  const host = ref.url ? hostOf(ref.url) : '';
  return h('div', { class: 'cc' },
    h('div', { class: 'cc-top' }, h('span', { class: 'cc-n' }, String(n)), [ref.source, host].filter(Boolean).join(' · ') || 'Source'),
    h('div', { class: 'cc-title' }, ref.title),
    ref.note ? h('p', { class: 'cc-note' }, ref.note) : null,
    h('div', { class: 'cc-actions' },
      ref.url ? h('a', { href: ref.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open source', h('span', { class: 'ic', html: icon('external', 13) })) : null,
      h('a', { href: inList, onclick: (e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); close(); ctx.navigate(inList); } }, 'Show in references')));
}

/** Follow the citation while the page scrolls under the card; let go once it has left the page. */
function follow(e) {
  if (!card || card.pop.el.contains(e.target)) return;
  const r = card.anchor.getBoundingClientRect();
  const view = card.anchor.closest('.sheet-scroll')?.getBoundingClientRect();
  if (!card.anchor.isConnected || (view && (r.bottom < view.top || r.top > view.bottom))) close();
  else card.pop.place();
}

/** Tab past either end of the card goes back to the citation instead of off the end of the document. */
function cardKeys(e) {
  if (e.key !== 'Tab') return;
  const links = [...card.pop.el.querySelectorAll('a')];
  if (document.activeElement !== (e.shiftKey ? links[0] : links.at(-1))) return;
  e.preventDefault();
  close();
}

function open(anchor, content, { pinned = false } = {}) {
  clearTimeout(timer);
  if (card?.anchor === anchor) { card.pinned ||= pinned; return; }
  const me = { anchor, pinned, pop: null };
  me.pop = popover(anchor, content(), {
    className: 'cite-card',
    onClose: () => {
      clearTimeout(timer);
      document.removeEventListener('scroll', follow, true);
      window.removeEventListener('hashchange', close);
      // The keyboard was in the card (now gone): back to the citation. `card` is still set, so this focus does not reopen it.
      if (me.inside && document.activeElement !== anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
      if (card === me) card = null;
    },
  });
  if (!me.pop) return;
  card = me;
  const { el } = me.pop;
  el.setAttribute('aria-label', anchor.getAttribute('aria-label'));
  el.addEventListener('pointerenter', () => clearTimeout(timer));
  el.addEventListener('pointerleave', () => leave(anchor));
  el.addEventListener('focusin', () => { me.inside = true; me.pinned = true; });
  el.addEventListener('keydown', cardKeys);
  document.addEventListener('scroll', follow, true);
  window.addEventListener('hashchange', close);
}

function leave(anchor) {
  later(HIDE_MS, () => { if (card?.anchor === anchor && !card.pinned) close(); });
}

function attach(a, content) {
  a.setAttribute('aria-haspopup', 'dialog');
  a.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'touch') return;
    // Hovering must not take away a popover the reader opened (reading options, a card they clicked).
    later(SHOW_MS, () => { if (a.isConnected && (!document.querySelector('.popover') || (card && !card.pinned))) open(a, content); });
  });
  a.addEventListener('pointerleave', () => leave(a));
  a.addEventListener('focus', () => { if (!card && a.matches(':focus-visible')) open(a, content); });
  a.addEventListener('blur', (e) => { if (card?.anchor === a && !card.pinned && !card.pop.el.contains(e.relatedTarget)) close(); });
  a.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return; // a new tab on the References page, as for any link
    e.preventDefault();
    const byKeyboard = e.detail === 0;
    if (card?.anchor === a && card.pinned && !byKeyboard) { close(); return; }
    open(a, content, { pinned: true });
    if (byKeyboard) card?.pop.el.querySelector('a')?.focus({ preventScroll: true });
  });
}

export function enhance(root, ctx) {
  for (const sup of root.querySelectorAll('sup.cite')) {
    const id = sup.dataset.ref;
    const hit = ctx.refIndex.get(id);
    const a = sup.querySelector('a');
    sup.classList.toggle('missing', !hit);
    a.textContent = hit ? String(hit.n) : '?';
    a.setAttribute('aria-label', hit ? `Reference ${hit.n}: ${hit.ref.title}` : `Missing reference ${id}`);
    attach(a, () => cardContent(id, hit, ctx));
  }
}
