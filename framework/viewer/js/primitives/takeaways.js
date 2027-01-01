import { h } from '../util.js';

export const name = 'takeaways';

const TITLE = /^(key takeaways?|takeaways?|summary)\s*[:.]?$/i;

/** What follows a "Key takeaways" heading, up to the next one, becomes the chapter's summary card. The heading itself
    stays a direct child of the chapter: read tracking, scroll-spy and links to the topic depend on that. */
export function enhance(root) {
  for (const h2 of root.querySelectorAll(':scope > h2')) {
    if (!TITLE.test(h2.textContent.trim())) continue;
    const body = [];
    for (let n = h2.nextElementSibling; n && !/^H[12]$/.test(n.tagName); n = n.nextElementSibling) body.push(n);
    if (!body.length) continue;
    const card = h('div', { class: 'takeaways' });
    h2.after(card);
    card.append(...body);
  }
}
