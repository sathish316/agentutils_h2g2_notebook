import { h, icon } from '../util.js';

export const kind = 'code';
export const match = () => true;

/** Clipboard API where the page may use it; the old selection-based copy elsewhere (plain http on a LAN address, say). */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch { /* fall through */ }
  const ta = h('textarea', { class: 'copy-scratch', 'aria-hidden': 'true', tabindex: '-1' });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('copy failed');
}

/** A copy button in the corner of `container`; it says "Copied" for a moment so the click is not a leap of faith. */
export function addCopy(container, getText) {
  const label = h('span', { class: 'copy-label', role: 'status' });
  const glyph = h('span', { class: 'copy-icon', html: icon('copy', 14) });
  const btn = h('button', { type: 'button', class: 'copy-btn', 'aria-label': 'Copy code', 'data-tip': 'Copy' }, glyph, label);
  let timer = 0;
  const say = (text, name, cls) => {
    label.textContent = text;
    glyph.innerHTML = icon(name, 14);
    btn.classList.toggle('copied', cls === 'copied');
    btn.classList.toggle('failed', cls === 'failed');
  };
  btn.addEventListener('click', async () => {
    clearTimeout(timer);
    try {
      await copyText(getText());
      say('Copied', 'check', 'copied');
    } catch {
      say('Couldn’t copy', 'x-circle', 'failed');
    }
    timer = setTimeout(() => say('', 'copy', ''), 1600);
  });
  container.append(btn);
  return btn;
}

export function mount(el, src, info) {
  const pre = h('pre', {}, h('code', { class: info.lang ? `language-${info.lang}` : '' }, src));
  const box = h('div', { class: 'codeblock' }, pre);
  const label = info.opts.title || info.lang;
  if (label) box.append(h('span', { class: 'lang' }, label));
  addCopy(box, () => src);
  el.replaceChildren(box);
}
