// Library: notebooks as covers on a shelf, with folders, tags, search and sort, and the dialogs that manage them.
// Sections: state · storage · actions · dialogs · tiles and menus · views · keyboard and drag · boot.
import { api } from './api.js';
import { h, $$, icon, colorsFor, toast } from './util.js';
import { menu, onContextMenu, confirmDialog } from './ui.js';
import { registerCommands, commandsReady, shortcutLabel } from './commands.js';
import { isDesktop, isMac, revealNotebook, openWindow } from './desktop.js';
import { storedProgress } from './progress.js';
import { freeBookDialog, agentPicker } from './free-book.js';

// ---------- state ----------
let notebooks = [];
let places = { repos: {}, notices: [] };
let folders = []; // { place, path, name, parent, depth, notebooks, empty }
let maxDepth = 1;
let loaded = false;   // the first fetch returned
let loadError = '';   // the first fetch failed
let lastData = '';    // what the server sent last time, to skip re-rendering when nothing changed
let query = '';       // search text; not persisted, a reload starts clean
const syncing = new Set();
const PLACE_LABEL = { local: 'Local', saved: 'Saved', shared: 'Shared' };
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const nbHref = (nb) => `/notebooks/${encodeURIComponent(nb.name)}/`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const matches = (n) => `${n} ${n === 1 ? 'match' : 'matches'}`;
const fail = (err) => toast(err.message, { kind: 'error', timeout: 9000 });
const dialogOpen = () => !!document.querySelector('dialog[open]');

const view = () => (location.hash === '#archived' ? 'archived' : 'active');
// A folder view is #folder/<path>; anything else is the library root. A folder spans Local, Saved and Shared.
const folderHash = (f) => `#folder/${f.path}`;
function currentFolder() {
  const m = /^#folder\/(.+)$/.exec(decodeURIComponent(location.hash));
  return m ? folders.find((f) => f.path === m[1]) || null : null;
}
const canNest = (f) => (f ? f.depth : 0) < maxDepth;

// ---------- storage: tag filter, sort, recently opened, read progress ----------
// Tag filter: a notebook matches when it has ANY selected tag; no selection shows everything.
const FILTER_KEY = 'h2g2:tagFilter';
const selected = new Set((() => { try { return JSON.parse(localStorage.getItem(FILTER_KEY) || '[]'); } catch { return []; } })());
const saveFilter = () => localStorage.setItem(FILTER_KEY, JSON.stringify([...selected]));
function toggleFilter(tag) {
  if (selected.has(tag)) selected.delete(tag); else selected.add(tag);
  saveFilter();
  render();
}
function clearFilters({ tags = true, search = true } = {}) {
  if (tags) { selected.clear(); saveFilter(); }
  if (search) { query = ''; $search.value = ''; }
  render();
}
const normalizeTag = (t) => {
  const s = String(t ?? '').trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 32);
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(s) ? s : '';
};
function tagCounts(list = notebooks) {
  const m = new Map();
  for (const n of list) for (const t of n.tags || []) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

const SORT_KEY = 'h2g2:librarySort';
const SORTS = {
  recent: { label: 'Recently opened', short: 'Recent' },
  title: { label: 'Title A–Z', short: 'Title' },
  progress: { label: 'Progress', short: 'Progress' },
};
let sortBy = SORTS[localStorage.getItem(SORT_KEY)] ? localStorage.getItem(SORT_KEY) : 'recent';
function setSort(id) {
  sortBy = id;
  localStorage.setItem(SORT_KEY, id);
  render();
}

/** The reader records where each notebook was left: { name: { at, hash } } in h2g2:recent. Anything malformed counts as empty. */
function recents() {
  const out = new Map();
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem('h2g2:recent')); } catch { /* treated as empty */ }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, r] of Object.entries(raw)) {
    if (r && Number.isFinite(r.at)) out.set(name, { at: r.at, hash: typeof r.hash === 'string' && r.hash.startsWith('#') ? r.hash : '' });
  }
  return out;
}

function ago(at) {
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  if (s < 86400 * 30) return `${Math.round(s / 86400)} days ago`;
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * What the reader has read of a notebook, in words: "Not started", "2 of 5 read", "Caught up", "Finished".
 * Only written chapters count: planned ones cannot be read yet. With every written chapter read, a notebook is
 * "Finished" when nothing is planned, and "Caught up" while its plan still has chapters to come.
 */
function progressOf(nb) {
  const p = storedProgress(nb.name);
  const total = nb.writtenCount ?? nb.chapterCount ?? 0;
  const planned = Math.max(0, (nb.chapterCount || 0) - total);
  const read = Math.min(total, p?.chapters?.length || 0);
  const started = read > 0 || Object.values(p?.topics || {}).some((t) => t?.length);
  const done = total > 0 && read >= total;
  // A chapter counts once every topic in it is read; a sliver shows that reading has begun before that.
  const fraction = total ? Math.max(read / total, started ? 0.05 : 0) : 0;
  const label = !total ? 'No chapters yet' : done ? (planned ? 'Caught up' : 'Finished') : read ? `${read} of ${total} read` : started ? 'Started' : 'Not started';
  return { read, total, started, done, fraction, label };
}

const byTitle = (a, b) => (a.title || a.name).localeCompare(b.title || b.name, undefined, { numeric: true, sensitivity: 'base' });
function sortNotebooks(list) {
  if (sortBy === 'title') return [...list].sort(byTitle);
  if (sortBy === 'progress') {
    const read = new Map(list.map((n) => [n, progressOf(n).fraction]));
    return [...list].sort((a, b) => read.get(b) - read.get(a) || byTitle(a, b));
  }
  // Recently opened; notebooks never opened here follow, newest change first.
  const rec = recents();
  const opened = (n) => rec.get(n.name)?.at || 0;
  const touched = (n) => Date.parse(n.updated || '') || 0;
  return [...list].sort((a, b) => opened(b) - opened(a) || touched(b) - touched(a) || byTitle(a, b));
}

/** Every word of the query must appear in the notebook's title, description, name, tags or folder. */
function matcher(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return (n) => {
    const hay = [n.title, n.description, n.name, n.folder, ...(n.tags || []).map((t) => `#${t}`)].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  };
}

// ---------- actions ----------
async function setArchived(nb, archived) {
  try {
    await api.archive(nb.name, archived);
    nb.archived = archived;
    render();
    toast(archived ? `Archived “${nb.title}”` : `Restored “${nb.title}”`, {
      action: 'Undo', onAction: () => setArchived(nb, !archived),
    });
  } catch (err) {
    fail(err);
  }
}

async function syncNow(nb) {
  if (syncing.has(nb.name)) return;
  syncing.add(nb.name);
  render();
  try {
    const r = await api.sync(nb.name);
    toast(r.status === 'nothing' ? `Nothing to sync for “${nb.title}”.` : `Committed and pushed “${nb.title}”${r.message ? `: ${r.message}` : ' (earlier commit)'}.`, { timeout: 7000 });
  } catch (err) {
    toast(err.message, { kind: 'error', timeout: 15000 });
  } finally {
    syncing.delete(nb.name);
    await refresh({ force: true });
  }
}

async function removeTag(nb, tag) {
  const before = nb.tags || [];
  const set = async (next) => { nb.tags = (await api.setTags(nb.name, next)).tags; render(); };
  try {
    await set(before.filter((x) => x !== tag));
    toast(`Removed #${tag} from “${nb.title}”`, { action: 'Undo', onAction: () => set(before).catch(fail) });
  } catch (ex) {
    fail(ex);
  }
}

/** Put a notebook in a folder ('' is the top level). Used by drag and drop; the Move dialog also changes the place. */
async function moveToFolder(nb, folder) {
  const from = nb.folder || '';
  if (from === folder) return;
  try {
    await api.setFolder(nb.name, folder);
    toast(`Moved “${nb.title}” to ${folder || 'the top level'}.`, {
      action: 'Undo', onAction: () => api.setFolder(nb.name, from).then(() => refresh(), fail),
    });
    await refresh();
  } catch (err) {
    fail(err);
  }
}

async function removeFolder(f) {
  const ok = await confirmDialog({
    title: `Delete the folder “${f.name}”?`, message: 'The folder is empty. Deleting it cannot be undone.', confirm: 'Delete folder', danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteFolder({ path: f.path });
    if (currentFolder()?.path === f.path) location.hash = f.parent ? folderHash({ path: f.parent }) : '';
    toast(`Deleted folder “${f.name}”`);
    await refresh();
  } catch (err) {
    fail(err);
  }
}

function openFreeBook() {
  if (dialogOpen()) return;
  freeBookDialog({ onSent: ({ name }) => { location.href = nbHref({ name }); } }).catch(fail);
}

// ---------- dialogs ----------
/**
 * A modal form with the same frame everywhere: heading, context line, body, inline error, Cancel and one submit button.
 * onSubmit() may be async. While it runs the submit button shows a spinner and more submits are ignored; an error it
 * throws is shown inline and the dialog stays open. Return false to keep the dialog open (a field was wrong), or
 * 'busy' to leave it busy (the page is about to navigate away). ⌘↵ / Ctrl+↵ submits from any field.
 */
function formDialog({ title, sub, body, submit = 'Save', cancel = 'Cancel', className = '', onSubmit }) { // cancel: '' for no Cancel button
  const err = h('div', { class: 'err-text', role: 'alert' });
  const spin = h('span', { class: 'spinner' });
  const go = h('button', { class: 'pill primary', type: 'submit' }, submit);
  const form = h('form', { class: `dlg${className ? ` ${className}` : ''}`, method: 'dialog', novalidate: true },
    h('h2', {}, title),
    sub ? h('p', { class: 'sub' }, sub) : null,
    body, err,
    h('div', { class: 'actions' }, cancel ? h('button', { class: 'pill', type: 'button', onclick: () => dlg.close() }, cancel) : null, go));
  const dlg = h('dialog', {}, form);
  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    go.disabled = true;
    go.prepend(spin);
    err.textContent = '';
    let result;
    try {
      result = await onSubmit();
      if (result !== false && result !== 'busy') dlg.close();
    } catch (ex) {
      err.textContent = ex.message;
    }
    if (result === 'busy') return;
    busy = false;
    go.disabled = false;
    spin.remove();
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, form, err, go };
}

/** A labelled field with room for an inline message under the control: { el, msg(text) }. */
function field(label, control, { hint } = {}) {
  const note = h('span', { class: 'msg', role: 'alert' });
  const el = h('label', { class: 'field' }, h('span', { class: 'lbl' }, label), control, hint ? h('span', { class: 'tip-line' }, hint) : null, note);
  return { el, msg: (text = '') => { note.textContent = text; control.setAttribute('aria-invalid', String(!!text)); } };
}

function nameProblem(value) {
  if (!value) return 'A name is required.';
  if (value.length > 64) return 'Use 64 characters or fewer.';
  if (!NAME_RE.test(value)) return 'Use letters, digits, “-”, “.” or “_”, starting with a letter or digit.';
  return '';
}

/** Change a notebook's title and description (its name on disk stays). */
function editDialog(nb) {
  const titleIn = h('input', { type: 'text', name: 'title', value: nb.title || '', maxlength: 120, autocomplete: 'off' });
  const descIn = h('textarea', { name: 'description', rows: 4 });
  descIn.value = nb.description || '';
  const title = field('Title', titleIn);
  titleIn.addEventListener('input', () => title.msg(''));
  formDialog({
    title: 'Edit notebook', sub: nb.name,
    body: [title.el, field('Description', descIn).el,
      h('p', { class: 'hint' }, 'The agent reads both when it writes new chapters. A running agent session keeps what it was told earlier; start a new session to pick up changes.')],
    async onSubmit() {
      if (!titleIn.value.trim()) { title.msg('Give the notebook a title.'); titleIn.focus(); return false; }
      await api.setDetails(nb.name, { title: titleIn.value.trim(), description: descIn.value });
      toast('Notebook updated.');
      await refresh();
      return true;
    },
  });
  titleIn.focus();
  titleIn.select();
}

/** Move a notebook: the place it lives in (Local / Saved / Shared) and its folder. */
function moveDialog(nb) {
  const current = nb.place || 'local';
  let choice = current;
  const currentFolderPath = nb.folder || '';
  // Folders span places: the list is the same whichever place is picked, and the folder is kept when the place changes.
  const opts = [...new Set([...folders.map((f) => f.path), ...(currentFolderPath ? [currentFolderPath] : [])])].sort();
  const folderSel = h('select', { name: 'folder' },
    h('option', { value: '' }, 'No folder (top level)'), opts.map((p) => h('option', { value: p, selected: p === currentFolderPath }, p)));
  const why = { local: 'notebooks/ on this machine, not tracked by git', saved: 'your saved repo (private or public)', shared: 'your shared repo, for notebooks others should read' };
  const rows = ['local', 'saved', 'shared'].map((p) => {
    const repo = places.repos?.[p];
    const settings = () => h('a', { href: '/settings' }, 'Settings');
    const reason = p === 'local' ? '' : !repo?.configured ? [`No ${p} repo is set. Add its git URL in `, settings(), '.']
      : !repo.cloned ? [`The ${p} repo's local clone is missing. Save its URL again in `, settings(), '.'] : '';
    const input = h('input', { type: 'radio', name: 'place', value: p, checked: p === current, disabled: !!reason && p !== current, onchange: () => { choice = p; } });
    return h('label', { class: `place-opt${reason ? ' off' : ''}` }, input,
      h('span', { class: 'l' }, PLACE_LABEL[p], p === current ? h('em', {}, ' · now') : null),
      h('span', { class: 'why' }, reason || why[p]));
  });
  formDialog({
    title: 'Move notebook', sub: nb.title, submit: 'Move',
    body: [
      h('div', { class: 'group-label', id: 'move-place' }, 'Place'),
      h('div', { class: 'place-opts', role: 'radiogroup', 'aria-labelledby': 'move-place' }, rows),
      h('p', { class: 'hint' }, 'Changing the place moves the notebook’s directory. It stays one copy; moving back to Local moves it back.'),
      field('Folder', folderSel, { hint: opts.length ? '' : 'No folders yet. Make one with “New folder” in the toolbar.' }).el,
    ],
    async onSubmit() {
      const folderChoice = folderSel.value;
      if (choice === current && folderChoice === currentFolderPath) return true;
      if (choice !== current) await api.setPlace(nb.name, choice);
      if (folderChoice !== currentFolderPath) await api.setFolder(nb.name, folderChoice);
      const dest = [choice !== current ? PLACE_LABEL[choice] : '', folderChoice || (choice === current ? 'the top level' : '')].filter(Boolean).join(' / ');
      toast(`Moved “${nb.title}” to ${dest}.`);
      await refresh();
      return true;
    },
  });
}

/** Add a new tag, or search and pick from tags used by any notebook. Changes save immediately. */
function tagDialog(nb) {
  const input = h('input', { type: 'text', placeholder: 'Search or create a tag…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Tag' });
  const current = h('div', { class: 'tag-current' });
  const list = h('div', { class: 'tag-options', role: 'listbox', 'aria-label': 'Tags' });
  let active = 0;
  let dlgRef = null;

  async function save(next) {
    try {
      const { tags } = await api.setTags(nb.name, next);
      nb.tags = tags;
      dlgRef.err.textContent = '';
      draw();
      render();
    } catch (ex) {
      dlgRef.err.textContent = ex.message;
    }
  }
  const toggle = (t) => save(nb.tags.includes(t) ? nb.tags.filter((x) => x !== t) : [...nb.tags, t]);

  function options() {
    const q = normalizeTag(input.value);
    const counts = tagCounts();
    const known = [...counts.keys()].sort();
    const matches = known.filter((t) => !q || t.includes(q));
    const opts = matches.map((t) => ({ tag: t, label: `#${t}`, count: counts.get(t), on: nb.tags.includes(t) }));
    if (q && !counts.has(q)) opts.unshift({ tag: q, label: `Create #${q}`, create: true });
    return opts;
  }

  function draw() {
    current.replaceChildren(...(nb.tags.length ? nb.tags.map((t) => h('span', { class: 'tag on' }, `#${t}`,
      h('button', { type: 'button', class: 'x', 'aria-label': `Remove ${t}`, onclick: () => toggle(t), html: icon('close', 12) })))
      : [h('span', { class: 'none' }, 'No tags yet.')]));
    const opts = options();
    active = Math.min(active, Math.max(0, opts.length - 1));
    list.replaceChildren(...(opts.length ? opts.map((o, i) => h('button', {
      type: 'button', role: 'option', 'aria-selected': String(i === active),
      class: `tag-opt${o.on ? ' on' : ''}${o.create ? ' create' : ''}${i === active ? ' active' : ''}`,
      onclick: () => { toggle(o.tag); if (o.create) input.value = ''; input.focus(); },
    }, h('span', { class: 'check', html: o.create ? icon('plus', 14) : o.on ? icon('check', 14) : '' }), h('span', { class: 'l' }, o.label), o.count ? h('span', { class: 'n' }, String(o.count)) : null))
      : [h('div', { class: 'none' }, input.value.trim() ? 'Tags use letters, digits, - . _' : 'Type to create your first tag.')]));
  }

  input.addEventListener('input', () => { active = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    const opts = options();
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, opts.length - 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); draw(); }
    else if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const o = opts[active];
      if (o) { toggle(o.tag); input.value = ''; active = 0; }
    } else if (e.key === 'Backspace' && !input.value && nb.tags.length) toggle(nb.tags.at(-1));
  });

  // Every change is saved as it is made, so the only button closes the dialog.
  dlgRef = formDialog({ title: 'Tags', sub: nb.title, className: 'tag-dlg', submit: 'Done', cancel: '', body: [current, input, list], onSubmit: () => true });
  draw();
  input.focus();
}

// Lowercase letters, digits and "-": a name that is safe as a directory and in a URL.
const slugOf = (text) => String(text).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');

/**
 * New notebook. Leads with the title; the name on disk follows it until the reader edits that name.
 * opts: { name? (an empty folder that becomes the notebook: its name is fixed), inFolder? (folder to create it in) }
 */
async function newNotebook({ name = '', inFolder = null } = {}) {
  if (dialogOpen()) return;
  let agents, settings;
  try {
    [{ agents }, settings] = await Promise.all([api.agents(), api.settings()]);
  } catch (err) {
    fail(err);
    return;
  }
  if (dialogOpen()) return;
  const fixedName = !!name;
  // Folders and notebooks cannot share a name, in any place.
  const taken = new Set([...notebooks.map((n) => n.name), ...folders.map((f) => f.name)].map((s) => s.toLowerCase()));
  if (fixedName) taken.delete(name.toLowerCase());
  const freeSlug = (title) => {
    const base = slugOf(title) || 'notebook';
    if (!taken.has(base)) return base;
    for (let i = 2; ; i += 1) { const s = `${base.slice(0, 60)}-${i}`; if (!taken.has(s)) return s; }
  };

  let auto = !fixedName; // the name follows the title until it is edited by hand
  const titleIn = h('input', { name: 'title', id: 'nn-title', type: 'text', maxlength: 120, placeholder: 'e.g. Apache Kafka', autocomplete: 'off' });
  const nameIn = h('input', { name: 'name', type: 'text', maxlength: 64, value: name, class: 'slug-in', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Name on disk' });
  const slugCode = h('code', {}, name);
  const slugView = h('span', { class: 'slug-view' }, 'Saved as ', slugCode,
    fixedName ? null : h('button', { type: 'button', class: 'linkish', onclick: () => { slugView.hidden = true; slugEdit.hidden = false; nameIn.focus(); nameIn.select(); } }, 'change'));
  const slugEdit = h('span', { class: 'slug-edit', hidden: true }, 'Saved as ', nameIn);
  const slugMsg = h('span', { class: 'msg', role: 'alert' });
  const titleMsg = h('span', { class: 'msg', role: 'alert' });
  // The name sits at the end of the label row, so Tab goes from the title straight to the question.
  const slugLine = h('span', { class: 'slug-line', hidden: !fixedName }, slugView, slugEdit);
  const title = {
    el: h('div', { class: 'field' }, h('div', { class: 'lbl-row' }, h('label', { class: 'lbl', for: 'nn-title' }, 'Title'), slugLine), titleIn, titleMsg, slugMsg),
    msg: (text = '') => { titleMsg.textContent = text; titleIn.setAttribute('aria-invalid', String(!!text)); },
  };

  const nameError = () => {
    const v = nameIn.value.trim();
    return nameProblem(v) || (taken.has(v.toLowerCase()) ? `“${v}” is already used by a notebook or folder.` : '');
  };
  titleIn.addEventListener('input', () => {
    title.msg('');
    if (auto) nameIn.value = titleIn.value.trim() ? freeSlug(titleIn.value) : '';
    slugCode.textContent = nameIn.value;
    slugLine.hidden = !nameIn.value && auto;
  });
  nameIn.addEventListener('input', () => {
    auto = false;
    slugCode.textContent = nameIn.value;
    slugMsg.textContent = nameError();
  });

  const msgIn = h('textarea', { name: 'message', rows: 4, placeholder: 'e.g. How does Kafka guarantee ordering, and how do consumer groups work?' });
  const descIn = h('input', { name: 'description', type: 'text', placeholder: 'One line about what this guide covers (optional)', autocomplete: 'off' });
  const SCOPES = [
    ['general', 'General', 'Researches the public internet.'],
    ['org', 'Org', 'Confluence and Teamwork Graph first, then the internet.'],
  ];
  const scopeOpts = h('div', { class: 'scope-opts', role: 'radiogroup', 'aria-label': 'Scope' }, SCOPES.map(([id, label, why]) => h('label', { class: 'scope-opt' },
    h('input', { type: 'radio', name: 'scope', value: id, checked: id === 'general' }),
    h('span', { class: 'l' }, label), h('span', { class: 'why' }, why))));
  const agent = agentPicker(agents, settings.defaultAgent);

  const { form } = formDialog({
    title: 'New notebook', className: 'new-nb', submit: 'Create notebook',
    sub: fixedName ? `Starts the empty folder ${name}` : inFolder ? `In the folder ${inFolder.path}` : '',
    body: [
      title.el,
      field('What do you want to learn first?', msgIn, { hint: 'An agent writes chapter 1 and a learning plan from this. Leave it empty for a blank notebook.' }).el,
      h('div', { class: 'more-fields' },
        field('Description', descIn).el,
        h('div', { class: 'field' }, h('span', { class: 'lbl' }, 'Scope'), scopeOpts),
        field('Agent', agent.select).el, agent.note),
    ],
    async onSubmit() {
      const body = {
        name: nameIn.value.trim(), title: titleIn.value.trim(), description: descIn.value.trim(),
        scope: form.elements.scope.value, message: msgIn.value.trim(), agentId: agent.select.value,
        ...(inFolder && { folder: inFolder.path }),
      };
      if (!body.title) { title.msg('Give the notebook a title.'); titleIn.focus(); return false; }
      const problem = nameError();
      if (problem) {
        slugView.hidden = true;
        slugLine.hidden = slugEdit.hidden = false;
        slugMsg.textContent = problem;
        nameIn.focus();
        return false;
      }
      await api.createNotebook(body);
      if (body.message) localStorage.setItem(`h2g2:agent:${body.name}`, body.agentId);
      location.href = nbHref(body);
      return 'busy';
    },
  });
  titleIn.focus();
}

/** Create an empty folder. In a folder view it is created inside that folder (when nesting is allowed). */
function newFolder(parent = null) {
  if (dialogOpen()) return;
  const nameIn = h('input', { name: 'name', type: 'text', placeholder: 'e.g. databases', autocomplete: 'off', spellcheck: 'false', maxlength: 64 });
  const name = field('Name', nameIn);
  nameIn.addEventListener('input', () => name.msg(nameIn.value.trim() ? nameProblem(nameIn.value.trim()) : ''));
  formDialog({
    title: 'New folder', sub: parent ? `Inside ${parent.path}` : '', submit: 'Create folder',
    body: [name.el, h('p', { class: 'hint' }, 'A folder holds notebooks from any place: Local, Saved and Shared notebooks can all live in the same folder.')],
    async onSubmit() {
      const problem = nameProblem(nameIn.value.trim());
      if (problem) { name.msg(problem); nameIn.focus(); return false; }
      const made = await api.createFolder({ name: nameIn.value.trim(), parent: parent?.path || '' });
      toast(`Created folder “${made.path}”`);
      await refresh();
      return true;
    },
  });
  nameIn.focus();
}

/** Rename a folder. The directory is renamed in every place that has it (Local, Saved, Shared). */
function renameFolderDialog(f) {
  const nameIn = h('input', { name: 'name', type: 'text', value: f.name, autocomplete: 'off', spellcheck: 'false', maxlength: 64 });
  const name = field('Name', nameIn);
  nameIn.addEventListener('input', () => name.msg(nameIn.value.trim() ? nameProblem(nameIn.value.trim()) : ''));
  const where = f.places?.length ? f.places.map((p) => PLACE_LABEL[p]).join(', ') : 'Local';
  formDialog({
    title: 'Rename folder', sub: f.path, submit: 'Rename',
    body: [name.el, h('p', { class: 'hint' }, `Renamed everywhere the folder exists: ${where}. Notebooks keep their names and links. Saved and Shared copies show up as changes to sync. Not allowed while an agent is working in one of its notebooks.`)],
    async onSubmit() {
      const next = nameIn.value.trim();
      const problem = nameProblem(next);
      if (problem) { name.msg(problem); nameIn.focus(); return false; }
      if (next === f.name) return true;
      const r = await api.renameFolder({ path: f.path, name: next });
      // If this folder (or one inside it) is the one on screen, follow it to its new path.
      const open = decodeURIComponent(location.hash).replace(/^#folder\//, '');
      if (location.hash.startsWith('#folder/') && (open === r.from || open.startsWith(`${r.from}/`))) location.hash = `#folder/${r.path}${open.slice(r.from.length)}`;
      toast(`Renamed folder “${r.from}” to “${r.path}”`);
      await refresh();
      return true;
    },
  });
  nameIn.focus();
  nameIn.select();
}

// ---------- tiles and their menus ----------
function notebookMenu(nb) {
  const remote = nb.place && nb.place !== 'local';
  const busy = syncing.has(nb.name);
  return [
    nb.initialized
      ? { label: 'Open', icon: 'book', onSelect: () => { location.href = nbHref(nb); } }
      : { label: 'Start this notebook…', icon: 'plus', onSelect: () => newNotebook({ name: nb.name }) },
    nb.initialized && { label: 'Open in new window', icon: 'window', onSelect: () => openWindow(nbHref(nb)) },
    'separator',
    nb.initialized && { label: 'Edit title and description…', icon: 'pen', onSelect: () => editDialog(nb) },
    { label: 'Tags…', icon: 'tag', onSelect: () => tagDialog(nb) },
    { label: 'Move…', icon: 'folder', onSelect: () => moveDialog(nb) },
    remote && { label: 'Sync now', icon: 'sync', shortcut: busy ? 'syncing…' : nb.dirty ? '' : 'up to date', disabled: busy || !nb.dirty, onSelect: () => syncNow(nb) },
    isDesktop && { label: isMac ? 'Show in Finder' : 'Show in file manager', icon: 'folder-open', onSelect: () => revealNotebook(nb.name) },
    'separator',
    { label: nb.archived ? 'Unarchive' : 'Archive', icon: nb.archived ? 'unarchive' : 'archive', onSelect: () => setArchived(nb, !nb.archived) },
  ];
}

/** inside: the menu in the folder's own view, where "Open" would go nowhere. */
function folderMenu(f, { inside = false } = {}) {
  return [
    !inside && { label: 'Open', icon: 'folder-open', onSelect: () => { location.hash = folderHash(f); } },
    { label: 'New notebook here…', icon: 'plus', onSelect: () => newNotebook({ inFolder: f }) },
    'separator',
    { label: 'Rename…', icon: 'pen', onSelect: () => renameFolderDialog(f) },
    f.empty && { label: 'Delete folder', icon: 'trash', danger: true, onSelect: () => removeFolder(f) },
  ];
}

/** The one "⋯" button on a tile: shown on hover and keyboard focus (always on touch); the same menu opens on right-click. */
function moreBtn(label, key, items) {
  const b = h('button', {
    class: 'cover-more', type: 'button', 'aria-label': label, 'aria-haspopup': 'menu', 'data-fk': key, html: icon('more', 18),
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); menu(b, items(), { align: 'end' }); },
  });
  return b;
}

// Local is the default place, so only Saved and Shared covers get a chip. It doubles as the sync status.
function placeChip(nb) {
  if (!nb.place || nb.place === 'local') return null;
  const label = PLACE_LABEL[nb.place];
  if (syncing.has(nb.name)) return h('span', { class: `place-chip ${nb.place} busy`, role: 'status' }, h('span', { class: 'spinner' }), 'Syncing');
  if (nb.dirty) {
    return h('button', {
      type: 'button', class: `place-chip ${nb.place} dirty`, 'data-fk': `sync:${nb.name}`, 'aria-label': `${label}: sync ${nb.title} now`,
      'data-tip': `Changes to sync. Click to commit and push to the ${nb.place} repo.`, onclick: () => syncNow(nb),
    }, h('span', { class: 'dot' }), label);
  }
  return h('span', { class: `place-chip ${nb.place}`, 'data-tip': `${label} notebook · in sync` }, label);
}

// Tags under a cover stay on about one line: the first few (selected ones first), then "+N" for the rest.
const TAG_ROW_CHARS = 16;
function tagRow(nb) {
  const all = [...(nb.tags || [])].sort((a, b) => selected.has(b) - selected.has(a));
  let room = TAG_ROW_CHARS;
  const shown = all.filter((t, i) => { room -= t.length + 1; return i === 0 || room >= 0; });
  const rest = all.length - shown.length;
  return h('div', { class: 'cover-tags' },
    shown.map((t) => h('span', { class: 'tag-wrap' },
      h('button', {
        class: `tag${selected.has(t) ? ' on' : ''}`, type: 'button', 'data-fk': `tag:${nb.name}:${t}`, 'aria-pressed': String(selected.has(t)),
        'data-tip': selected.has(t) ? `Stop filtering by #${t}` : `Show notebooks tagged #${t}`, onclick: () => toggleFilter(t),
      }, `#${t}`),
      h('button', {
        class: 'tag-x', type: 'button', 'data-tip': `Remove #${t}`, 'aria-label': `Remove tag ${t} from ${nb.title}`,
        html: icon('close', 10), onclick: (e) => { e.stopPropagation(); removeTag(nb, t); },
      }))),
    h('button', {
      class: `tag add${rest ? ' more' : ''}`, type: 'button', 'data-fk': `tags:${nb.name}`, 'data-tip': rest ? `${plural(rest, 'more tag')} · edit tags` : 'Tags…',
      'aria-label': `Edit tags for ${nb.title}`, onclick: () => tagDialog(nb), html: rest ? `+${rest}` : icon('plus', 13),
    }));
}

/** showFolder: in flat results (search, tag filter, Archived) the line under the cover also says which folder it is in. */
function notebookTile(nb, { showFolder = false } = {}) {
  const pr = progressOf(nb);
  const status = nb.initialized ? pr.label : 'Empty folder';
  let link;
  if (nb.initialized) {
    const [c1, c2] = colorsFor(nb.name);
    link = h('a', { class: 'cover', href: nbHref(nb), 'data-fk': `nb:${nb.name}`, style: { '--c1': c1, '--c2': c2 } },
      h('span', { class: 'band' }),
      h('div', { class: 'label' }, h('div', { class: 't' }, nb.title), nb.description ? h('div', { class: 'd' }, nb.description) : null),
      h('div', { class: 'foot' },
        h('span', {}, nb.chapterCount ? plural(nb.chapterCount, 'chapter') : ''),
        h('span', { class: 'sc' }, nb.scope === 'org' ? 'Org' : 'General')),
      h('div', { class: 'prog', role: 'progressbar', 'aria-label': pr.label, 'aria-valuemin': '0', 'aria-valuemax': String(pr.total), 'aria-valuenow': String(pr.read) },
        h('i', { style: { '--p': String(pr.fraction) } })));
  } else {
    // A directory without notebook.json: it becomes a notebook when the reader starts it.
    link = h('a', { class: 'cover blank', href: '#', 'data-fk': `nb:${nb.name}`, onclick: (e) => { e.preventDefault(); newNotebook({ name: nb.name }); } },
      h('div', { class: 't' }, nb.name),
      h('div', { class: 'plus' }, h('span', { html: icon('plus', 15) }), 'Start this notebook'));
  }
  const wrap = h('div', { class: 'cover-wrap', 'data-nb': nb.name, draggable: nb.archived ? null : 'true' },
    link, placeChip(nb), moreBtn(`Actions for ${nb.title}`, `more:${nb.name}`, () => notebookMenu(nb)),
    showFolder && nb.folder
      ? h('div', { class: 'under' }, h('span', { html: icon('folder', 13) }), h('span', { class: 'in' }, `${nb.folder} · ${status}`))
      : h('div', { class: `under${pr.done ? ' done' : ''}` }, pr.done ? h('span', { html: icon('check', 13) }) : null, status),
    tagRow(nb));
  onContextMenu(wrap, (e) => (e.target.closest('.cover-tags') ? null : notebookMenu(nb)));
  return wrap;
}

function folderTile(f, members) {
  const minis = members.slice(0, 3).map((n) => { const [c1, c2] = colorsFor(n.name); return h('i', { style: { '--c1': c1, '--c2': c2 } }); });
  const hiddenCount = f.notebooks - members.length; // archived notebooks stay in their folder
  const count = f.empty ? 'Empty' : `${plural(members.length, 'notebook')}${hiddenCount > 0 ? ` · ${hiddenCount} archived` : ''}`;
  const wrap = h('div', { class: 'cover-wrap', 'data-folder': f.path, 'data-drop': f.path },
    h('a', { class: 'folder-tile', href: folderHash(f), 'data-fk': `folder:${f.path}`, 'aria-label': `Folder ${f.name}, ${count}` },
      h('span', { class: 'f-back' }),
      h('span', { class: 'f-stack' }, minis),
      h('span', { class: 'f-front' }, h('span', { class: 'fname' }, f.name), h('span', { class: 'fcount' }, count))),
    moreBtn(`Actions for the folder ${f.name}`, `more-folder:${f.path}`, () => folderMenu(f)));
  onContextMenu(wrap, () => folderMenu(f));
  return wrap;
}

// One quiet way to start a notebook from the shelf itself; the primary button is in the toolbar.
function newTile(here) {
  return h('div', { class: 'cover-wrap' },
    h('a', { class: 'cover new', href: '#', 'data-fk': 'new', onclick: (e) => { e.preventDefault(); newNotebook({ inFolder: here }); } },
      h('span', { class: 'ring', html: icon('plus', 20) }), h('span', {}, 'New notebook')));
}

const skeletonTiles = () => Array.from({ length: 5 }, () => h('div', { class: 'cover-wrap sk', 'aria-hidden': 'true' },
  h('div', { class: 'cover-skel skeleton' }), h('div', { class: 'under' }, h('span', { class: 'skeleton sk-line' }))));

// ---------- empty states ----------
const pill = (label, onclick, { primary = false, glyph = '' } = {}) => h('button', { type: 'button', class: `pill${primary ? ' primary big' : ''}`, onclick },
  glyph ? h('span', { html: icon(glyph, 15) }) : null, label);

function emptyState({ glyph, title, text, actions = [], className = '' }) {
  return h('div', { class: `shelf-empty${className ? ` ${className}` : ''}` },
    h('span', { class: 'art-icon', html: icon(glyph, 26) }),
    h('h2', {}, title),
    text ? h('p', {}, text) : null,
    actions.filter(Boolean).length ? h('div', { class: 'row' }, actions) : null);
}

function welcomeState() {
  const art = h('div', { class: 'art-books', 'aria-hidden': 'true' },
    [['#f6c56b', '#e89a3c'], ['#6aa8f7', '#4f6bed'], ['#f28b66', '#e0566a']].map(([c1, c2]) => h('i', { style: { '--c1': c1, '--c2': c2 } })));
  return h('div', { class: 'shelf-empty welcome' }, art,
    h('h2', {}, 'Don’t panic.'),
    h('p', {}, 'H2G2 turns a question into a living notebook: an agent writes the first chapter and a learning plan, and you steer what comes next.'),
    h('div', { class: 'row' }, pill('New notebook', () => newNotebook(), { primary: true, glyph: 'plus' })),
    h('p', { class: 'alt' }, 'Reading a free book in Cmux? ',
      h('button', { type: 'button', class: 'linkish', onclick: openFreeBook }, 'Write a lesson from the page'), ' you have open.'));
}

// ---------- views ----------
const $notices = h('div', { class: 'place-notices' });
const $title = h('nav', { class: 'lib-title', 'aria-label': 'Location' });
const segBtn = (label, hash) => {
  const n = h('span', { class: 'n' });
  return { n, el: h('button', { type: 'button', onclick: () => { location.hash = hash; } }, label, n) };
};
const $segActive = segBtn('Notebooks', '');
const $segArchived = segBtn('Archived', '#archived');
const $view = h('div', { class: 'seg lib-view', role: 'group', 'aria-label': 'Library view' }, $segActive.el, $segArchived.el);
const $search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search notebooks', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search' });
const $searchClear = h('button', { type: 'button', class: 'clear', 'aria-label': 'Clear search', hidden: true, html: icon('close', 13), onclick: () => { clearFilters({ tags: false }); $search.focus(); } });
const $searchBox = h('div', { class: 'lib-search', role: 'search' }, h('span', { class: 'ic', html: icon('search', 15) }), $search, h('kbd', {}, '/'), $searchClear);
const $sortLabel = h('span', {});
const $sort = h('button', { type: 'button', class: 'tbtn lib-sort', 'aria-haspopup': 'menu', 'data-tip': 'Sort notebooks', onclick: () => sortMenu() },
  h('span', { class: 'ic', html: icon('sort', 16) }), $sortLabel, h('span', { class: 'ic chev', html: icon('chevron-down', 13) }));
const $head = h('div', { class: 'lib-head' }, $title, $view, $searchBox, $sort);
const $filter = h('div', { class: 'tag-filter', role: 'group', 'aria-label': 'Filter by tag', hidden: true });
const $continue = h('section', { class: 'lib-continue', 'aria-label': 'Continue reading', hidden: true });
const $shelfLabel = h('h2', { class: 'sec-label', hidden: true }, 'All notebooks');
const $shelf = h('div', { class: 'shelf' });

function sortMenu() {
  menu($sort, [{ heading: 'Sort by' }, ...Object.entries(SORTS).map(([id, s]) => ({ label: s.label, checked: sortBy === id, onSelect: () => setSort(id) }))], { align: 'end' });
}

/** What the current URL, search and tag filter show: the view, the folder, and the notebooks and folders on the shelf. */
function viewState() {
  const archivedAll = notebooks.filter((n) => n.archived);
  const activeAll = notebooks.filter((n) => !n.archived);
  const v = view();
  const here = v === 'active' ? currentFolder() : null;
  const q = query.trim();
  const filtering = !!q || selected.size > 0;
  // Everything the view could show. A search or tag filter looks through sub-folders too, so its results are flat.
  const inFolder = (n) => n.folder === here.path || n.folder?.startsWith(`${here.path}/`);
  const reach = v === 'archived' ? archivedAll : here ? activeAll.filter(inFolder) : activeAll;
  const scope = filtering || v === 'archived' ? reach : reach.filter((n) => (n.folder || '') === (here?.path || ''));
  const tagged = selected.size ? scope.filter((n) => (n.tags || []).some((t) => selected.has(t))) : scope;
  const shown = sortNotebooks(q ? tagged.filter(matcher(q)) : tagged);
  const below = folders.filter((f) => (here ? f.parent === here.path : !f.parent));
  const subfolders = v === 'archived' || selected.size ? [] : q ? below.filter((f) => f.name.toLowerCase().includes(q.toLowerCase())) : below;
  return { v, here, q, filtering, reach, shown, subfolders, archivedAll, activeAll };
}

function renderNotices() {
  const sig = JSON.stringify(places.notices || []);
  if ($notices.dataset.sig === sig) return;
  $notices.dataset.sig = sig;
  $notices.replaceChildren(...(places.notices || []).map((n) => h('div', { class: 'place-notice', role: 'alert' },
    h('span', { class: 'ic', html: icon('warning', 18) }),
    h('span', { class: 'msg' }, n.message),
    h('a', { class: 'pill', href: '/settings' }, 'Open Settings'))));
}

function renderHead(st) {
  const sig = JSON.stringify([st.v, st.here?.path || '']);
  if ($title.dataset.sig !== sig) {
    $title.dataset.sig = sig;
    if (st.here) {
      // Library › <parent> › <folder>. The links are also drop targets: drag a cover onto one to move it out.
      const trail = st.here.path.split('/');
      $title.replaceChildren(
        h('a', { class: 'up', href: '#', 'data-drop': '', 'data-fk': 'crumb:' }, 'Library'),
        ...trail.flatMap((part, i) => {
          const p = trail.slice(0, i + 1).join('/');
          const sep = h('span', { class: 'sep', html: icon('chevron-right', 16) });
          return [sep, i === trail.length - 1 ? h('h1', {}, part) : h('a', { class: 'up', href: folderHash({ path: p }), 'data-drop': p, 'data-fk': `crumb:${p}` }, part)];
        }),
        h('button', {
          type: 'button', class: 'tbtn icon', 'aria-label': `Actions for the folder ${st.here.name}`, 'aria-haspopup': 'menu', 'data-tip': 'Folder actions', 'data-fk': 'folder-more', html: icon('more'),
          onclick: (e) => { const f = currentFolder(); if (f) menu(e.currentTarget, folderMenu(f, { inside: true })); },
        }));
    } else {
      $title.replaceChildren(h('h1', {}, 'Library'));
    }
    document.title = st.here ? `${st.here.name} · H2G2 Library` : 'H2G2 · Library';
  }
  $view.hidden = !!st.here;
  $segActive.el.classList.toggle('on', st.v === 'active');
  $segArchived.el.classList.toggle('on', st.v === 'archived');
  $segActive.el.setAttribute('aria-pressed', String(st.v === 'active'));
  $segArchived.el.setAttribute('aria-pressed', String(st.v === 'archived'));
  $segActive.n.textContent = String(st.activeAll.length);
  $segArchived.n.textContent = String(st.archivedAll.length);
  $search.placeholder = st.here ? `Search in ${st.here.name}` : st.v === 'archived' ? 'Search archived' : 'Search';
  $searchBox.classList.toggle('has-text', !!query);
  $searchClear.hidden = !query;
  $sortLabel.textContent = SORTS[sortBy].short;
  // A library with nothing in it needs no search, sort or tabs: the welcome state stands alone.
  $head.classList.toggle('bare', loaded && !notebooks.length && !folders.length && st.v === 'active');
}

function renderFilter(st) {
  const counts = tagCounts(st.reach);
  for (const t of selected) if (!counts.has(t)) counts.set(t, 0); // keep selected chips visible so they can be cleared
  $filter.hidden = !counts.size;
  if (!counts.size) { $filter.replaceChildren(); return; }
  const chips = [...counts.keys()].sort().map((t) => h('button', {
    type: 'button', class: `tag${selected.has(t) ? ' on' : ''}`, 'aria-pressed': String(selected.has(t)), 'data-fk': `filter:${t}`, onclick: () => toggleFilter(t),
  }, `#${t}`, h('span', { class: 'n' }, String(counts.get(t)))));
  const left = $filter.querySelector('.tag-scroll')?.scrollLeft || 0;
  const scroller = h('div', { class: 'tag-scroll' }, chips);
  const parts = [h('span', { class: 'lbl', 'data-tip': 'Filter by tag: notebooks with any selected tag', html: icon('tag', 15) }), scroller];
  if (selected.size) parts.push(h('button', { type: 'button', class: 'tag clear', 'data-fk': 'filter-clear', onclick: () => clearFilters({ search: false }) }, 'Clear'));
  $filter.replaceChildren(...parts);
  scroller.scrollLeft = left;
}

/** Up to three notebooks the reader opened last, each linking to the page they were on. Root view only. */
function renderContinue(st) {
  const rec = recents();
  const list = st.v === 'active' && !st.here && !st.filtering
    ? st.activeAll.filter((n) => n.initialized && rec.has(n.name)).sort((a, b) => rec.get(b.name).at - rec.get(a.name).at).slice(0, 3)
    : [];
  $continue.hidden = !list.length;
  $shelfLabel.hidden = !list.length;
  const sig = JSON.stringify(list.map((n) => [n.name, n.title, rec.get(n.name), progressOf(n)]));
  if ($continue.dataset.sig === sig) return;
  $continue.dataset.sig = sig;
  if (!list.length) { $continue.replaceChildren(); return; }
  $continue.replaceChildren(
    h('h2', { class: 'sec-label' }, 'Continue reading'),
    h('div', { class: 'cont-row' }, list.map((n) => {
      const [c1, c2] = colorsFor(n.name);
      const pr = progressOf(n);
      const r = rec.get(n.name);
      return h('a', { class: 'cont-card', href: `${nbHref(n)}${r.hash}`, 'data-fk': `cont:${n.name}`, style: { '--c1': c1, '--c2': c2 } },
        h('span', { class: 'mini' }),
        h('span', { class: 'txt' },
          h('span', { class: 't' }, n.title),
          h('span', { class: 'm' }, `${pr.label} · ${ago(r.at)}`),
          h('span', { class: 'bar' }, h('i', { style: { '--p': String(pr.fraction) } }))),
        h('span', { class: 'go', html: icon('chevron-right', 16) }));
    })));
}

// Tiles are kept between renders while what they show is unchanged, so a refresh does not flicker or drop hover and focus.
const tileCache = new Map(); // key -> { sig, el }
function cachedTile(used, key, sig, build) {
  used.add(key);
  const hit = tileCache.get(key);
  if (hit?.sig === sig) return hit.el;
  const el = build();
  tileCache.set(key, { sig, el });
  return el;
}

/** Make `parent`'s children equal `nodes`, moving and removing only what differs (nodes already in place are not touched). */
function reconcile(parent, nodes) {
  let ref = parent.firstChild;
  for (const node of nodes) {
    if (node === ref) ref = ref.nextSibling;
    else parent.insertBefore(node, ref);
  }
  while (ref) { const next = ref.nextSibling; ref.remove(); ref = next; }
}

function shelfNodes(st) {
  if (loadError) {
    return [emptyState({ glyph: 'warning', title: 'The library did not load', text: `${loadError}. Check that H2G2 is still running, then try again.`, actions: [pill('Try again', () => refresh({ force: true }), { glyph: 'reset' })] })];
  }
  if (!loaded) return skeletonTiles();
  if (st.v === 'active' && !st.here && !notebooks.length && !folders.length) return [welcomeState()];

  const used = new Set();
  const flat = st.filtering || st.v === 'archived';
  const tiles = [
    ...st.subfolders.map((f) => {
      const members = st.activeAll.filter((n) => n.folder === f.path);
      return cachedTile(used, `folder:${f.path}`, JSON.stringify([f, members.map((n) => n.name)]), () => folderTile(f, members));
    }),
    ...st.shown.map((nb) => cachedTile(used, `nb:${nb.name}`,
      JSON.stringify([nb, localStorage.getItem(`h2g2:progress:${nb.name}`), syncing.has(nb.name), (nb.tags || []).filter((t) => selected.has(t)), flat]),
      () => notebookTile(nb, { showFolder: flat }))),
  ];
  const extra = [];
  if (tiles.length && !st.filtering && st.v === 'active') extra.push(cachedTile(used, `new:${st.here?.path || ''}`, '', () => newTile(st.here)));
  for (const key of tileCache.keys()) if (!used.has(key)) tileCache.delete(key);

  if (!tiles.length) return [emptyFor(st)];
  // A search in Notebooks says when Archived has matches too, and the other way round.
  const other = otherViewMatches(st);
  if (other) extra.push(h('p', { class: 'shelf-note' }, h('button', { type: 'button', class: 'linkish', onclick: () => showOtherView(st) }, `${matches(other)} in ${otherViewName(st)}`)));
  return [...tiles, ...extra];
}

const otherViewName = (st) => (st.v === 'archived' ? 'Notebooks' : 'Archived');
function otherViewMatches(st) {
  if (!st.q || st.here) return 0;
  const hit = matcher(st.q);
  const tagged = (n) => !selected.size || (n.tags || []).some((t) => selected.has(t));
  return (st.v === 'archived' ? st.activeAll : st.archivedAll).filter((n) => hit(n) && tagged(n)).length;
}
const showOtherView = (st) => { location.hash = st.v === 'archived' ? '' : '#archived'; };

function emptyFor(st) {
  if (st.filtering) {
    const tags = [...selected].map((t) => `#${t}`).join(' or ');
    const where = st.here ? ` in ${st.here.name}` : st.v === 'archived' ? ' in Archived' : '';
    const what = st.q && selected.size ? `“${st.q}” tagged ${tags}` : st.q ? `“${st.q}”` : `the tag${selected.size === 1 ? '' : 's'} ${tags}`;
    const other = otherViewMatches(st);
    return emptyState({
      glyph: st.q ? 'search' : 'tag', title: 'No notebooks found', text: `Nothing${where} matches ${what}.`,
      actions: [
        st.q ? pill('Clear search', () => clearFilters({ tags: false })) : null,
        selected.size ? pill('Clear tag filter', () => clearFilters({ search: false })) : null,
        st.here ? pill('Search the whole library', () => { location.hash = ''; }) : null,
        other ? pill(`Show ${matches(other)} in ${otherViewName(st)}`, () => showOtherView(st)) : null,
      ],
    });
  }
  if (st.v === 'archived') {
    return emptyState({
      glyph: 'archive', title: 'Nothing archived',
      text: 'Archive a notebook from its ⋯ menu to take it off the shelf without deleting it. It waits here until you restore it.',
      actions: [pill('Back to notebooks', () => { location.hash = ''; })],
    });
  }
  if (st.here) {
    return emptyState({
      glyph: 'folder-open', title: 'This folder is empty',
      text: 'Start a notebook here, or move one in: drag a cover onto the folder, or use Move… in a notebook’s ⋯ menu.',
      actions: [pill('New notebook here', () => newNotebook({ inFolder: st.here }), { primary: true, glyph: 'plus' })],
    });
  }
  // Notebooks exist, but all of them are archived.
  return emptyState({
    glyph: 'shelf', title: 'The shelf is empty', text: 'Every notebook is archived. Start a new one, or restore one from the archive.',
    actions: [pill('New notebook', () => newNotebook(), { primary: true, glyph: 'plus' }), pill(`Show ${st.archivedAll.length} archived`, () => { location.hash = '#archived'; })],
  });
}

/** Run a re-render and put keyboard focus back on the same control when its element was replaced. */
function keepingFocus(fn) {
  const key = document.activeElement?.closest?.('[data-fk]')?.dataset.fk;
  fn();
  if (key == null || document.activeElement?.closest?.('[data-fk]')) return;
  document.querySelector(`[data-fk="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function render() {
  keepingFocus(() => {
    const st = viewState();
    renderNotices();
    renderHead(st);
    renderFilter(st);
    renderContinue(st);
    reconcile($shelf, shelfNodes(st));
    $shelf.setAttribute('aria-busy', String(!loaded && !loadError));
  });
}

async function refresh({ force = false } = {}) {
  try {
    const [list, pl, fl] = await Promise.all([api.notebooks(), api.places(), api.folders()]);
    const data = JSON.stringify([list, pl, fl]);
    // The window regained focus or the timer fired and nothing changed: leave the page exactly as it is.
    if (loaded && !force && data === lastData) return;
    lastData = data;
    // Unchanged notebooks keep their object, so tiles (and the handlers inside them) stay valid and are reused.
    const old = new Map(notebooks.map((n) => [n.name, n]));
    notebooks = list.map((n) => { const o = old.get(n.name); return o && JSON.stringify(o) === JSON.stringify(n) ? o : n; });
    places = pl;
    folders = fl.folders;
    maxDepth = fl.maxDepth;
    loaded = true;
    loadError = '';
    render();
  } catch (err) {
    if (loaded) { fail(err); return; }
    loadError = err.message;
    render();
  }
}

// ---------- keyboard and drag ----------
const shelfTiles = () => $$('a.cover, a.folder-tile', $shelf);

/** The tile an arrow key leads to: next or previous in reading order, or the nearest one in the row above or below. */
function neighbour(list, cur, key) {
  const i = list.indexOf(cur);
  if (key === 'ArrowRight') return list[i + 1];
  if (key === 'ArrowLeft') return list[i - 1];
  if (key === 'Home') return list[0];
  if (key === 'End') return list.at(-1);
  const r = cur.getBoundingClientRect();
  const down = key === 'ArrowDown';
  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    const q = el.getBoundingClientRect();
    const dy = down ? q.top - r.top : r.top - q.top;
    if (dy < 8) continue; // same row, or the wrong direction
    const score = dy * 10 + Math.abs(q.left + q.width / 2 - (r.left + r.width / 2));
    if (score < bestScore) { best = el; bestScore = score; }
  }
  return best;
}

function focusTile(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  // Keep the whole tile (cover, progress line and tags) clear of the fixed toolbar.
  el.closest('.cover-wrap')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function shelfKeys(e) {
  const wrap = e.target.closest?.('.cover-wrap');
  if (!wrap) return;
  if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
    const more = wrap.querySelector('.cover-more');
    if (more) { e.preventDefault(); more.click(); }
    return;
  }
  if (!e.target.matches('a.cover, a.folder-tile') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  focusTile(neighbour(shelfTiles(), e.target, e.key));
}

function searchKeys(e) {
  if (e.key === 'Escape') {
    // Escape clears the search first; with nothing to clear it leaves the field.
    e.preventDefault();
    if (query) clearFilters({ tags: false }); else $search.blur();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    focusTile(shelfTiles()[0]);
  } else if (e.key === 'Enter' && query.trim()) {
    shelfTiles().find((el) => !el.classList.contains('new'))?.click();
  }
}

// Drag a cover onto a folder tile (or onto a breadcrumb link) to move the notebook there.
const DRAG_TYPE = 'application/x-h2g2-notebook';
let dragged = null;
let dropOn = null;
function setDropTarget(el) {
  if (dropOn === el) return;
  dropOn?.classList.remove('drop');
  dropOn = el;
  dropOn?.classList.add('drop');
}
function dropTargetOf(e) {
  const el = e.target instanceof Element ? e.target.closest('[data-drop]') : null;
  if (!dragged || !el) return null;
  const nb = notebooks.find((n) => n.name === dragged);
  return nb && (nb.folder || '') !== el.dataset.drop ? el : null; // no drop on the folder it is already in
}
function wireDrag() {
  $shelf.addEventListener('dragstart', (e) => {
    const wrap = e.target instanceof Element ? e.target.closest('.cover-wrap[data-nb][draggable]') : null;
    if (!wrap) return;
    dragged = wrap.dataset.nb;
    e.dataTransfer.setData(DRAG_TYPE, dragged);
    e.dataTransfer.effectAllowed = 'move';
    wrap.classList.add('dragging');
    document.body.classList.add('dragging-nb');
  });
  document.addEventListener('dragover', (e) => {
    const target = dropTargetOf(e);
    setDropTarget(target);
    if (!target) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  document.addEventListener('drop', (e) => {
    const target = dropTargetOf(e);
    if (!target) return;
    e.preventDefault();
    const nb = notebooks.find((n) => n.name === dragged);
    if (nb) moveToFolder(nb, target.dataset.drop);
  });
  document.addEventListener('dragend', () => {
    setDropTarget(null);
    dragged = null;
    document.body.classList.remove('dragging-nb');
    for (const el of $$('.cover-wrap.dragging')) el.classList.remove('dragging');
  });
}

// ---------- boot ----------
function toolbar() {
  const tipKey = (id) => shortcutLabel(COMMANDS.find((c) => c.id === id));
  return h('header', { class: 'toolbar' },
    h('span', { class: 'wordmark' }, h('span', { class: 'mark', 'aria-hidden': 'true' }), 'H2G2'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'tbtn icon', type: 'button', 'data-tip': 'Lesson from a free book', 'aria-label': 'Lesson from a free book', onclick: openFreeBook, html: icon('book') }),
    h('button', { class: 'tbtn icon', type: 'button', 'data-tip': 'New folder', 'data-tip-key': tipKey('new-folder'), 'aria-label': 'New folder', onclick: () => runNewFolder(), html: icon('folder-plus') }),
    h('button', { class: 'tbtn primary keep-label', type: 'button', 'data-tip': 'New notebook', 'data-tip-key': tipKey('new-notebook'), onclick: () => newNotebook({ inFolder: currentFolder() }), html: `${icon('plus')}<span>New notebook</span>` }),
    h('a', { class: 'tbtn icon', href: '/settings', 'data-tip': 'Settings', 'data-tip-key': shortcutLabel('mod+,'), 'aria-label': 'Settings', html: icon('gear') }));
}

function runNewFolder() {
  const f = currentFolder();
  newFolder(f && canNest(f) ? f : null);
}

function focusSearch() {
  $search.focus();
  $search.select();
}

const idle = () => !dialogOpen();
const COMMANDS = [
  { id: 'new-notebook', title: 'New notebook…', group: 'Library', icon: 'plus', shortcut: ['mod+n', 'n'], when: idle, run: () => newNotebook({ inFolder: currentFolder() }) },
  { id: 'new-folder', title: 'New folder…', group: 'Library', icon: 'folder-plus', shortcut: ['mod+shift+n', 'shift+n'], when: idle, run: runNewFolder },
  { id: 'free-book', title: 'Lesson from a free book…', group: 'Library', icon: 'book', keywords: 'cmux lean lesson', when: idle, run: openFreeBook },
  { id: 'library-search', title: 'Search notebooks', group: 'Library', icon: 'search', shortcut: ['/', 'mod+f'], keywords: 'find filter', when: () => idle() && !$head.classList.contains('bare'), run: focusSearch },
  { id: 'library-notebooks', title: 'Show notebooks', group: 'Library', icon: 'shelf', when: () => view() === 'archived', run: () => { location.hash = ''; } },
  { id: 'library-archived', title: 'Show archived notebooks', group: 'Library', icon: 'archive', when: () => view() !== 'archived', run: () => { location.hash = '#archived'; } },
  ...Object.entries(SORTS).map(([id, s]) => ({ id: `library-sort-${id}`, title: `Sort by: ${s.label}`, group: 'Library', icon: 'sort', keywords: 'order', when: () => sortBy !== id, run: () => setSort(id) })),
  { id: 'library-clear-filters', title: 'Clear search and tag filter', group: 'Library', icon: 'x-circle', when: () => !!query || selected.size > 0, run: () => clearFilters() },
];

async function boot() {
  registerCommands(COMMANDS);
  document.body.append(toolbar(), h('main', { class: 'library' }, $notices, $head, $filter, $continue, $shelfLabel, $shelf));
  render(); // skeleton covers until the first fetch returns

  $search.addEventListener('input', () => { query = $search.value; render(); });
  $search.addEventListener('keydown', searchKeys);
  $shelf.addEventListener('keydown', shelfKeys);
  // With nothing focused, an arrow key steps onto the shelf.
  document.addEventListener('keydown', (e) => {
    if (document.activeElement !== document.body || dialogOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowRight') return;
    const first = shelfTiles()[0];
    if (first) { e.preventDefault(); focusTile(first); }
  });
  wireDrag();

  let folderBefore = currentFolder()?.path || '';
  window.addEventListener('hashchange', () => {
    // A search belongs to the view it was typed in: opening a folder starts clean.
    const folderNow = currentFolder()?.path || '';
    if (folderNow && folderNow !== folderBefore && query) { query = ''; $search.value = ''; }
    folderBefore = folderNow;
    render();
    window.scrollTo({ top: 0 });
  });
  // Read progress and "recently opened" change in other windows (a notebook open beside the library).
  window.addEventListener('storage', (e) => { if (!e.key || e.key.startsWith('h2g2:progress:') || e.key === 'h2g2:recent') render(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) refresh({ force: true }); });

  await refresh();
  // Sync state follows edits made elsewhere (agents, CLI): refresh when the window regains focus and every 20 s while visible.
  window.addEventListener('focus', () => refresh());
  setInterval(() => { if (!document.hidden && notebooks.some((n) => n.place && n.place !== 'local')) refresh(); }, 20_000);
  commandsReady();
}
boot();
