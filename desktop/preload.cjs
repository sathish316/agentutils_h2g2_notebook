// Preload for H2G2 windows (sandboxed, context-isolated). Exposes a small, fixed API as window.h2g2Desktop;
// the pages use it through framework/viewer/js/desktop.js and work the same without it in a browser.
const { contextBridge, ipcRenderer } = require('electron');

const state = ipcRenderer.sendSync('h2g2:window-state') || {};

contextBridge.exposeInMainWorld('h2g2Desktop', {
  platform: process.platform,
  fullscreen: !!state.fullscreen,
  /** 'auto' | 'light' | 'dark': keeps native parts of the window (menus, scrollbars, title bar) in step with the page. */
  setTheme: (theme) => ipcRenderer.send('h2g2:set-theme', String(theme)),
  setBadge: (text) => ipcRenderer.send('h2g2:set-badge', String(text || '')),
  focusWindow: () => ipcRenderer.send('h2g2:focus'),
  revealNotebook: (name) => ipcRenderer.send('h2g2:reveal', String(name)),
  openWindow: (path) => ipcRenderer.send('h2g2:open-window', String(path)),
});

// A menu-bar click becomes a DOM event; framework/viewer/js/commands.js runs the command with that id.
ipcRenderer.on('h2g2:menu', (_event, id) => {
  window.dispatchEvent(new CustomEvent('h2g2:menu', { detail: String(id) }));
});

// Window state the stylesheet cares about: full screen hides the traffic lights, a blurred window dims its toolbar.
ipcRenderer.on('h2g2:window', (_event, s) => {
  const root = document.documentElement;
  if (!root) return;
  if ('fullscreen' in s) root.toggleAttribute('data-fullscreen', !!s.fullscreen);
  if ('focused' in s) root.toggleAttribute('data-blurred', !s.focused);
});
