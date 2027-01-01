import { h, icon, registerIcons } from '../util.js';

export const name = 'callouts';

registerIcons({
  bulb: '<path d="M9 18h6M10 21h4M8.5 14.5a6 6 0 1 1 7 0c-.6.5-1 1.2-1 2V17h-5v-.5c0-.8-.4-1.5-1-2z"/>',
  octagon: '<path d="M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3z"/><path d="M12 8v5M12 16.2v.3"/>',
});

// [label, icon] per callout type. The element gets the classes `callout callout-<type>` (not a bare `tip` or `note`:
// short names like those collide with unrelated UI classes, e.g. the tooltip's `.tip` in base.css).
const TYPES = {
  note: ['Note', 'info'], tip: ['Tip', 'bulb'], important: ['Important', 'star'], warning: ['Warning', 'warning'],
  caution: ['Caution', 'octagon'], deepdive: ['Deep dive', 'search'], exercise: ['Try it', 'pen'],
};

export function enhance(root) {
  for (const bq of root.querySelectorAll('blockquote')) {
    const p = bq.firstElementChild;
    if (!p || p.tagName !== 'P') continue;
    const m = /^\s*\[!(\w+)\]([^\n<]*)(?:\n|<br>)?/i.exec(p.innerHTML);
    if (!m) continue;
    const type = m[1].toLowerCase();
    if (!TYPES[type]) continue;
    const [label, glyph] = TYPES[type];
    const title = m[2].trim() || label;
    p.innerHTML = p.innerHTML.slice(m[0].length);
    if (!p.textContent.trim() && !p.children.length) p.remove();
    const body = h('div', { class: 'callout-body' }, ...bq.childNodes);
    const heading = [h('span', { class: 'callout-icon', html: icon(glyph, 15) }), h('span', {}, title)];
    let el;
    if (type === 'deepdive') {
      el = h('details', { class: 'callout callout-deepdive' }, h('summary', { class: 'callout-title' }, heading, h('span', { class: 'callout-chevron', html: icon('chevron-down', 15) })), body);
    } else {
      el = h('div', { class: `callout callout-${type}` }, h('div', { class: 'callout-title' }, heading), body);
    }
    bq.replaceWith(el);
  }
}
