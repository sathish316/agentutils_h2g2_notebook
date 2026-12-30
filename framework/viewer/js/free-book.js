// "Lesson from a free book": pick a book that is open in a Cmux tab, and an agent writes one lesson from that page.
import { api } from './api.js';
import { h, toast } from './util.js';
import { agentPref, autoApprovePref } from './ask.js';

/** opts: { notebook? (the open one; without it the dialog offers every notebook and a new one), onSent({ name, jobId }) } */
export async function freeBookDialog({ notebook = null, onSent } = {}) {
  const [{ agents }, settings, notebooks] = await Promise.all([api.agents(), api.settings(), notebook ? [] : api.notebooks()]);
  const f = (label, el) => h('label', { class: 'field' }, label, el);
  const err = h('div', { class: 'err-text', role: 'alert' });
  const list = h('div', { class: 'place-opts', role: 'radiogroup', 'aria-label': 'Pages open in Cmux' });
  const help = h('p', { class: 'hint' });
  const shelf = h('ul');
  const more = h('details', { class: 'free-books' }, h('summary', {}, 'Free books to start with'), shelf);
  let chosen = null;

  const intoSel = h('select', { name: 'notebook' },
    h('option', { value: '' }, 'New notebook'),
    notebooks.filter((n) => n.initialized && !n.archived).map((n) => h('option', { value: n.name }, n.title)));
  const titleIn = h('input', { name: 'newTitle', placeholder: 'e.g. Learn Lean', maxlength: 120 });
  const titleField = f('Title of the new notebook', titleIn);
  const focusIn = h('textarea', { name: 'focus', placeholder: 'Optional: what should the lesson focus on?' });
  const current = notebook ? agentPref.get(notebook, settings.defaultAgent) : settings.defaultAgent;
  const agentIn = h('select', { name: 'agentId' }, agents.map((a) => h('option', { value: a.id, selected: a.id === current }, `${a.name}${a.available ? '' : ' (not found)'}`)));
  const go = h('button', { class: 'pill primary', type: 'submit', disabled: true }, 'Write the lesson');
  const again = h('button', { class: 'pill', type: 'button', onclick: () => find() }, 'Refresh');

  const nameOf = (page) => page?.book?.title || page?.title || '';
  function draw() {
    titleField.hidden = !!notebook || !!intoSel.value;
    titleIn.required = !titleField.hidden;
    go.disabled = !chosen;
  }
  function pick(page) {
    // A title the reader typed stays; one that came from another page is replaced.
    if (!titleIn.value || titleIn.value === nameOf(chosen)) titleIn.value = nameOf(page);
    chosen = page;
    draw();
  }

  async function find() {
    again.disabled = true;
    err.textContent = '';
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
      more.open = !pages.some((p) => p.book);
      shelf.replaceChildren(...known.map((b) => h('li', {},
        h('button', { class: 'pill', type: 'button', onclick: (e) => open(b, e.currentTarget) }, b.title),
        h('span', { class: 'why' }, `${b.about}. ${b.licence}`))));
      if (keep) pick(keep); else { chosen = null; draw(); }
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      again.disabled = false;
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

  const form = h('form', { class: 'dlg', method: 'dialog' },
    h('h2', {}, 'Lesson from a free book'),
    list, help, more,
    notebook ? null : f('Notebook', intoSel), notebook ? null : titleField,
    f('Focus', focusIn), f('Agent', agentIn),
    err,
    h('div', { class: 'actions' }, again,
      h('button', { class: 'pill', type: 'button', onclick: () => dlg.close() }, 'Cancel'), go));
  const dlg = h('dialog', {}, form);
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  intoSel.addEventListener('change', draw);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const target = notebook || intoSel.value;
    go.disabled = again.disabled = true;
    go.textContent = 'Reading the page…';
    err.textContent = '';
    try {
      const sent = await api.freeBookLesson({
        surface: chosen.surface, focus: focusIn.value, agentId: agentIn.value,
        ...(target ? { notebook: target } : { newTitle: titleIn.value }), autoApprove: target ? autoApprovePref.get(target) : true,
      });
      agentPref.set(sent.name, agentIn.value);
      dlg.close();
      onSent?.(sent);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      go.textContent = 'Write the lesson';
      go.disabled = again.disabled = false;
    }
  });
  draw();
  dlg.showModal();
  await find();
}
