// H2G2 desktop app: Electron main process.
//
// The notebook server (framework/server/index.mjs) stays what it is, a plain Node HTTP server. This process:
//   1. finds an H2G2 server already listening on PORT and uses it, or starts one as a child process with the
//      machine's own Node (agents are started by that server, so it needs the user's PATH, not Electron's);
//   2. opens a window on it, with a native title bar area, menu bar, window-state memory and dock badge;
//   3. stops the server it started when the app quits.
// Same pattern as agentapps_framework/electron_framework (server child + health check + window). That shell is
// tied to the framework's Express runtime, which H2G2 does not use, so H2G2 has its own main process; what a page
// may open and which pages get permissions are the framework's rules (electron_framework/ts/src/links.ts, 0.8.0).
//
// Environment: PORT (default 4242), H2G2_NODE (node binary for the server), H2G2_PROFILE (separate window state
// and single-instance lock, e.g. "dummy"), plus everything the server reads (H2G2_DIR, H2G2_NOTEBOOKS_DIR, …).
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, screen, session, shell } from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// A packaged app (npm run app:build) carries app-config.json with the checkout it was built from.
const config = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, 'app-config.json'), 'utf8')); } catch { return {}; } })();
const ROOT = config.root || path.resolve(HERE, '..');
const HOST = '127.0.0.1';
const PREFERRED_PORT = Number(process.env.PORT) || config.port || 4242;
const PROFILE = (process.env.H2G2_PROFILE || '').replace(/[^A-Za-z0-9_-]/g, '');
const IS_MAC = process.platform === 'darwin';
const DESK = { light: '#e9e4da', dark: '#1c1d22' }; // --desk in framework/viewer/css/base.css
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

app.setName('H2G2');
if (PROFILE) app.setPath('userData', `${app.getPath('userData')}-${PROFILE}`);

let base = '';          // http://127.0.0.1:<port>
let server = null;      // the child process, when this app started the server
let serverLog = '';     // tail of the server's output, for error dialogs
let quitting = false;
const windows = new Set();

// ---- the notebook server ------------------------------------------------------------------------------
async function isH2G2(port) {
  try {
    const res = await fetch(`http://${HOST}:${port}/api/modes`, { signal: AbortSignal.timeout(1500) });
    const modes = res.ok ? await res.json() : null;
    return !!modes && typeof modes === 'object' && 'new-chapter' in modes;
  } catch { return false; }
}

const listenOn = (port) => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(0));
  probe.listen(port, HOST, () => { const { port: got } = probe.address(); probe.close(() => resolve(got)); });
});

/** Started from Finder or the Dock, the app gets a bare PATH: take the login shell's, so node, npx and the agents are found. */
function adoptShellPath() {
  if (process.platform === 'win32' || process.env.npm_lifecycle_event) return;
  try {
    const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const found = /__PATH__(.*)__PATH__/s.exec(out)?.[1];
    if (found) process.env.PATH = found;
  } catch { /* keep the PATH we have */ }
}

function findNode() {
  const candidates = [process.env.H2G2_NODE, process.env.npm_node_execpath, config.node];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node'));
  for (const file of candidates) {
    if (!file || !fs.existsSync(file)) continue;
    try {
      const [major, minor] = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim().replace(/^v/, '').split('.').map(Number);
      if (major > 24 || (major === 24 && minor >= 2)) return { file, env: {} };
    } catch { /* not a working node */ }
  }
  // No suitable Node on this machine: Electron can run the server itself.
  return { file: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

async function startServer() {
  if (await isH2G2(PREFERRED_PORT)) { base = `http://${HOST}:${PREFERRED_PORT}`; return; } // e.g. `npm start` is already running
  const port = (await listenOn(PREFERRED_PORT)) || (await listenOn(0));
  if (!port) throw new Error('No free port for the notebook server.');
  const node = findNode();
  serverLog = '';
  const child = spawn(node.file, [path.join(ROOT, 'framework/server/index.mjs')], {
    cwd: ROOT, env: { ...process.env, ...node.env, PORT: String(port), HOST }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server = child;
  const keep = (stream, out) => stream.on('data', (chunk) => { out.write(chunk); serverLog = (serverLog + chunk).slice(-4000); });
  keep(child.stdout, process.stdout);
  keep(child.stderr, process.stderr);
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.once('exit', () => { if (server === child) server = null; if (!quitting && base) serverStopped(); });

  const deadline = Date.now() + 30_000;
  for (;;) {
    if (await isH2G2(port)) break;
    const gone = await Promise.race([exited, new Promise((r) => setTimeout(r, 200, null))]);
    if (gone) throw new Error(`The notebook server stopped while starting (${gone.signal || `exit code ${gone.code}`}).\n\n${serverLog.trim()}`);
    if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error(`The notebook server did not answer on port ${port}.\n\n${serverLog.trim()}`); }
  }
  base = `http://${HOST}:${port}`;
}

function stopServer() {
  const child = server;
  server = null;
  if (!child || child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 2500);
    child.once('exit', () => { clearTimeout(force); resolve(); });
    child.kill('SIGTERM'); // the server stops its agent sessions on SIGTERM
  });
}

/** The server went away under an open app (stopped from Launchpad, crashed): offer to bring it back. */
let asking = false;
async function serverStopped() {
  if (asking || quitting) return;
  asking = true;
  const { response } = await dialog.showMessageBox({
    type: 'warning', message: 'The H2G2 notebook server stopped', detail: serverLog.trim().split('\n').slice(-6).join('\n') || 'It may have been stopped from Launchpad or a terminal.',
    buttons: ['Restart', 'Quit'], defaultId: 0, cancelId: 1,
  });
  asking = false;
  if (response === 1) return app.quit();
  try {
    const before = base;
    await startServer();
    for (const win of windows) win.loadURL(win.webContents.getURL().replace(before, base) || base);
  } catch (err) {
    dialog.showErrorBox('H2G2 could not restart', err.message);
    app.quit();
  }
}

// ---- windows ------------------------------------------------------------------------------------------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    // Ignore a position on a display that is no longer there.
    const visible = screen.getAllDisplays().some(({ workArea: a }) => s.x < a.x + a.width - 80 && s.x + s.width > a.x + 80 && s.y >= a.y - 10 && s.y < a.y + a.height - 80);
    return visible ? s : { width: s.width, height: s.height };
  } catch { return {}; }
}
let saveTimer = null;
function saveState(win) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (win.isDestroyed()) return;
    const state = { ...win.getNormalBounds(), maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
    fs.promises.mkdir(path.dirname(stateFile()), { recursive: true }).then(() => fs.promises.writeFile(stateFile(), JSON.stringify(state))).catch(() => {});
  }, 400);
}

// The framework's link rules: isAppPage(url, appUrl) and opensOutside(url) (web and mail links only). Loaded at
// startup from the submodule, like the server's ACP client, so H2G2 follows the framework when the rules change.
let links = null;
async function loadLinkRules() {
  const file = path.join(ROOT, 'agentapps_framework/electron_framework/ts/src/links.ts');
  if (!fs.existsSync(file)) throw new Error(`The AgentApps framework is missing or older than 0.8.0.\n\nIn ${ROOT} run:\n  git submodule update --init\n  agentapps_framework/update.sh`);
  links = await import(pathToFileURL(file).href);
}
const isOurs = (url) => !!base && !!url && links.isAppPage(url, base);
const openOutside = (url) => { if (links.opensOutside(url)) shell.openExternal(url); else console.warn(`[h2g2] not opening ${url}`); };
const desk = () => (nativeTheme.shouldUseDarkColors ? DESK.dark : DESK.light);

const SPLASH = (dark) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>H2G2</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:${dark ? DESK.dark : DESK.light};color:${dark ? '#7d7a88' : '#9a96a3'};font:500 13px -apple-system,system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
i{display:block;width:18px;height:18px;margin:0 auto 12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:s .8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}</style>
<div><i></i>Opening your notebooks…</div>`)}`;

/**
 * Open a window on a path of the app ('/notebooks/kafka/') or a full app URL. With `waitFor` (the server still
 * starting) the window is up at once with a quiet splash and goes to the page when the promise resolves.
 */
function createWindow(target = '/', { waitFor } = {}) {
  const first = windows.size === 0;
  const saved = first ? loadState() : {};
  const around = BrowserWindow.getFocusedWindow()?.getBounds();
  const win = new BrowserWindow({
    width: saved.width || around?.width || 1320,
    height: saved.height || around?.height || 880,
    x: saved.x ?? (around ? around.x + 28 : undefined),
    y: saved.y ?? (around ? around.y + 28 : undefined),
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'H2G2',
    backgroundColor: desk(),
    titleBarStyle: IS_MAC ? 'hidden' : 'default',
    trafficLightPosition: { x: 18, y: 19 }, // centred in the 52px toolbar (--toolbar-h)
    autoHideMenuBar: true,
    icon: IS_MAC ? undefined : path.join(HERE, 'icon.png'),
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true },
  });
  windows.add(win);
  if (saved.maximized) win.maximize();
  if (saved.fullscreen) win.setFullScreen(true);
  win.once('ready-to-show', () => win.show());

  const tell = (state) => { if (!win.isDestroyed()) win.webContents.send('h2g2:window', state); };
  win.on('enter-full-screen', () => { tell({ fullscreen: true }); saveState(win); });
  win.on('leave-full-screen', () => { tell({ fullscreen: false }); saveState(win); });
  win.on('focus', () => tell({ focused: true }));
  win.on('blur', () => tell({ focused: false }));
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, () => saveState(win));
  win.on('closed', () => windows.delete(win));

  const wc = win.webContents;
  // Links that leave the app open in the browser; links to another page of the app opened "in a new tab" get a window.
  wc.setWindowOpenHandler(({ url }) => {
    if (isOurs(url)) createWindow(url); else openOutside(url);
    return { action: 'deny' };
  });
  // The window never leaves the app: another site in it would have no address bar to tell.
  const stay = (event, url) => {
    if (isOurs(url)) return;
    event.preventDefault();
    openOutside(url);
  };
  wc.on('will-navigate', (event) => stay(event, event.url));
  wc.on('will-redirect', (event) => { if (event.isMainFrame) stay(event, event.url); });
  wc.on('context-menu', (_event, p) => {
    const items = [];
    for (const word of p.dictionarySuggestions || []) items.push({ label: word, click: () => wc.replaceMisspelling(word) });
    if (p.misspelledWord) items.push({ label: 'Add to Dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    if (p.linkURL && !isOurs(p.linkURL)) items.push({ label: 'Open Link in Browser', click: () => openOutside(p.linkURL) });
    if (p.linkURL && isOurs(p.linkURL)) items.push({ label: 'Open in New Window', click: () => createWindow(p.linkURL) });
    if (p.linkURL) items.push({ label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (p.selectionText?.trim()) items.push({ role: 'copy' }, ...(IS_MAC ? [{ role: 'lookUpSelection', label: `Look Up “${p.selectionText.trim().slice(0, 24)}”` }] : []));
    if (items.at(-1)?.type === 'separator') items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });

  const go = () => win.loadURL(isOurs(target) ? target : `${base}${String(target).startsWith('/') ? target : '/'}`);
  if (waitFor) {
    win.loadURL(SPLASH(nativeTheme.shouldUseDarkColors));
    // The splash is not a page to go Back to.
    waitFor.then(() => { if (!win.isDestroyed()) return go().then(() => wc.navigationHistory.clear()); }).catch(() => {});
  } else {
    go().catch(() => {});
  }
  return win;
}

/** First window: up at once, then the library (or H2G2_OPEN, e.g. /notebooks/kafka/) when the server answers. */
async function openFirstWindow() {
  const starting = startServer();
  createWindow(process.env.H2G2_OPEN || '/', { waitFor: starting });
  try {
    await starting;
  } catch (err) {
    dialog.showErrorBox('H2G2 could not start', err.message);
    app.exit(1);
  }
}

// ---- menu bar -----------------------------------------------------------------------------------------
/** Send a command id to the focused window; framework/viewer/js/commands.js runs it. */
const command = (id) => () => {
  const win = BrowserWindow.getFocusedWindow() || [...windows][0];
  if (!win) return createWindow('/');
  win.show();
  win.webContents.send('h2g2:menu', id);
};
const history = (dir) => () => {
  const nav = BrowserWindow.getFocusedWindow()?.webContents.navigationHistory;
  if (dir < 0 && nav?.canGoBack()) nav.goBack();
  if (dir > 0 && nav?.canGoForward()) nav.goForward();
};

function buildMenu() {
  const theme = nativeTheme.themeSource;
  const template = [
    ...(IS_MAC ? [{
      label: 'H2G2',
      submenu: [
        { role: 'about' }, { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: command('go-settings') }, { type: 'separator' },
        { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Notebook…', accelerator: 'CmdOrCtrl+N', click: command('new-notebook') },
        { label: 'New Folder…', accelerator: 'CmdOrCtrl+Shift+N', click: command('new-folder') },
        { label: 'Lesson from a Free Book…', click: command('free-book') },
        { type: 'separator' },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Alt+N', click: () => createWindow('/') },
        ...(IS_MAC ? [] : [{ label: 'Settings…', accelerator: 'Ctrl+,', click: command('go-settings') }]),
        { type: 'separator' },
        IS_MAC ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Command Palette…', accelerator: 'CmdOrCtrl+K', click: command('palette') },
        { type: 'separator' },
        { label: 'Toggle Outline', accelerator: 'CmdOrCtrl+\\', click: command('toggle-outline') },
        { label: 'Toggle Agent Panel', accelerator: 'CmdOrCtrl+J', click: command('toggle-agent') },
        { label: 'Reading Options…', click: command('view-options') },
        { type: 'separator' },
        {
          label: 'Appearance',
          submenu: [
            { label: 'Match System', type: 'radio', checked: theme === 'system', click: command('theme-auto') },
            { label: 'Light', type: 'radio', checked: theme === 'light', click: command('theme-light') },
            { label: 'Dark', type: 'radio', checked: theme === 'dark', click: command('theme-dark') },
          ],
        },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
        { type: 'separator' },
        { label: 'Developer', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }] },
      ],
    },
    {
      label: 'Go',
      submenu: [
        { label: 'Library', accelerator: 'CmdOrCtrl+Shift+L', click: command('go-library') },
        { type: 'separator' },
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: history(-1) },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: history(1) },
        { type: 'separator' },
        { label: 'Previous Page', click: command('prev-page') },
        { label: 'Next Page', click: command('next-page') },
        { label: 'Contents', click: command('go-contents') },
        { label: 'References', click: command('go-references') },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Keyboard Shortcuts', accelerator: 'CmdOrCtrl+/', click: command('shortcuts-help') },
        { type: 'separator' },
        { label: IS_MAC ? 'Show Notebooks in Finder' : 'Show Notebooks Folder', click: () => shell.openPath(process.env.H2G2_NOTEBOOKS_DIR || path.join(ROOT, 'notebooks')) },
        { label: 'Open H2G2 in the Browser', click: () => shell.openExternal(base) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- what pages may ask for (desktop/preload.cjs) ---------------------------------------------------------
const fromApp = (event) => isOurs(event.senderFrame?.url || '');
ipcMain.on('h2g2:window-state', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  event.returnValue = { fullscreen: !!win?.isFullScreen() };
});
ipcMain.on('h2g2:set-theme', (event, theme) => {
  if (!fromApp(event)) return;
  const source = { auto: 'system', light: 'light', dark: 'dark' }[theme];
  if (!source || nativeTheme.themeSource === source) return;
  nativeTheme.themeSource = source;
  for (const win of windows) win.setBackgroundColor(desk());
  buildMenu(); // the Appearance radio follows
});
ipcMain.on('h2g2:set-badge', (event, text) => {
  if (!fromApp(event)) return;
  if (IS_MAC) app.dock?.setBadge(String(text).slice(0, 4)); else app.setBadgeCount(Number(text) || 0);
});
ipcMain.on('h2g2:focus', (event) => {
  if (!fromApp(event)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win?.isMinimized()) win.restore();
  win?.show();
  win?.focus();
});
ipcMain.on('h2g2:reveal', async (event, name) => {
  if (!fromApp(event) || !NAME_RE.test(name)) return;
  try {
    const { dir } = await (await fetch(`${base}/api/notebooks/${encodeURIComponent(name)}/location`)).json();
    if (dir && fs.existsSync(dir)) shell.showItemInFolder(fs.existsSync(path.join(dir, 'notebook.json')) ? path.join(dir, 'notebook.json') : dir);
  } catch { /* the page shows nothing; there is nothing to reveal */ }
});
ipcMain.on('h2g2:open-window', (event, target) => {
  if (fromApp(event) && /^\/(?!\/)/.test(target)) createWindow(target);
});

// ---- app lifecycle ------------------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = [...windows][0];
    if (!win) { if (base) createWindow('/'); return; }
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    adoptShellPath();
    const icon = path.join(HERE, 'icon.png');
    if (IS_MAC && !app.isPackaged && fs.existsSync(icon)) app.dock?.setIcon(icon);
    let version = '';
    try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { /* unknown */ }
    app.setAboutPanelOptions({ applicationName: 'H2G2', applicationVersion: version, version: '', credits: 'The Hitchhiker’s Guide to the Galaxy: living notebooks your agents write with you.', iconPath: icon });
    try {
      await loadLinkRules();
    } catch (err) {
      dialog.showErrorBox('H2G2 could not start', err.message);
      return app.exit(1);
    }
    // Permissions are for H2G2's own pages, never for a frame inside a chapter (a `viz` block, an embedded site).
    // The pages ask for little: notifications (agent finished), clipboard writes (copy buttons), full screen (figures).
    const GRANTED = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen']);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, decide, details) => decide(GRANTED.has(permission) && isOurs(details.requestingUrl)));
    session.defaultSession.setPermissionCheckHandler((_wc, _permission, origin) => isOurs(origin));
    buildMenu();
    await openFirstWindow();
  });

  app.on('activate', () => { if (windows.size === 0 && base) createWindow('/'); });
  // macOS keeps the app (and a working agent) alive with no window; elsewhere closing the last window quits.
  app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });
  app.on('before-quit', (event) => {
    if (quitting || !server) { quitting = true; return; }
    quitting = true;
    event.preventDefault();
    stopServer().finally(() => app.quit());
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.quit());
}
