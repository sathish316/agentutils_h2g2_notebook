// Shared UI pieces for every page: popover, menu (dropdown and right-click), confirm dialog. Styles are in css/base.css.
import { h, icon } from './util.js';

let openPopover = null;

/**
 * Show `content` in a floating panel next to `anchor` (an element, or { x, y } for a point such as a right-click).
 * It closes on Escape, on a click outside, and when the window resizes or loses focus. Opening it again from the
 * same anchor closes it, so a button toggles its own popover.
 * opts: { align: 'start' | 'end', placement: 'bottom' | 'top', className, onClose }
 * Returns { el, close } (or null when the call closed an open popover).
 */
export function popover(anchor, content, { align = 'start', placement = 'bottom', className = '', onClose } = {}) {
  const same = openPopover && anchor instanceof Element && openPopover.anchor === anchor;
  openPopover?.close();
  if (same) return null;

  const el = h('div', { class: `popover${className ? ` ${className}` : ''}`, role: 'dialog' }, content);
  const restoreFocus = document.activeElement;
  document.body.append(el);

  const place = () => {
    const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
    const w = el.offsetWidth, ht = el.offsetHeight, gap = anchor instanceof Element ? 6 : 2, pad = 8;
    let left = align === 'end' ? r.right - w : r.left;
    left = Math.max(pad, Math.min(innerWidth - w - pad, left));
    const below = r.bottom + gap, above = r.top - gap - ht;
    const fitsBelow = below + ht <= innerHeight - pad;
    const top = (placement === 'top' && above >= pad) || (!fitsBelow && above >= pad) ? above : Math.max(pad, Math.min(innerHeight - ht - pad, below));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.setProperty('--origin', `${top < r.top ? 'bottom' : 'top'} ${align === 'end' ? 'right' : 'left'}`);
  };
  place();

  const close = () => {
    if (!el.isConnected) return;
    el.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', key, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('blur', close);
    if (anchor instanceof Element) anchor.removeAttribute('aria-expanded');
    if (openPopover?.el === el) openPopover = null;
    // Focus was inside the popover (now gone): hand it back to where it came from.
    if (restoreFocus instanceof HTMLElement && restoreFocus.isConnected && document.activeElement === document.body) restoreFocus.focus({ preventScroll: true });
    onClose?.();
  };
  const outside = (e) => { if (!el.contains(e.target) && !(anchor instanceof Element && anchor.contains(e.target))) close(); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', key, true);
  window.addEventListener('resize', close);
  window.addEventListener('blur', close);
  if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'true');

  openPopover = { el, close, anchor, place };
  return openPopover;
}

/** Close whatever popover or menu is open. */
export function closePopover() { openPopover?.close(); }

/**
 * A menu in a popover. items: an array of
 *   { label, icon?, shortcut?, danger?, disabled?, checked?, onSelect() }   a command
 *   'separator' | { separator: true }                                       a line
 *   { heading: 'Text' }                                                     a small label
 * Falsy entries are skipped, so `cond && { … }` works. Arrow keys move, Enter selects, typing jumps to a label.
 * `anchor` is an element or { x, y }. Returns what popover() returns.
 */
export function menu(anchor, items, opts = {}) {
  const list = h('div', { class: 'menu', role: 'menu' });
  const buttons = [];
  for (const item of items) {
    if (!item) continue;
    if (item === 'separator' || item.separator) { if (list.lastChild && !list.lastChild.classList.contains('menu-sep')) list.append(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
    if (item.heading) { list.append(h('div', { class: 'menu-heading' }, item.heading)); continue; }
    const b = h('button', {
      type: 'button', class: `menu-item${item.danger ? ' danger' : ''}`, role: item.checked == null ? 'menuitem' : 'menuitemcheckbox',
      'aria-checked': item.checked == null ? null : String(!!item.checked), disabled: !!item.disabled, tabindex: '-1',
    },
    h('span', { class: 'ic', html: item.checked ? icon('check', 16) : item.icon ? icon(item.icon, 16) : '' }),
    h('span', { class: 'l' }, item.label),
    item.shortcut ? h('span', { class: 'k' }, item.shortcut) : null);
    b.addEventListener('click', () => { pop?.close(); item.onSelect?.(); });
    b.addEventListener('pointermove', () => setActive(buttons.indexOf(b)));
    if (!item.disabled) buttons.push(b);
    list.append(b);
  }
  if (list.lastChild?.classList.contains('menu-sep')) list.lastChild.remove();

  let active = -1;
  const setActive = (i) => {
    active = i;
    buttons.forEach((b, n) => b.classList.toggle('active', n === i));
    buttons[i]?.focus({ preventScroll: true });
  };
  let typed = '', typedAt = 0;
  list.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((active + 1) % buttons.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((active - 1 + buttons.length) % buttons.length); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(buttons.length - 1); }
    else if (e.key === 'Tab') { e.preventDefault(); pop?.close(); }
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && e.key !== ' ') {
      typed = Date.now() - typedAt > 700 ? e.key : typed + e.key;
      typedAt = Date.now();
      const hit = buttons.findIndex((b) => b.querySelector('.l').textContent.toLowerCase().startsWith(typed.toLowerCase()));
      if (hit >= 0) setActive(hit);
    }
  });
  list.addEventListener('pointerleave', () => { active = -1; buttons.forEach((b) => b.classList.remove('active')); });

  const pop = popover(anchor, list, { ...opts, className: `menu-pop ${opts.className || ''}`.trim() });
  if (pop) { list.tabIndex = -1; list.focus({ preventScroll: true }); }
  return pop;
}

/** Right-click menu: `onContextMenu(el, (event) => items)`. Return a falsy value from the callback to keep the native menu. */
export function onContextMenu(el, getItems) {
  el.addEventListener('contextmenu', (e) => {
    const items = getItems(e);
    if (!items?.length) return;
    e.preventDefault();
    menu({ x: e.clientX, y: e.clientY }, items);
  });
}

/**
 * In-app replacement for window.confirm(). Resolves true when confirmed, false when cancelled or dismissed.
 * opts: { title, message, confirm = 'OK', cancel = 'Cancel', danger = false }
 */
export function confirmDialog({ title, message, confirm = 'OK', cancel = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    let answer = false;
    const ok = h('button', { class: `pill ${danger ? 'danger' : 'primary'}`, type: 'submit' }, confirm);
    const form = h('form', { class: 'dlg confirm', method: 'dialog' },
      h('h2', {}, title),
      message ? h('p', {}, message) : null,
      h('div', { class: 'actions' }, h('button', { class: 'pill', type: 'button', onclick: () => dlg.close() }, cancel), ok));
    const dlg = h('dialog', {}, form);
    form.addEventListener('submit', () => { answer = true; });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(answer); });
    document.body.append(dlg);
    dlg.showModal();
    ok.focus();
  });
}

// ---- tooltips -----------------------------------------------------------------------------------------
// Any element with data-tip="Label" (and optionally data-tip-key="⌘K") gets a quick tooltip on hover and keyboard
// focus. Use it instead of `title` on icon buttons: it appears faster, matches the theme and can show the shortcut.
// Keep an aria-label on icon-only buttons; the tooltip is visual only.
let tipEl = null, tipTimer = 0, tipFor = null;
function hideTip() {
  clearTimeout(tipTimer);
  tipEl?.remove();
  tipEl = null;
  tipFor = null;
}
function showTip(target) {
  hideTip();
  if (!target.isConnected || !target.dataset.tip) return;
  tipFor = target;
  tipEl = h('div', { class: 'tooltip', role: 'tooltip' }, h('span', {}, target.dataset.tip), target.dataset.tipKey ? h('span', { class: 'k' }, target.dataset.tipKey) : null);
  document.body.append(tipEl);
  const r = target.getBoundingClientRect(), w = tipEl.offsetWidth, ht = tipEl.offsetHeight;
  const below = r.bottom + 8 + ht <= innerHeight - 4;
  tipEl.style.left = `${Math.round(Math.max(6, Math.min(innerWidth - w - 6, r.left + r.width / 2 - w / 2)))}px`;
  tipEl.style.top = `${Math.round(below ? r.bottom + 8 : r.top - 8 - ht)}px`;
}
const tipTarget = (e) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null);
document.addEventListener('pointerover', (e) => {
  const target = tipTarget(e);
  if (target === tipFor) return;
  hideTip();
  if (target && e.pointerType !== 'touch') tipTimer = setTimeout(() => showTip(target), 450);
});
document.addEventListener('focusin', (e) => { const target = tipTarget(e); if (target?.matches(':focus-visible')) showTip(target); });
for (const ev of ['pointerdown', 'focusout', 'keydown', 'scroll']) document.addEventListener(ev, hideTip, true);
window.addEventListener('blur', hideTip);
