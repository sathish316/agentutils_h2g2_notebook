// Settings: appearance, ACP agents (default, commands, connection test), saved/shared repos, permissions, a keyboard
// reference and an about page. One section shows at a time; /settings#agents opens a section directly.
// Nothing here re-renders the page after a save: each control updates itself and confirms inline, next to what changed.
import { api } from './api.js';
import { h, $, icon, registerIcons, toast, prefs, PREF_OPTIONS, onPrefsChange } from './util.js';
import { confirmDialog } from './ui.js';
import { registerCommands, runCommand, shortcutLabel, commandsReady } from './commands.js';
import { isMac } from './desktop.js';

registerIcons({ shield: '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6z"/><path d="M9 12l2.2 2.2L15 10.4"/>' });

const splitArgs = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((a) => a.replace(/^["']|["']$/g, ''));
const joinArgs = (a = []) => a.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ');
const envToText = (env = {}) => Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
/** One KEY=value per line -> { env } or { error } naming the first line that is not a pair. */
function parseEnv(text) {
  const env = {};
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) return { error: `“${line.length > 40 ? `${line.slice(0, 40)}…` : line}” is not a KEY=value pair.` };
    env[m[1]] = m[2];
  }
  return { env };
}

// What the server last told us. `status` drives the loading and error states of the sections that need it.
const state = { status: 'loading', error: null, agents: [], settings: null };
/** Run after the agent list was fetched again (another section shows agents too). Cleared when sections are rebuilt. */
const agentListeners = new Set();
async function reloadAgents() {
  state.agents = (await api.agents()).agents;
  for (const fn of agentListeners) fn();
}
const agentName = (id) => state.agents.find((a) => a.id === id)?.name || id;

// ---- small pieces shared by the sections --------------------------------------------------------------
let uidCount = 0;
const uid = (prefix) => `${prefix}-${++uidCount}`;

function btn(label, attrs = {}, iconName = '') {
  return h('button', { type: 'button', ...attrs, class: `btn ${attrs.class || ''}`.trim() },
    iconName ? h('span', { class: 'ic', html: icon(iconName, 15) }) : null, h('span', { class: 'l' }, label));
}
/** Spinner + label while a request runs; the button cannot be pressed again. Returns a function that puts it back. */
function setBusy(button, label) {
  const text = $('.l', button), before = text.textContent, spinner = h('span', { class: 'spinner' });
  button.disabled = true;
  button.classList.add('busy');
  button.prepend(spinner);
  text.textContent = label;
  return () => { spinner.remove(); text.textContent = before; button.classList.remove('busy'); button.disabled = false; };
}

// An inline confirmation ("Saved") or failure, placed next to the control it is about.
const noteTimers = new WeakMap();
const note = () => h('span', { class: 'note', role: 'status' });
function flash(el, text = 'Saved', kind = 'ok') {
  clearTimeout(noteTimers.get(el));
  el.className = `note show ${kind}`;
  el.replaceChildren(h('span', { class: 'ic', html: icon(kind === 'ok' ? 'check' : 'warning', 13) }), h('span', {}, text));
  if (kind === 'ok') noteTimers.set(el, setTimeout(() => { el.className = 'note'; el.replaceChildren(); }, 2600));
}
const chip = (text, kind = '') => h('span', { class: `chip ${kind}`.trim() }, text);

/** PUT a settings patch. True when saved; on failure the message goes into `noteEl` and false comes back. */
async function saveSettings(patch, noteEl, okText = 'Saved') {
  try {
    Object.assign(state.settings, await api.saveSettings(patch));
    if (noteEl && okText) flash(noteEl, okText);
    return true;
  } catch (err) {
    if (noteEl) flash(noteEl, err.message, 'bad');
    return false;
  }
}

/**
 * Radio cards: one native radio per option (arrow keys and screen readers work as usual), drawn as a card.
 * options: [{ value, label, desc?, art?, aria? }]; an option without art gets a radio dot unless `dots` is false.
 * Returns { el, set(value) }.
 */
function choices({ labelledBy, options, value, onPick, className = '', dots = true }) {
  const name = uid('choice');
  const inputs = options.map((o) => h('input', { type: 'radio', name, value: o.value, 'aria-label': o.aria, onchange: () => onPick(o.value) }));
  const set = (v) => { for (const input of inputs) input.checked = input.value === v; };
  set(value);
  const el = h('div', { class: `choices ${className}`.trim(), role: 'radiogroup', 'aria-labelledby': labelledBy },
    options.map((o, i) => h('label', { class: 'choice' }, inputs[i], o.art || (dots ? h('span', { class: 'dot', 'aria-hidden': 'true' }) : null),
      h('span', { class: 'txt' }, h('span', { class: 'l' }, o.label), o.desc ? h('span', { class: 'd' }, o.desc) : null))));
  return { el, set };
}

/** A labelled form field with room for its own error. */
function field(label, control, { hint = '', wide = false } = {}) {
  const id = uid('fld');
  control.id = id;
  const error = h('span', { class: 'err-text', id: `${id}-err` });
  control.addEventListener('input', () => setError(''));
  function setError(message) {
    error.textContent = message;
    if (message) { control.setAttribute('aria-invalid', 'true'); control.setAttribute('aria-describedby', error.id); }
    else { control.removeAttribute('aria-invalid'); control.removeAttribute('aria-describedby'); }
  }
  const el = h('div', { class: `fld${wide ? ' wide' : ''}` }, h('label', { for: id }, label), control, hint ? h('span', { class: 'fld-hint' }, hint) : null, error);
  return { el, control, setError };
}
const TEXT = { type: 'text', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off' };

const setRow = (labelEl, help, control) => h('div', { class: 'set-row' },
  h('div', { class: 'set-label' }, labelEl, help ? h('div', { class: 'd' }, help) : null),
  h('div', { class: 'set-control' }, control));

// ---- Appearance -------------------------------------------------------------------------------------
const THEMES = { auto: 'Match system', light: 'Light', dark: 'Dark' };
const SIZES = { s: ['S', 'Small'], m: ['M', 'Medium'], l: ['L', 'Large'], xl: ['XL', 'Extra large'] };

const miniPage = (theme) => h('span', { class: `mini mini-${theme}` }, h('span', { class: 'sheet' }, h('i'), h('i'), h('i')));
const themeArt = (theme) => h('span', { class: 'thumb', 'aria-hidden': 'true' }, theme === 'auto' ? [miniPage('light'), miniPage('dark')] : miniPage(theme));

function buildAppearance() {
  const groupLabel = (text) => h('div', { class: 'l', id: uid('lbl') }, text);
  const labels = { theme: groupLabel('Theme'), size: groupLabel('Text size') };

  const theme = choices({
    labelledBy: labels.theme.id, className: 'thumbs', value: prefs.theme, onPick: (v) => { prefs.theme = v; },
    options: PREF_OPTIONS.theme.map((v) => ({ value: v, label: THEMES[v] || v, art: themeArt(v) })),
  });
  const size = choices({
    labelledBy: labels.size.id, className: 'segmented', dots: false, value: prefs.textSize, onPick: (v) => { prefs.textSize = v; },
    options: PREF_OPTIONS.textSize.map((v) => ({ value: v, label: SIZES[v]?.[0] || v, aria: SIZES[v]?.[1] })),
  });

  // Both can also change from a notebook's toolbar, the palette or another window.
  onPrefsChange(() => { theme.set(prefs.theme); size.set(prefs.textSize); });

  return h('div', { class: 'set-rows' },
    setRow(labels.theme, 'Light, dark, or whatever the system is using.', theme.el),
    setRow(labels.size, 'For chapter text in the reader.', [size.el,
      h('div', { class: 'sample', 'aria-hidden': 'true' }, h('strong', {}, 'Don’t panic.'),
        h('p', {}, 'Chapter text is set at this size. Pick the one you can read from where you sit, without leaning in.'))]));
}

// ---- Agents -----------------------------------------------------------------------------------------
/** A login hint is either a command ("rovo auth login") or a sentence with `code` in backticks. */
function hintNodes(hint) {
  if (!hint.includes('`')) return [h('code', {}, hint)];
  return hint.split('`').map((part, i) => (i % 2 ? h('code', {}, part) : part));
}

function testResult(r) {
  if (r.ok) {
    const who = r.agentInfo ? `${r.agentInfo.title || r.agentInfo.name || 'Agent'} ${r.agentInfo.version || ''}`.trim() : '';
    const facts = [r.protocolVersion != null ? `ACP v${r.protocolVersion}` : '', who, r.ms != null ? `${r.ms} ms` : ''].filter(Boolean);
    return h('div', { class: 'result ok' }, h('span', { class: 'ic', html: icon('check-circle', 15) }),
      h('span', { class: 't' }, 'Connected'), facts.map((f) => h('span', { class: 'f' }, f)));
  }
  const auth = r.authMethods?.length ? `Sign-in methods: ${r.authMethods.join(', ')}` : '';
  return h('div', { class: 'result bad' }, h('span', { class: 'ic', html: icon('x-circle', 15) }),
    h('div', { class: 'why' },
      h('span', { class: 't' }, r.error ? 'Could not start' : 'Started, but no session'),
      h('pre', { class: 'out', tabindex: '0' }, r.error || r.sessionError || 'The agent did not answer.'),
      r.hint ? h('span', { class: 'f' }, r.hint) : null,
      auth ? h('span', { class: 'f' }, auth) : null));
}

/** The inline form for an agent's command. `agent` null = a new custom agent (adds Id and Name). */
function agentForm({ agent = null, onSaved, onCancel, extra = [] }) {
  const isNew = !agent;
  const f = {
    id: isNew ? field('Id', h('input', { ...TEXT, placeholder: 'my-agent' }), { hint: 'Letters, digits and dashes. It cannot be changed later.' }) : null,
    name: isNew || !agent.builtin ? field('Name', h('input', { ...TEXT, value: agent?.name || '', placeholder: 'Shown in agent menus' })) : null,
    command: field('Command', h('input', { ...TEXT, class: 'mono', value: agent?.command || '', placeholder: 'npx' })),
    args: field('Arguments', h('input', { ...TEXT, class: 'mono', value: joinArgs(agent?.args), placeholder: '-y my-acp-agent' })),
    env: field('Environment', h('textarea', { ...TEXT, class: 'mono', rows: String(Math.min(5, Math.max(2, Object.keys(agent?.env || {}).length + 1))), placeholder: 'KEY=value' }, envToText(agent?.env)),
      { wide: true, hint: 'One KEY=value per line. Kept on this machine only.' }),
  };

  /** Checks every field, marks the ones that are wrong and returns { id, entry } when all are fine. */
  const read = () => {
    let ok = true;
    const fail = (fld, message) => { fld.setError(message); if (ok) fld.control.focus(); ok = false; };
    const id = isNew ? f.id.control.value.trim() : agent.id;
    if (isNew) {
      if (!id) fail(f.id, 'Give the agent an id.');
      else if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) fail(f.id, 'Use letters, digits and dashes only.');
      else if (state.agents.some((a) => a.id.toLowerCase() === id.toLowerCase())) fail(f.id, `“${id}” is taken by ${agentName(id)}.`);
    }
    const command = f.command.control.value.trim();
    if (!command) fail(f.command, 'A command is required.');
    const { env, error } = parseEnv(f.env.control.value);
    if (error) fail(f.env, error);
    if (!ok) return null;
    const name = f.name ? f.name.control.value.trim() || (isNew ? id : agent.name) : '';
    // Built-ins keep their own name, so none is sent for them (the server stores what it gets as the override).
    return { id, entry: { ...(name ? { name } : {}), command, args: splitArgs(f.args.control.value), env } };
  };

  const formError = h('div', { class: 'err-text', role: 'alert' });
  const saveBtn = h('button', { type: 'submit', class: 'btn primary' }, h('span', { class: 'l' }, isNew ? 'Add agent' : 'Save'));
  const el = h('form', { class: 'agent-form', novalidate: true, 'aria-label': isNew ? 'Add a custom agent' : `Edit ${agent.name}` },
    h('div', { class: 'flds' }, Object.values(f).map((fld) => fld?.el)),
    formError,
    h('div', { class: 'form-actions' }, saveBtn, btn('Cancel', { onclick: onCancel }), h('span', { class: 'spacer' }), extra));
  el.addEventListener('cancel-edit', onCancel);
  // Enter saves from a one-line field by itself; the environment box needs ⌘/Ctrl+Enter.
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); el.requestSubmit(); } });
  el.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = read();
    if (!v || saveBtn.disabled) return;
    formError.textContent = '';
    const done = setBusy(saveBtn, 'Saving…');
    try {
      Object.assign(state.settings, await api.saveSettings({ agents: { [v.id]: v.entry } }));
      await reloadAgents();
    } catch (err) {
      done();
      formError.textContent = err.message;
      return;
    }
    onSaved(v.id);
  });
  return { el, focus: () => (f.id || f.command).control.focus() };
}

/** One agent: default radio, name, availability, command, Test and Edit. `actions` are the section's handlers. */
function agentRow(first, actions) {
  let agent = first, editor = null, shownCommand = '';
  const radioId = uid('agent');
  const radio = h('input', { type: 'radio', name: 'default-agent', id: radioId, value: first.id, onchange: () => actions.setDefault(agent.id) });
  const name = h('label', { class: 'name', for: radioId });
  const badges = h('span', { class: 'badges' });
  const saved = note();
  const avail = h('div', { class: 'avail' });
  const cmd = h('code', { class: 'cmd' });
  const result = h('div', { class: 'test', role: 'status' });
  const slot = h('div', { class: 'edit-slot' });
  const testBtn = btn('Test', { class: 'sm', onclick: test }, 'play');
  const editBtn = h('button', { type: 'button', class: 'btn quiet icon sm', 'aria-expanded': 'false', 'data-tip': 'Edit command', onclick: () => (editor ? closeEditor() : openEditor()) },
    h('span', { class: 'ic', html: icon('pen', 15) }));
  const el = h('div', { class: 'agent' }, h('div', { class: 'pick' }, radio),
    h('div', { class: 'body' },
      h('div', { class: 'head' }, h('div', { class: 'who' }, name, badges, saved), testBtn, editBtn),
      avail, cmd, result, slot));

  function paint() {
    const isDefault = state.settings.defaultAgent === agent.id;
    radio.checked = isDefault;
    radio.setAttribute('aria-label', `Use ${agent.name} as the default agent`);
    el.classList.toggle('is-default', isDefault);
    el.classList.toggle('missing', !agent.available);
    name.textContent = agent.name;
    badges.replaceChildren(...[isDefault && chip('Default', 'accent'), !agent.builtin ? chip('Custom') : agent.overridden ? chip('Edited') : null].filter(Boolean));
    avail.replaceChildren(
      h('span', { class: `state ${agent.available ? 'ok' : 'warn'}` }, h('span', { class: 'ic', html: icon(agent.available ? 'check-circle' : 'warning', 14) }),
        agent.available ? 'Installed' : 'Not found on PATH'),
      ...(agent.available && agent.path ? [h('span', { class: 'sep' }, '·'), h('code', { class: 'path' }, agent.path)] : []),
      ...(agent.loginHint ? [h('span', { class: 'sep' }, '·'), h('span', { class: 'hint' }, 'Sign in: ', hintNodes(agent.loginHint))] : []));
    const line = `${agent.command} ${joinArgs(agent.args)}`.trim();
    // A result belongs to the command that was tested: a changed command starts clean.
    if (shownCommand && shownCommand !== line + envToText(agent.env)) result.replaceChildren();
    shownCommand = line + envToText(agent.env);
    cmd.textContent = line;
    testBtn.setAttribute('aria-label', `Test ${agent.name}`);
    editBtn.setAttribute('aria-label', `Edit ${agent.name}`);
  }

  async function test() {
    if (testBtn.disabled) return;
    const done = setBusy(testBtn, 'Testing…');
    result.replaceChildren(h('div', { class: 'result running' }, 'Starting the agent and opening a session…'));
    let r;
    try { r = await api.testAgent(agent.id); } catch (err) { r = { ok: false, error: err.message }; }
    done();
    result.replaceChildren(testResult(r));
  }

  function openEditor() {
    const extra = agent.builtin
      ? (agent.overridden ? [btn('Reset to default', { class: 'quiet', onclick: () => actions.reset(agent) }, 'reset')] : [])
      : [btn('Remove', { class: 'quiet danger', onclick: () => actions.remove(agent) }, 'trash')];
    editor = agentForm({ agent, extra, onCancel: () => closeEditor(), onSaved: () => { closeEditor(); flash(saved); } });
    slot.replaceChildren(editor.el);
    el.classList.add('editing');
    editBtn.setAttribute('aria-expanded', 'true');
    editor.focus();
  }
  function closeEditor({ focus = true } = {}) {
    if (!editor) return;
    editor = null;
    slot.replaceChildren();
    el.classList.remove('editing');
    editBtn.setAttribute('aria-expanded', 'false');
    if (focus) editBtn.focus();
  }

  paint();
  return { el, saved, paint, closeEditor, update(next) { agent = next; paint(); } };
}

function buildAgents(sec) {
  const rows = new Map();
  const list = h('div', { class: 'agent-list', role: 'group', 'aria-label': 'Agents' });
  const addSlot = h('div', { class: 'add-slot' });
  const addBtn = btn('Add custom agent', { 'aria-expanded': 'false', onclick: () => (addSlot.firstChild ? closeAdd() : openAdd()) }, 'plus');
  const paintAll = () => { for (const row of rows.values()) row.paint(); };

  /** Bring the rows in line with state.agents without rebuilding the ones that stay (open editors, test results, focus). */
  const sync = () => {
    const known = new Set(state.agents.map((a) => a.id));
    for (const [id, row] of rows) if (!known.has(id)) { row.el.remove(); rows.delete(id); }
    for (const a of state.agents) {
      if (rows.has(a.id)) { rows.get(a.id).update(a); continue; }
      rows.set(a.id, agentRow(a, actions));
      list.prepend(rows.get(a.id).el); // a new agent appears where the reader is looking; the next visit sorts it in
    }
  };

  const put = async (patch, row) => {
    try {
      Object.assign(state.settings, await api.saveSettings(patch));
      await reloadAgents();
      return true;
    } catch (err) {
      flash(row.saved, err.message, 'bad');
      return false;
    }
  };

  const actions = {
    async setDefault(id) {
      const before = state.settings.defaultAgent;
      state.settings.defaultAgent = id; // show the choice at once; take it back if the server refuses
      paintAll();
      try {
        await api.saveSettings({ defaultAgent: id });
        flash(rows.get(id).saved);
      } catch (err) {
        state.settings.defaultAgent = before;
        paintAll();
        flash(rows.get(id).saved, err.message, 'bad');
      }
    },
    async reset(agent) {
      const row = rows.get(agent.id);
      const override = { command: agent.command, args: agent.args || [], env: agent.env || {} };
      if (!(await put({ agents: { [agent.id]: null } }, row))) return;
      row.closeEditor();
      flash(row.saved, 'Reset to default');
      toast(`${agent.name} uses its built-in command again`, {
        action: 'Undo',
        onAction: async () => { if (await put({ agents: { [agent.id]: override } }, row)) flash(row.saved, 'Restored'); },
      });
    },
    async remove(agent) {
      const others = state.agents.filter((a) => a.id !== agent.id);
      const isDefault = state.settings.defaultAgent === agent.id, writesCommits = state.settings.commitAgent === agent.id;
      const heir = isDefault ? others.find((a) => a.available) || others[0] : null;
      const ok = await confirmDialog({
        title: `Remove ${agent.name}?`,
        message: [`Its command is deleted from this machine’s settings.`,
          heir ? `${heir.name} becomes the default agent.` : '',
          writesCommits ? 'Sync goes back to the default commit message.' : ''].filter(Boolean).join(' '),
        confirm: 'Remove', danger: true,
      });
      if (!ok) return;
      // One request, so the settings never point at an agent that is gone.
      const patch = { agents: { [agent.id]: null }, ...(heir ? { defaultAgent: heir.id } : {}), ...(writesCommits ? { commitAgent: null } : {}) };
      if (await put(patch, rows.get(agent.id))) toast(`Removed ${agent.name}`);
    },
  };

  function openAdd() {
    const form = agentForm({
      onCancel: closeAdd,
      onSaved: (id) => { closeAdd({ focus: false }); const row = rows.get(id); flash(row.saved, 'Added'); row.el.scrollIntoView({ block: 'nearest' }); $('input', row.el).focus(); },
    });
    addSlot.replaceChildren(h('div', { class: 'add-card' }, h('h3', {}, 'New custom agent'),
      h('p', { class: 'sub' }, 'Any command that speaks the Agent Client Protocol over stdio.'), form.el));
    addBtn.setAttribute('aria-expanded', 'true');
    form.focus();
  }
  function closeAdd({ focus = true } = {}) {
    addSlot.replaceChildren();
    addBtn.setAttribute('aria-expanded', 'false');
    if (focus) addBtn.focus();
  }

  // Ready agents first, the default on top (the sort is stable, so the server's order decides the rest).
  const weight = (a) => (a.id === state.settings.defaultAgent ? 0 : a.available ? 1 : 2);
  for (const a of [...state.agents].sort((x, y) => weight(x) - weight(y))) {
    rows.set(a.id, agentRow(a, actions));
    list.append(rows.get(a.id).el);
  }
  agentListeners.add(sync);
  sec.actions.replaceChildren(addBtn);
  sec.openAdd = () => { if (!addSlot.firstChild) openAdd(); };
  return h('div', {}, addSlot, list,
    h('p', { class: 'foot' }, 'Test starts the agent, does the ACP handshake and opens a session. Edited commands are kept on this machine only.'));
}

// ---- Notebooks & sync -------------------------------------------------------------------------------
const REPOS = [
  { place: 'saved', title: 'Saved', blurb: 'Your own git repo: notebooks you want backed up and on your other machines.' },
  { place: 'shared', title: 'Shared', blurb: 'A second git repo: notebooks other people should be able to read.' },
];

function repoCard({ place, title, blurb }) {
  const status = () => state.settings.repoStatus?.[place] || {};
  const inputId = uid('repo');
  const input = h('input', { ...TEXT, id: inputId, class: 'mono', placeholder: 'git@github.com:me/notes.git, or a local path' });
  input.value = status().url || '';
  const stateChip = h('span', {});
  const line = h('div', { class: 'repo-line' });
  const out = h('pre', { class: 'out bad', tabindex: '0', role: 'alert', hidden: true });
  const saved = note();
  const saveBtn = h('button', { type: 'submit', class: 'btn primary' }, h('span', { class: 'l' }, 'Save'));
  const clearBtn = btn('Clear', { onclick: clear });
  let busy = false;

  function paint() {
    const st = status(), url = input.value.trim();
    const [text, kind, detail] = !st.configured ? ['Not set', '', `Notebooks cannot be moved to ${title} yet.`]
      : st.cloned ? ['Ready', 'ok', 'Cloned on this machine.']
        : ['Clone missing', 'warn', 'The local clone is gone, so its notebooks are hidden. Clone it again to bring them back.'];
    stateChip.className = `chip ${kind}`.trim();
    stateChip.textContent = text;
    line.textContent = detail;
    if (!busy) $('.l', saveBtn).textContent = st.configured && !st.cloned && url === st.url ? 'Clone again' : 'Save';
    // Saving the URL that is already cloned does nothing on the server, so it is not offered.
    saveBtn.disabled = busy || !url || (url === st.url && st.cloned);
    clearBtn.hidden = !st.configured;
    clearBtn.disabled = busy;
  }

  async function apply(url) {
    if (busy) return;
    busy = true;
    out.hidden = true;
    input.readOnly = true; // read-only keeps the focus where it is; disabled would drop it
    paint();
    const done = setBusy(url ? saveBtn : clearBtn, url ? 'Cloning…' : 'Clearing…');
    let failure = null;
    try {
      await api.saveSettings({ repos: { [place]: url } });
    } catch (err) { failure = err; }
    try { Object.assign(state.settings, await api.settings()); } catch { /* keep what we had */ }
    done();
    busy = false;
    input.readOnly = false;
    if (failure) { out.textContent = failure.message; out.hidden = false; }
    else { input.value = status().url || ''; flash(saved, url ? 'Cloned and ready' : 'Cleared'); }
    paint();
  }

  async function clear() {
    const ok = await confirmDialog({
      title: `Clear the ${title} repo?`,
      message: `H2G2 forgets the URL and deletes its local clone. Notebooks that still live in ${title} have to be moved to another place first: clearing is refused while any remain. The remote repository is not touched.`,
      confirm: 'Clear', danger: true,
    });
    if (ok) apply('');
  }

  input.addEventListener('input', paint);
  const el = h('form', { class: 'card repo', novalidate: true, onsubmit: (e) => { e.preventDefault(); if (!saveBtn.disabled) apply(input.value.trim()); } },
    h('div', { class: 'card-head' }, h('h3', {}, title), stateChip, saved),
    h('p', { class: 'sub' }, blurb),
    h('label', { class: 'lbl', for: inputId }, 'Git URL'),
    h('div', { class: 'inline' }, input, saveBtn, clearBtn),
    line, out);
  paint();
  return el;
}

function commitAgentCard() {
  const id = uid('commit');
  const saved = note();
  const select = h('select', { id, onchange: pick });
  const fill = () => {
    const current = state.settings.commitAgent || '';
    const unknown = current && !state.agents.some((a) => a.id === current);
    select.replaceChildren(h('option', { value: '' }, 'None (use the default message)'),
      ...state.agents.map((a) => h('option', { value: a.id }, a.name)),
      ...(unknown ? [h('option', { value: current }, `${current} (removed)`)] : []));
    select.value = current;
  };
  async function pick() {
    const before = state.settings.commitAgent || '';
    if (!(await saveSettings({ commitAgent: select.value || null }, saved))) select.value = before;
  }
  fill();
  agentListeners.add(fill);
  return h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', {}, h('label', { for: id }, 'Commit messages')), saved),
    h('p', { class: 'sub' }, 'On sync, this agent reads the notebook’s changes and writes the commit message. If it fails or takes too long, the default message is used.'),
    h('div', { class: 'inline' }, select));
}

function buildSync() {
  return h('div', {},
    REPOS.map(repoCard),
    commitAgentCard(),
    h('p', { class: 'foot' }, 'Repos use the git credentials already on this machine (SSH keys or a credential helper); H2G2 stores none. ',
      'Move a notebook between Local, Saved and Shared from the gear on its cover in the library.'));
}

// ---- Permissions ------------------------------------------------------------------------------------
const MODES = {
  ask: ['Ask me each time', 'Every file edit and command waits for Approve or Deny in the Agent panel.'],
  auto: ['Auto-approve', 'Requests that may write are approved for you. “Just answer” never writes.'],
};

function buildPermissions() {
  const saved = note();
  const label = h('div', { class: 'group-label', id: uid('lbl') }, 'When an agent asks to edit files or run commands', saved);
  const group = choices({
    labelledBy: label.id, className: 'stack', value: state.settings.permissionMode,
    options: (state.settings.permissionModes || Object.keys(MODES)).map((m) => ({ value: m, label: MODES[m]?.[0] || m, desc: MODES[m]?.[1] })),
    async onPick(mode) {
      const before = state.settings.permissionMode;
      if (!(await saveSettings({ permissionMode: mode }, saved))) group.set(before);
    },
  });
  return h('div', {}, label, group.el,
    h('p', { class: 'foot' }, 'This is the starting point: the ask box in each notebook can switch it for a single request.'));
}

// ---- Keyboard ---------------------------------------------------------------------------------------
// [what, shortcut(s), 'or' when the shortcuts are alternatives for one action]
const KEYS = [
  ['Everywhere', [
    ['Command palette', ['mod+k']],
    ['Library', ['mod+shift+l']],
    ['Settings', ['mod+,']],
    ['This list', ['?']],
  ]],
  ['Library', [
    ['New notebook', ['mod+n']],
    ['New folder', ['mod+shift+n']],
  ]],
  ['Notebook', [
    ['Show or hide the outline', ['mod+\\', '['], 'or'],
    ['Show or hide the agent panel', ['mod+j']],
    ['Find in chapter', ['mod+f']],
    ['Previous page, next page', ['arrowleft', 'arrowright']],
    ['Send in the ask box', ['mod+enter']],
  ]],
];
/** shortcutLabel() gives '' for shortcuts a browser keeps for itself: they are still worth listing, marked as app-only. */
function appOnlyLabel(shortcut) {
  const parts = shortcut.split('+'), key = parts.pop().toUpperCase();
  return isMac ? `${parts.includes('shift') ? '⇧' : ''}⌘${key}` : [...parts.map((p) => (p === 'mod' ? 'Ctrl' : 'Shift')), key].join('+');
}

function buildKeyboard() {
  let appOnly = false;
  const key = (shortcut) => {
    const label = shortcutLabel(shortcut);
    if (label) return h('kbd', {}, label);
    appOnly = true;
    return h('kbd', { class: 'app-only', 'data-tip': 'Works in the desktop app' }, appOnlyLabel(shortcut));
  };
  const groups = KEYS.map(([title, rows]) => h('div', { class: 'key-group' }, h('h3', {}, title),
    h('dl', {}, rows.map(([what, shortcuts, joiner]) => h('div', { class: 'key-row' }, h('dt', {}, what),
      h('dd', {}, shortcuts.flatMap((s, i) => (i && joiner ? [h('span', { class: 'or' }, joiner), key(s)] : [key(s)]))))))));
  return h('div', {},
    h('div', { class: 'key-groups' }, groups),
    appOnly ? h('p', { class: 'foot' }, 'Dimmed shortcuts work in the desktop app; a browser keeps them for itself.') : null,
    // The overlay belongs to the palette module; when it is not there the button simply does nothing.
    h('div', { class: 'row-actions' }, btn('Show all shortcuts', { onclick: () => { runCommand('shortcuts-help'); } }, 'keyboard')));
}

// ---- About ------------------------------------------------------------------------------------------
function buildAbout() {
  const where = (what, path, detail) => h('div', { class: 'key-row' }, h('dt', {}, what, h('span', { class: 'd' }, detail)), h('dd', {}, h('code', {}, path)));
  return h('div', { class: 'about' },
    h('div', { class: 'about-top' }, h('span', { class: 'logo', 'aria-hidden': 'true', html: icon('book', 30) }),
      h('div', {}, h('div', { class: 'app-name' }, 'H2G2'),
        h('div', { class: 'tagline' }, 'The Hitchhiker’s Guide to the Galaxy, for whatever you are learning.'))),
    h('p', { class: 'lead' }, 'H2G2 builds dynamic notebooks: learning guides on any topic that grow a chapter at a time, written by an agent and steered by the questions you ask on each page.'),
    h('div', { class: 'key-group' }, h('h3', {}, 'Where notebooks live'),
      h('dl', {},
        where('Local', 'notebooks/', 'On this machine only, untracked.'),
        where('Saved', '.h2g2/saved/', 'A clone of your Saved repo.'),
        where('Shared', '.h2g2/shared/', 'A clone of your Shared repo.'),
        where('Settings', '.h2g2/settings.json', 'Agents, repos and permissions for this machine.'))),
    h('div', { class: 'key-group' }, h('h3', {}, 'How agents run'),
      h('p', { class: 'para' }, 'An agent starts in the repo root and reads ', h('code', {}, 'AGENTS.md'),
        ', then is told which notebook to update. It only changes that notebook unless you ask for a framework change.')),
    h('p', { class: 'dont-panic', 'aria-hidden': 'true' }, 'Don’t Panic.'));
}

// ---- the page: toolbar, section list, one sheet per section -------------------------------------------
const SECTIONS = [
  { id: 'appearance', title: 'Appearance', icon: 'sliders', keywords: 'theme dark light text size font', lead: 'How notebooks look on this machine. Changes apply right away.', build: buildAppearance },
  { id: 'agents', title: 'Agents', icon: 'agent', keywords: 'acp default command test rovo codex claude', lead: 'The ACP agents that write your notebooks. New notebooks start with the default; each notebook remembers the one you pick in it.', build: buildAgents, data: true, skeleton: [84, 84, 84, 84] },
  { id: 'notebooks', title: 'Notebooks & sync', icon: 'sync', keywords: 'git repo saved shared clone commit', lead: 'Notebooks are Local until you give them a git repo to live in.', build: buildSync, data: true, skeleton: [150, 150, 110] },
  { id: 'permissions', title: 'Permissions', icon: 'shield', keywords: 'ask auto approve', lead: 'What happens when an agent wants to change something.', build: buildPermissions, data: true, skeleton: [66, 66] },
  { id: 'keyboard', title: 'Keyboard', icon: 'keyboard', keywords: 'shortcuts keys', lead: 'The shortcuts worth knowing.', build: buildKeyboard },
  { id: 'about', title: 'About', icon: 'info', keywords: 'version where files', lead: '', build: buildAbout },
];
const sectionFromHash = () => SECTIONS.find((s) => s.id === location.hash.slice(1)) || null;

function errorState() {
  return h('div', { class: 'load-error', role: 'alert' }, h('span', { class: 'ic', html: icon('warning', 22) }),
    h('div', { class: 'txt' }, h('div', { class: 't' }, 'Settings could not be loaded'), h('div', { class: 'd' }, state.error?.message || 'The server did not answer.')),
    btn('Retry', { onclick: load }, 'reset'));
}

/** Fill the sections that need the server: skeleton rows while loading, an error with Retry, or the real thing. */
function renderData() {
  agentListeners.clear();
  for (const sec of SECTIONS.filter((s) => s.data)) {
    sec.actions.replaceChildren();
    sec.openAdd = null;
    sec.body.setAttribute('aria-busy', String(state.status === 'loading'));
    if (state.status === 'loading') sec.body.replaceChildren(...sec.skeleton.map((px) => h('div', { class: 'skeleton', style: { height: `${px}px` } })));
    else if (state.status === 'error') sec.body.replaceChildren(errorState());
    else sec.body.replaceChildren(sec.build(sec));
  }
}

async function load() {
  state.status = 'loading';
  renderData();
  try {
    const [{ agents }, settings] = await Promise.all([api.agents(), api.settings()]);
    Object.assign(state, { agents, settings, status: 'ready', error: null });
  } catch (err) {
    Object.assign(state, { status: 'error', error: err });
  }
  renderData();
}

let current = null;
/** Show one section. `write` puts it in the address (replacing, so Back still leaves Settings). */
function showSection(sec, { write = true, focus = false } = {}) {
  current = sec;
  for (const s of SECTIONS) {
    s.panel.hidden = s !== sec;
    s.tab.setAttribute('aria-selected', String(s === sec));
    s.tab.tabIndex = s === sec ? 0 : -1;
  }
  if (write && location.hash !== `#${sec.id}`) history.replaceState(history.state, '', `#${sec.id}`);
  window.scrollTo(0, 0);
  sec.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (focus) sec.heading.focus({ preventScroll: true });
}

function buildShell() {
  const nav = h('nav', { class: 'set-nav', role: 'tablist', 'aria-label': 'Settings sections', 'aria-orientation': 'vertical' });
  const sheets = h('div', { class: 'set-sheets' });
  for (const sec of SECTIONS) {
    sec.tab = h('button', { type: 'button', class: 'set-tab', role: 'tab', id: `tab-${sec.id}`, 'aria-controls': `panel-${sec.id}`, onclick: () => showSection(sec) },
      h('span', { class: 'ic', html: icon(sec.icon, 17) }), h('span', {}, sec.title));
    sec.heading = h('h2', { tabindex: '-1' }, sec.title);
    sec.actions = h('div', { class: 'sheet-actions' });
    sec.body = h('div', { class: 'sheet-body' });
    sec.panel = h('section', { class: `set-sheet sheet-${sec.id}`, role: 'tabpanel', id: `panel-${sec.id}`, 'aria-labelledby': `tab-${sec.id}`, hidden: true },
      h('header', { class: 'sheet-head' }, h('div', {}, sec.heading, sec.lead ? h('p', {}, sec.lead) : null), sec.actions), sec.body);
    if (!sec.data) sec.body.append(sec.build(sec));
    nav.append(sec.tab);
    sheets.append(sec.panel);
  }
  // Arrow keys walk the section list, as in any tab list (both axes: it is a column when wide and a row when narrow).
  nav.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    const to = step ? SECTIONS[(SECTIONS.indexOf(current) + step + SECTIONS.length) % SECTIONS.length]
      : e.key === 'Home' ? SECTIONS[0] : e.key === 'End' ? SECTIONS.at(-1) : null;
    if (!to) return;
    e.preventDefault();
    showSection(to);
    to.tab.focus();
  });
  const narrow = matchMedia('(max-width: 860px)'); // the breakpoint where css/settings.css lays the list out as a row
  const orient = () => nav.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
  narrow.addEventListener('change', orient);
  orient();
  return h('main', { class: 'settings' }, nav, sheets);
}

/** Back to where the reader came from; a Settings page opened on its own (new window, typed address) goes to the library. */
function goBack() {
  let fromApp = false;
  try { const ref = new URL(document.referrer); fromApp = ref.origin === location.origin && ref.pathname !== location.pathname; } catch { /* no referrer */ }
  if (fromApp && history.length > 1) history.back(); else location.href = '/';
}

document.body.append(
  h('header', { class: 'toolbar' },
    h('button', { type: 'button', class: 'tbtn icon', 'aria-label': 'Back', 'data-tip': 'Back', 'data-tip-key': 'Esc', onclick: goBack, html: icon('back') }),
    h('h1', { class: 'title' }, 'Settings'),
    h('span', { class: 'spacer' })),
  buildShell());
showSection(sectionFromHash() || SECTIONS[0], { write: false });
window.addEventListener('hashchange', () => { const sec = sectionFromHash(); if (sec && sec !== current) showSection(sec, { write: false }); });

// Escape steps out: of an open inline form first, then of a field, then of Settings.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if ($('dialog[open], .popover')) return;
  const target = e.target instanceof Element ? e.target : null;
  // Something of another module has the focus (the palette, say): it is theirs to close.
  if (target && target !== document.body && !target.closest('.settings, .toolbar')) return;
  // An open form is closed before anything else, wherever the focus is: leaving the page would drop what was typed.
  const form = target?.closest('.agent-form') || [...document.querySelectorAll('.set-sheet:not([hidden]) .agent-form')].at(-1);
  if (form) { e.preventDefault(); form.dispatchEvent(new CustomEvent('cancel-edit')); return; }
  if (target?.matches('input:not([type=radio], [type=checkbox]), textarea, select')) { target.blur(); return; }
  goBack();
});

registerCommands([
  ...SECTIONS.map((sec) => ({
    id: `settings-${sec.id}`, title: `Settings: ${sec.title}`, group: 'Settings', icon: sec.icon, keywords: sec.keywords,
    run: () => showSection(sec, { focus: true }),
  })),
  {
    id: 'settings-add-agent', title: 'Settings: Add custom agent', group: 'Settings', icon: 'plus', keywords: 'acp new',
    when: () => state.status === 'ready',
    run: () => { const sec = SECTIONS.find((s) => s.id === 'agents'); showSection(sec); sec.openAdd?.(); },
  },
]);
commandsReady();
load();
