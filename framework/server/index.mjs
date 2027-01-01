// H2G2 notebook server: static viewer + notebook files + JSON API + SSE events + ACP session manager.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROOT, NOTEBOOKS_DIR, FRAMEWORK_DIR, NAME_RE, listNotebooks, loadNotebookForViewer, isNotebook, validateNotebook, createNotebook, setArchived, setTags, setDetails, notebookDir } from '../lib/notebook.mjs';
import { H2G2_DIR, REPO_PLACES, locate, splitNotebookPath } from '../lib/paths.mjs';
import { listFolders, createFolder, deleteFolder, renameFolder, moveToFolder, MAX_FOLDER_DEPTH } from '../lib/folders.mjs';
import { knownBooks, listOpenPages, openKnownBook, readOpenBook } from '../lib/free-books.mjs';
import { slugify } from '../viewer/js/shared/slug.js';
import { movePlace, syncNotebook, repoStatus, placeNotices, DEFAULT_MESSAGES } from '../lib/places.mjs';
import { agentCommitMessage } from './commit-message.mjs';
import { INIT_TIMEOUT_MS, newSession, startAgent } from './acp-client.mjs';
import { createGuard } from './guard.mjs';
import { SessionManager } from './sessions.mjs';
import { MODES } from './prompts.mjs';
import { listAgents, getAgent, checkAgent, loadSettings, saveSettings, PERMISSION_MODES } from './settings.mjs';

const PORT = Number(process.env.PORT || 4242);
const HOST = process.env.HOST || '127.0.0.1';
const VIEWER = path.join(FRAMEWORK_DIR, 'viewer');
const VENDOR = {
  marked: path.join(ROOT, 'node_modules/marked/lib'),
  dompurify: path.join(ROOT, 'node_modules/dompurify/dist'),
  mermaid: path.join(ROOT, 'node_modules/mermaid/dist'),
  'sql.js': path.join(ROOT, 'node_modules/sql.js/dist'),
  // Bundled fonts (viewer/css/fonts.css), so pages need no network and look the same in the desktop app.
  'font-inter': path.join(ROOT, 'node_modules/@fontsource-variable/inter'),
  'font-fraunces': path.join(ROOT, 'node_modules/@fontsource-variable/fraunces'),
  'font-source-serif-4': path.join(ROOT, 'node_modules/@fontsource-variable/source-serif-4'),
  'font-caveat': path.join(ROOT, 'node_modules/@fontsource-variable/caveat'),
  'font-jetbrains-mono': path.join(ROOT, 'node_modules/@fontsource-variable/jetbrains-mono'),
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.wasm': 'application/wasm', '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json', '.sql': 'text/plain; charset=utf-8', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const sessions = new SessionManager();
const guard = createGuard();

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'cache-control': 'no-store', ...headers });
  res.end(body);
};
const json = (res, status, data) => send(res, status, JSON.stringify(data), { 'content-type': MIME['.json'] });

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

async function serveFile(res, baseDir, rel, cacheControl = 'no-cache') {
  const file = path.resolve(baseDir, '.' + path.posix.normalize('/' + rel));
  if (!file.startsWith(baseDir)) return send(res, 403, 'Forbidden');
  if (path.basename(file).startsWith('.')) return send(res, 404, 'Not found');
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': cacheControl });
    fs.createReadStream(file).pipe(res);
  } catch {
    send(res, 404, 'Not found');
  }
}

function sse(req, res, notebook) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(`event: hello\ndata: ${JSON.stringify({ state: sessions.state(notebook) })}\n\n`);
  const write = (chunk) => { if (!res.destroyed && !res.writableEnded) res.write(chunk); };
  const unsub = sessions.subscribe(notebook, (ev) => write(`data: ${JSON.stringify(ev)}\n\n`));
  const ping = setInterval(() => write(': ping\n\n'), 25_000);
  // Listen on the response: the request's 'close' can fire before the client is actually gone.
  res.on('close', () => { clearInterval(ping); unsub(); });
}

// Notify browsers when notebook or viewer files change (agents write files; viewers live-refresh).
// Notebooks may live in notebooks/ or in a saved/shared repo clone; clones are re-watched after settings change.
const watchers = new Map();
const timers = new Map();
const pending = new Map();
const debounce = (key, fn) => { clearTimeout(timers.get(key)); timers.set(key, setTimeout(fn, 250)); };

function watchNotebookRoot(dir) {
  watchers.get(dir)?.close();
  watchers.delete(dir);
  if (!fs.existsSync(dir)) return;
  watchers.set(dir, fs.watch(dir, { recursive: true }, (_e, file) => {
    if (!file) return;
    // A notebook may sit inside a folder: 'db/kafka/chapters/a.md' belongs to notebook 'kafka'.
    const hit = splitNotebookPath(dir, file);
    if (!hit || !NAME_RE.test(hit.name) || !hit.rest || hit.rest.split('/').some((p) => p.startsWith('.'))) return;
    const nb = hit.name;
    const files = pending.get(nb) || new Set();
    files.add(hit.rest);
    pending.set(nb, files);
    debounce(nb, () => {
      sessions.emit(nb, 'notebook_changed', { files: [...(pending.get(nb) || [])] });
      pending.delete(nb);
    });
  }));
}

function watch() {
  try {
    watchNotebookRoot(NOTEBOOKS_DIR);
    for (const place of REPO_PLACES) watchNotebookRoot(path.join(H2G2_DIR, place));
    if (!watchers.has(VIEWER)) watchers.set(VIEWER, fs.watch(VIEWER, { recursive: true }, () => debounce('__viewer', () => sessions.emitAll('framework_changed'))));
  } catch (err) {
    console.warn(`File watching unavailable (${err.message}); viewers won't live-refresh.`);
  }
}

async function api(req, res, parts) {
  const method = req.method;
  // /api/notebooks
  if (parts[0] === 'notebooks' && parts.length === 1 && method === 'GET') return json(res, 200, await listNotebooks({ sync: true }));
  if (parts[0] === 'places' && parts.length === 1 && method === 'GET') {
    return json(res, 200, { repos: await repoStatus(), notices: await placeNotices(), defaultMessages: DEFAULT_MESSAGES });
  }
  if (parts[0] === 'notebooks' && parts.length === 1 && method === 'POST') {
    const { name, title, scope, description, message, agentId, folder } = await readBody(req);
    await createNotebook(String(name || ''), { title, scope, description, folder: folder || '' });
    const job = message?.trim() ? await sessions.ask(name, { agentId, mode: 'new-chapter', message, autoApprove: true }) : null;
    return json(res, 201, { name, jobId: job?.id || null });
  }
  if (parts[0] === 'folders' && parts.length === 1 && method === 'GET') return json(res, 200, { folders: listFolders(), maxDepth: MAX_FOLDER_DEPTH });
  if (parts[0] === 'folders' && parts.length === 1 && method === 'POST') {
    const { name, parent = '' } = await readBody(req);
    return json(res, 201, await createFolder(String(name || ''), { parent: String(parent || '') }));
  }
  if (parts[0] === 'folders' && parts.length === 1 && method === 'PUT') {
    const { path: folder, name } = await readBody(req);
    const r = await renameFolder(String(folder || ''), String(name || ''), { isBusy: (n) => sessions.isBusy(n) });
    // Idle agent sessions were told the old directory; start them fresh so follow-ups use the new path.
    for (const n of r.notebooks) sessions.reset(n);
    return json(res, 200, r);
  }
  if (parts[0] === 'folders' && parts.length === 1 && method === 'DELETE') {
    const { path: folder } = await readBody(req);
    return json(res, 200, await deleteFolder(String(folder || '')));
  }
  if (parts[0] === 'notebooks' && parts[2] === 'folder' && method === 'PUT') {
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    const { folder = '' } = await readBody(req);
    return json(res, 200, await moveToFolder(name, String(folder || ''), { isBusy: (n) => sessions.isBusy(n) }));
  }
  if (parts[0] === 'notebooks' && parts[2] === 'archive' && method === 'POST') {
    // Works for empty folders too (no notebook.json yet), so it runs before the isNotebook check.
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    const { archived = true } = await readBody(req);
    return json(res, 200, { name, archived: await setArchived(name, !!archived) });
  }
  if (parts[0] === 'notebooks' && parts[2] === 'details' && method === 'PUT') {
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    const { title, description } = await readBody(req);
    try { return json(res, 200, { name, ...(await setDetails(name, { title, description })) }); }
    catch (err) { return json(res, 400, { error: err.message }); }
  }
  if (parts[0] === 'notebooks' && parts[2] === 'tags' && method === 'PUT') {
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    const { tags } = await readBody(req);
    if (!Array.isArray(tags)) return json(res, 400, { error: 'tags must be an array of strings' });
    return json(res, 200, { name, tags: await setTags(name, tags) });
  }
  if (parts[0] === 'notebooks' && parts[2] === 'place' && method === 'PUT') {
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    const { place } = await readBody(req);
    return json(res, 200, await movePlace(name, String(place), { isBusy: (n) => sessions.isBusy(n) }));
  }
  if (parts[0] === 'notebooks' && parts[2] === 'sync' && method === 'POST') {
    const name = parts[1];
    if (!locate(name)) return json(res, 404, { error: `No notebook folder "${name}"` });
    return json(res, 200, await syncNotebook(name, { messageFor: (ctx) => agentCommitMessage(ctx) }));
  }
  if (parts[0] === 'notebooks' && parts.length >= 2) {
    const name = parts[1];
    if (!(await isNotebook(name))) return json(res, 404, { error: `No notebook "${name}". Create it with: node framework/cli.mjs new ${name} --title "…" --scope general|org` });
    const action = parts[2];
    if (!action && method === 'GET') return json(res, 200, await loadNotebookForViewer(name));
    if (action === 'events' && method === 'GET') return sse(req, res, name);
    if (action === 'state' && method === 'GET') return json(res, 200, sessions.state(name));
    // Where the notebook's files are on this machine (the desktop app's "Show in Finder").
    if (action === 'location' && method === 'GET') { const at = locate(name); return json(res, 200, { name, place: at.place, folder: at.folder, dir: at.dir }); }
    if (action === 'validate' && method === 'GET') return json(res, 200, await validateNotebook(name));
    if (action === 'ask' && method === 'POST') {
      const job = await sessions.ask(name, await readBody(req));
      return json(res, 202, { jobId: job.id });
    }
    if (action === 'cancel' && method === 'POST') { sessions.cancel(name); return json(res, 200, { ok: true }); }
    if (action === 'reset' && method === 'POST') { sessions.reset(name); return json(res, 200, { ok: true }); }
    if (action === 'auto-approve' && method === 'POST') {
      const { on } = await readBody(req);
      sessions.setAutoApprove(name, !!on);
      return json(res, 200, { ok: true, on: !!on });
    }
    if (action === 'permission' && method === 'POST') {
      const { requestId, optionId } = await readBody(req);
      sessions.respondPermission(name, requestId, optionId || null);
      return json(res, 200, { ok: true });
    }
  }
  if (parts[0] === 'free-books' && parts.length === 1 && method === 'GET') {
    // Tabs open in Cmux. `error` says why there is no list (not running in Cmux, …); the dialog shows it.
    const pages = await listOpenPages().catch((err) => err);
    return json(res, 200, { known: await knownBooks(), ...(pages instanceof Error ? { pages: [], error: pages.message } : { pages: pages.filter((p) => !isOwnPage(p.link)) }) });
  }
  if (parts[0] === 'free-books' && parts[1] === 'open' && method === 'POST') return json(res, 200, await openKnownBook((await readBody(req)).url));
  if (parts[0] === 'free-books' && parts[1] === 'lesson' && method === 'POST') return json(res, 202, await freeBookLesson(await readBody(req)));
  if (parts[0] === 'agents' && parts[2] === 'test' && method === 'POST') return json(res, 200, await testAgent(parts[1]));
  if (parts[0] === 'agents' && method === 'GET') {
    const agents = await listAgents();
    const checks = await Promise.all(agents.map(checkAgent));
    return json(res, 200, { agents: agents.map((a, i) => ({ ...a, ...checks[i] })) });
  }
  if (parts[0] === 'modes' && method === 'GET') return json(res, 200, MODES);
  if (parts[0] === 'settings' && method === 'GET') return json(res, 200, { ...(await loadSettings()), permissionModes: PERMISSION_MODES, repoStatus: await repoStatus() });
  if (parts[0] === 'settings' && method === 'PUT') {
    const saved = await saveSettings(await readBody(req));
    watch(); // a freshly cloned repo needs watching too
    return json(res, 200, saved);
  }
  return json(res, 404, { error: 'Not found' });
}

// H2G2's own tab is no book (only matters when local addresses are allowed; book pages of the dummy run are assets).
const isOwnPage = (link) => new URL(link).port === String(PORT) && !/\/assets\//.test(link);

/** Read the open page of a free book, then ask the agent for one lesson from it, in an existing notebook or a new one. */
async function freeBookLesson({ surface, focus, notebook, newTitle, agentId, autoApprove }) {
  const title = String(newTitle || '').trim();
  const name = notebook ? String(notebook) : slugify(title);
  if (notebook ? !(await isNotebook(name)) : !title) throw new Error(notebook ? `No notebook "${name}"` : 'Give the new notebook a title');
  if (!notebook && locate(name)) throw new Error(`There is already a notebook called "${name}". Pick it from the list, or use another title.`);
  if (agentId) await getAgent(agentId);
  const page = await readOpenBook(String(surface || ''));
  if (!notebook) await createNotebook(name, { title, scope: 'general', description: `Lessons from ${page.book?.title || page.title}` });
  const what = `Lesson from ${page.book && page.book.title !== page.title ? `${page.book.title}: ` : ''}${page.title}`;
  const job = await sessions.ask(name, { agentId, mode: 'lesson', message: [what, String(focus || '').trim()].filter(Boolean).join('\n'), autoApprove }, { page });
  return { name, jobId: job.id };
}

/** Spawn the agent, run the ACP handshake + session/new, then shut it down. */
async function testAgent(id) {
  const agent = await getAgent(id);
  const started = Date.now();
  const conn = startAgent(agent, { cwd: ROOT });
  try {
    const init = await conn.initialize({ timeoutMs: INIT_TIMEOUT_MS });
    let session = null;
    let sessionError = null;
    try { session = await newSession(conn, ROOT); } catch (err) { sessionError = err.message; }
    return {
      ok: !!session, ms: Date.now() - started, protocolVersion: init?.protocolVersion, agentInfo: init?.agentInfo || null,
      authMethods: (init?.authMethods || []).map((a) => a.name || a.id), sessionError,
      hint: sessionError && agent.loginHint ? `Try: ${agent.loginHint}` : undefined,
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: err.message };
  } finally {
    conn.close();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    const isApi = p.startsWith('/api/');
    const refused = guard(req, isApi);
    if (refused) return json(res, refused.status, { error: refused.error });
    if (isApi) return await api(req, res, p.slice(5).split('/').filter(Boolean));
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (p === '/' || p === '/index.html') return serveFile(res, VIEWER, 'home.html');
    if (p === '/settings' || p === '/settings.html') return serveFile(res, VIEWER, 'settings.html');
    if (p.startsWith('/framework/')) return serveFile(res, VIEWER, p.slice('/framework/'.length));
    if (p.startsWith('/vendor/')) {
      const [, , lib, ...rest] = p.split('/');
      // Font files never change under a package version, so the browser may keep them (no refetch, no flash of fallback text per page).
      return VENDOR[lib] ? serveFile(res, VENDOR[lib], rest.join('/'), lib.startsWith('font-') ? 'public, max-age=604800' : undefined) : send(res, 404, 'Not found');
    }
    const m = /^\/notebooks\/([^/]+)(\/.*)?$/.exec(p);
    if (m) {
      const [, name, rest = ''] = m;
      if (!NAME_RE.test(name)) return send(res, 404, 'Not found');
      if (!rest) return send(res, 302, '', { location: `/notebooks/${name}/` });
      if (rest === '/' || rest === '/index.html') return serveFile(res, VIEWER, 'notebook.html');
      return serveFile(res, notebookDir(name), rest.slice(1));
    }
    send(res, 404, 'Not found');
  } catch (err) {
    if (!res.headersSent) json(res, err.status || 400, { error: err.message });
    else res.end();
  }
});

watch();
server.listen(PORT, HOST, () => {
  console.log(`H2G2 running at http://${HOST}:${PORT}/`);
  registerWithLaunchpad();
});

// Shows H2G2 in the shared Launchpad (agentapps_framework/bundled_apps/launchpad).
// Registers this server's pid and port; only warns when Launchpad is not running.
async function registerWithLaunchpad() {
  const helper = path.join(ROOT, 'agentapps_framework/bundled_apps/launchpad/scripts/register-self.mjs');
  if (!fs.existsSync(helper)) return;
  const { registerWithLaunchpad: register } = await import(helper);
  await register({ spec: path.join(ROOT, 'app.yml'), workspace: ROOT, port: PORT, start: process.env.LAUNCHPAD_START || 'npm start' });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { sessions.shutdown(); process.exit(0); });
