// Commands: one registry for everything a keyboard shortcut, the desktop app's menu bar or the command palette can do.
//
//   registerCommands([{ id: 'toggle-outline', title: 'Toggle outline', group: 'View', shortcut: '[', run() { … } }]);
//   commandsReady();   // once, after a page has registered its commands
//
// A command: { id, title, group?, shortcut?, icon?, keywords?, when?(), run(), hidden? }
//   shortcut  'mod+k', 'mod+shift+n', '[', '?', 'arrowright', or an array of them (the first one is shown).
//             'mod' is ⌘ on macOS and Ctrl elsewhere. Shortcuts without a modifier are ignored while typing in a field.
//   when      return false to switch the command off for now (it is skipped by shortcuts and hidden in the palette).
//   hidden    registered and runnable, but not listed in the palette.
// The desktop menu (desktop/main.mjs) sends the same ids, so a menu item works on any page that registered its id.
// Ids the menu knows: new-notebook, new-folder, free-book, palette, shortcuts-help, toggle-outline, toggle-agent,
// view-options, prev-page, next-page, go-contents, go-references, go-library, go-settings, theme-auto, theme-light, theme-dark.
import { isDesktop, isMac } from './desktop.js';
import { prefs } from './util.js';

const commands = new Map();
const PENDING_KEY = 'h2g2:pendingCommand';
// The browser keeps these for itself, so they only work from the desktop app's menu.
const DESKTOP_ONLY = new Set(['mod+n', 'mod+shift+n', 'mod+t', 'mod+w', 'mod+,', 'mod+[', 'mod+]']);

const shortcutsOf = (cmd) => [cmd.shortcut].flat().filter(Boolean).map((s) => s.toLowerCase());
const usable = (s) => isDesktop || !DESKTOP_ONLY.has(s);

export function registerCommand(cmd) {
  if (!cmd?.id || typeof cmd.run !== 'function') throw new Error('A command needs an id and run()');
  commands.set(cmd.id, cmd);
  return () => { if (commands.get(cmd.id) === cmd) commands.delete(cmd.id); };
}
export function registerCommands(list) { for (const cmd of list) registerCommand(cmd); }

const enabled = (cmd) => !cmd.when || cmd.when() !== false;

/** Commands that can run right now, in registration order (for the palette and the shortcut help). */
export function listCommands({ includeHidden = false } = {}) {
  return [...commands.values()].filter((c) => enabled(c) && (includeHidden || !c.hidden));
}

let lastRun = { id: '', at: 0, via: '' };
/**
 * Run a command by id. Returns false when this page has no such command (or it is switched off).
 * `via` says where it came from: 'key' (a shortcut on the page), 'menu' (the desktop menu bar) or '' (a click, the palette).
 */
export function runCommand(id, via = '') {
  const cmd = commands.get(id);
  if (!cmd || !enabled(cmd)) return false;
  // One key press can reach us twice in the desktop app: as the page's shortcut and as the menu's accelerator.
  // Run once. Only that pair is dropped, so quick repeats of one source (holding → to leaf through pages) all run.
  const now = Date.now();
  if (via && lastRun.via && via !== lastRun.via && lastRun.id === id && now - lastRun.at < 250) return true;
  lastRun = { id, at: now, via };
  try { Promise.resolve(cmd.run()).catch((err) => console.error(`[h2g2] command ${id}`, err)); } catch (err) { console.error(`[h2g2] command ${id}`, err); }
  return true;
}

/** '⇧⌘K' on macOS, 'Ctrl+Shift+K' elsewhere; '' when the command has no shortcut that works here. */
export function shortcutLabel(cmdOrShortcut) {
  const list = typeof cmdOrShortcut === 'string' ? [cmdOrShortcut.toLowerCase()] : shortcutsOf(cmdOrShortcut || {});
  const s = list.find(usable);
  if (!s) return '';
  const NAMES = { arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', enter: '↵', escape: 'Esc', backspace: '⌫', ' ': 'Space', space: 'Space' };
  const parts = s.split('+');
  const key = parts.pop();
  const keyLabel = NAMES[key] || (key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1));
  if (isMac) return `${parts.includes('ctrl') ? '⌃' : ''}${parts.includes('alt') ? '⌥' : ''}${parts.includes('shift') ? '⇧' : ''}${parts.includes('mod') ? '⌘' : ''}${keyLabel}`;
  return [...parts.map((p) => ({ mod: 'Ctrl', shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl' }[p])), keyLabel].join('+');
}

// ---- keyboard ---------------------------------------------------------------------------------------
function combosOf(e) {
  const key = e.key === ' ' ? 'space' : e.key.toLowerCase();
  if (['shift', 'meta', 'control', 'alt'].includes(key)) return [];
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const head = [mod && 'mod', isMac && e.ctrlKey && 'ctrl', e.altKey && 'alt'].filter(Boolean);
  const withShift = [...head, e.shiftKey && 'shift', key].filter(Boolean).join('+');
  // '?' is typed with Shift: a symbol also matches without naming Shift.
  const symbol = key.length === 1 && !/[a-z0-9]/.test(key);
  return symbol && e.shiftKey ? [withShift, [...head, key].join('+')] : [withShift];
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing) return;
  const combos = combosOf(e);
  if (!combos.length) return;
  const plain = !(e.metaKey || e.ctrlKey || e.altKey);
  const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
  if (plain && (typing || document.querySelector('dialog[open]'))) return;
  for (const cmd of commands.values()) {
    if (!shortcutsOf(cmd).some((s) => usable(s) && combos.includes(s)) || !enabled(cmd)) continue;
    e.preventDefault();
    runCommand(cmd.id, 'key');
    return;
  }
});

// ---- desktop menu -----------------------------------------------------------------------------------
// The preload forwards a menu click as a DOM event. A command this page does not have may still make sense
// in the library (New notebook from inside a notebook): remember it and go there.
const HOME_COMMANDS = new Set(['new-notebook', 'new-folder', 'free-book']);
window.addEventListener('h2g2:menu', (e) => {
  const id = typeof e.detail === 'string' ? e.detail : e.detail?.id;
  if (!id || runCommand(id, 'menu')) return;
  if (HOME_COMMANDS.has(id) && location.pathname !== '/') {
    sessionStorage.setItem(PENDING_KEY, id);
    location.href = '/';
  }
});

/** Call once after registering a page's commands: runs a command that another page handed over (see above). */
export function commandsReady() {
  const id = sessionStorage.getItem(PENDING_KEY);
  if (!id) return;
  sessionStorage.removeItem(PENDING_KEY);
  runCommand(id);
}

// ---- commands every page has ------------------------------------------------------------------------
registerCommands([
  { id: 'go-library', title: 'Go to Library', group: 'Go', icon: 'shelf', shortcut: 'mod+shift+l', when: () => location.pathname !== '/' || !!location.hash, run: () => { location.href = '/'; } },
  { id: 'go-settings', title: 'Open Settings', group: 'Go', icon: 'gear', shortcut: 'mod+,', when: () => location.pathname !== '/settings', run: () => { location.href = '/settings'; } },
  { id: 'theme-auto', title: 'Theme: match the system', group: 'Appearance', icon: 'monitor', keywords: 'dark light auto appearance', run: () => { prefs.theme = 'auto'; } },
  { id: 'theme-light', title: 'Theme: light', group: 'Appearance', icon: 'sun', keywords: 'appearance', run: () => { prefs.theme = 'light'; } },
  { id: 'theme-dark', title: 'Theme: dark', group: 'Appearance', icon: 'moon', keywords: 'appearance night', run: () => { prefs.theme = 'dark'; } },
]);
