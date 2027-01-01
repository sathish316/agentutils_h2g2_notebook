import { h, icon } from '../util.js';

/**
 * A framed figure with a title bar and an "expanded" mode that fills the window.
 * Returns { el, bar, body, actions, addAction(icon, label, onclick, cls?, key?), addExpand(), toggleFullscreen(on?), onFullscreen(fn) }.
 */
export function makeFigure({ kind, title, className = '' }) {
  const actions = h('div', { class: 'figure-actions' });
  const bar = h('div', { class: 'figure-bar' }, h('span', { class: 'kind' }, kind), h('span', { class: 'ttl' }, title || ''), actions);
  const body = h('div', { class: 'figure-body' });
  const el = h('figure', { class: `figure ${className}`.trim() }, bar, body);
  const listeners = new Set();
  const isOpen = () => el.classList.contains('fullscreen');
  const notify = (on) => {
    el.classList.toggle('fullscreen', on);
    requestAnimationFrame(() => listeners.forEach((fn) => fn(on)));
  };

  // While the figure is expanded it leaves the page flow: a spacer of the same size keeps the text below in place.
  let spacer = null;
  const hold = () => {
    const cs = getComputedStyle(el);
    spacer = h('div', { class: 'figure-spacer', 'aria-hidden': 'true', style: { height: `${el.offsetHeight}px`, marginTop: cs.marginTop, marginBottom: cs.marginBottom } });
    el.before(spacer);
  };
  const release = () => { spacer?.remove(); spacer = null; };

  // Preferred: the top layer (Popover API). The figure escapes the page sheet (whose transforms and clipping would
  // trap position: fixed) without moving in the DOM, so iframes and diagram state survive, and it fills the window
  // at once instead of sending the whole desktop window into macOS full screen. Escape and a click on the backdrop
  // close it (that is what popover="auto" does).
  const topLayer = typeof el.showPopover === 'function';
  function openTop() {
    hold();
    el.setAttribute('popover', 'auto');
    try { el.showPopover(); } catch { el.removeAttribute('popover'); release(); fallback(true); return; }
    notify(true);
  }
  function closeTop() {
    el.removeAttribute('popover');
    release();
    notify(false);
  }
  el.addEventListener('toggle', (e) => { if (e.newState === 'closed' && el.hasAttribute('popover') && isOpen()) closeTop(); });

  // Fallback (no Popover API): move the figure to <body> and back, keeping its place with a marker.
  let backdrop = null;
  let marker = null;
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); toggle(false); } };
  function fallback(on) {
    if (on) {
      marker = document.createComment('figure');
      el.before(marker);
      backdrop = h('div', { class: 'fs-backdrop', onclick: () => toggle(false) });
      document.body.append(backdrop, el);
      document.addEventListener('keydown', onKey, true);
    } else {
      marker?.replaceWith(el);
      backdrop?.remove();
      marker = backdrop = null;
      document.removeEventListener('keydown', onKey, true);
    }
    notify(on);
  }

  function toggle(on = !isOpen()) {
    if (on === isOpen()) return;
    if (marker) fallback(on);
    else if (!topLayer) fallback(on);
    else if (on) openTop();
    else closeTop();
  }

  /** An icon button in the title bar. `key` is a shortcut shown in its tooltip. */
  const addAction = (name, label, onclick, cls = '', key = '') => {
    const b = h('button', { type: 'button', class: `fbtn ${cls}`.trim(), 'aria-label': label, 'data-tip': label, 'data-tip-key': key || null, onclick, html: icon(name, 15) });
    actions.append(b);
    return b;
  };

  /** The expand button. Expanded, it turns into a labelled Close button (tooltips do not reach the top layer). */
  const addExpand = () => {
    const b = addAction('expand', 'Expand', () => toggle(), 'expander');
    listeners.add((on) => {
      b.classList.toggle('closer', on);
      b.setAttribute('aria-label', on ? 'Close expanded view' : 'Expand');
      b.dataset.tip = on ? 'Close' : 'Expand';
      b.innerHTML = on ? `${icon('close', 15)}<span>Close</span><kbd>esc</kbd>` : icon('expand', 15);
    });
    return b;
  };

  return { el, bar, body, actions, addAction, addExpand, toggleFullscreen: toggle, onFullscreen: (fn) => listeners.add(fn) };
}
