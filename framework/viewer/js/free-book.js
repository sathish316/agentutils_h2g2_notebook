// "Lesson from a free book": pick a book that is open in a Cmux tab, and an agent writes one lesson from that page.
// The dialog opens from the library and from the notebook reader, so it only uses classes from css/base.css.
import { api } from './api.js';
import { h, icon, toast } from './util.js';
import { agentPref, autoApprovePref } from './ask.js';

/**
 * An agent <select> plus a note that appears while the chosen agent's command is not found on this machine.
 * Returns { select, note }: put the note right after the field that holds the select.
 */
export function agentPicker(agents, current) {
  const select = h('select', { name: 'agentId' },
    agents.map((a) => h('option', { value: a.id, selected: a.id === current }, `${a.name}${a.available ? '' : ' (not found)'}`)));
  const note = h('p', { class: 'hint agent-warn', role: 'status', hidden: true });
  const sync = () => {
    const a = agents.find((x) => x.id === select.value);
    note.hidden = !a || a.available;
    if (a && !a.available) {
      note.replaceChildren(`${a.name} was not found on this machine, so it cannot write yet. Pick another agent, or set its command in `,
        h('a', { href: '/settings' }, 'Settings'), '.');
    }
  };
  select.addEventListener('change', sync);
  sync();
  return { select, note };
}

/** opts: { notebook? (the open one; without it the dialog offers every notebook and a new one), onSent({ name, jobId }) } */
export async function freeBookDialog({ notebook = null, onSent } = {}) {
  const [{ agents }, settings, notebooks] = await Promise.all([api.agents(), api.settings(), notebook ? [] : api.notebooks()]);
  const f = (label, el) => h('label', { class: 'field' }, label, el);
  const err = h('div', { class: 'err-text', role: 'alert' });
  const list = h('div', { class: 'place-opts', role: 'radiogroup', 'aria-label': 'Pages open in Cmux' });
  const help = h('p', { class: 'hint' });
  const shelf = h('ul');
  const more = h('details', { class: 'free-books', hidden: true }, h('summary', {}, 'Free books to start with'), shelf);
  let chosen = null;
  let sending = false;

  const intoSel = h('select', { name: 'notebook' },
    h('option', { value: '' }, 'New notebook'),
    notebooks.filter((n) => n.initialized && !n.archived).map((n) => h('option', { value: n.name }, n.title)));
  const titleIn = h('input', { name: 'newTitle', placeholder: 'e.g. Learn Lean', maxlength: 120, autocomplete: 'off' });
  const titleField = f('Title of the new notebook', titleIn);
  const focusIn = h('textarea', { name: 'focus', placeholder: 'Optional: what should the lesson focus on?' });
  const current = notebook ? agentPref.get(notebook, settings.defaultAgent) : settings.defaultAgent;
  const agent = agentPicker(agents, current);
  const GO_LABEL = 'Write the lesson';
  const go = h('button', { class: 'pill primary', type: 'submit', disabled: true }, GO_LABEL);
  // The icon is a direct child of the pill, so base.css centres it on every page.
  const again = h('button', { class: 'pill', type: 'button', 'data-tip': 'Look again for pages open in Cmux', onclick: () => find(), html: `${icon('sync', 14)}<span>Refresh</span>` });

  const nameOf = (page) => page?.book?.title || page?.title || '';
  function draw() {
    titleField.hidden = !!notebook || !!intoSel.value;
    go.disabled = !chosen || sending;
  }
  function pick(page) {
    // A title the reader typed stays; one that came from another page is replaced.
    if (!titleIn.value || titleIn.value === nameOf(chosen)) titleIn.value = nameOf(page);
    chosen = page;
    draw();
  }
  const skeletonRow = () => h('div', { class: 'skeleton', style: { height: '46px' } });

  async function find() {
    again.disabled = true;
    err.textContent = '';
    // First look: placeholder rows, so the dialog does not jump when the pages arrive.
    if (!list.children.length) list.replaceChildren(skeletonRow(), skeletonRow());
    list.setAttribute('aria-busy', 'true');
    try {
      const { pages, known, error } = await api.freeBooks();
      // Only a book H2G2 knows is picked for the reader; any other tab is theirs to choose.
      const keep = pages.find((p) => p.surface === chosen?.surface && p.link === chosen?.link) || pages.find((p) => p.book) || null;
      list.replaceChildren(...pages.map((p) => h('label', { class: 'place-opt' },
        h('input', { type: 'radio', name: 'surface', value: p.surface, checked: p === keep, onchange: () => pick(p) }),
        h('span', { class: 'l' }, p.title),
        h('span', { class: 'why' }, p.book ? `${p.book.title} · ${p.book.licence}` : new URL(p.link).hostname))));
      help.textContent = error || (pages.length
        ? 'Pick a page of a book that is free to read. H2G2 checks that it opens without signing in, then sends its text to the agent you pick.'
        : 'No web page is open in Cmux. Open a free book in a Cmux browser, on the chapter you want, then refresh.');
      more.hidden = !!error;
      // The starter list opens by itself only when there is nothing to pick from; otherwise it would push the form off screen.
      more.open = !pages.length;
      shelf.replaceChildren(...known.map((b) => h('li', {},
        h('button', { class: 'pill', type: 'button', onclick: (e) => open(b, e.currentTarget) }, b.title),
        h('span', { class: 'why' }, `${b.about}. ${b.licence}`))));
      if (keep) pick(keep); else { chosen = null; draw(); }
    } catch (ex) {
      list.replaceChildren();
      err.textContent = ex.message;
    } finally {
      list.removeAttribute('aria-busy');
      again.disabled = sending;
    }
  }

  async function open(book, btn) {
    btn.disabled = true;
    err.textContent = '';
    try {
      await api.openFreeBook(book.url);
      toast(`Opened “${book.title}” in Cmux. Go to the chapter you want, then refresh the list.`, { timeout: 9000 });
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
    }
  }

  const form = h('form', { class: 'dlg', method: 'dialog', novalidate: true },
    h('h2', {}, 'Lesson from a free book'),
    h('p', { class: 'sub' }, notebook ? 'An agent adds one lesson to this notebook from a page open in Cmux.' : 'An agent writes one lesson from a page open in Cmux.'),
    list, help, more,
    notebook ? null : f('Add the lesson to', intoSel), notebook ? null : titleField,
    f('Focus', focusIn), f('Agent', agent.select), agent.note,
    err,
    h('div', { class: 'actions' }, again,
      h('button', { class: 'pill', type: 'button', onclick: () => dlg.close() }, 'Cancel'), go));
  const dlg = h('dialog', {}, form);
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  intoSel.addEventListener('change', draw);
  // ⌘↵ / Ctrl+↵ sends from any field, as in the other dialogs.
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sending || !chosen) return;
    const target = notebook || intoSel.value;
    if (!target && !titleIn.value.trim()) {
      err.textContent = 'Give the new notebook a title.';
      titleIn.focus();
      return;
    }
    sending = true;
    go.disabled = again.disabled = true;
    go.replaceChildren(h('span', { class: 'spinner' }), 'Reading the page…');
    err.textContent = '';
    try {
      const sent = await api.freeBookLesson({
        surface: chosen.surface, focus: focusIn.value, agentId: agent.select.value,
        ...(target ? { notebook: target } : { newTitle: titleIn.value.trim() }), autoApprove: target ? autoApprovePref.get(target) : true,
      });
      agentPref.set(sent.name, agent.select.value);
      dlg.close();
      onSent?.(sent);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      sending = false;
      go.replaceChildren(GO_LABEL);
      again.disabled = false;
      draw();
    }
  });
  draw();
  dlg.showModal();
  await find();
  // Start on the list of pages (the first decision), unless the reader has already moved on.
  const first = list.querySelector('input:checked') || list.querySelector('input');
  if (first && dlg.open && !dlg.contains(document.activeElement?.closest('input, textarea'))) first.focus();
}
