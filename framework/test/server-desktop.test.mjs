// What the desktop app and the offline viewer need from the server: bundled fonts and a notebook's place on disk.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'h2g2-desktop-'));
const SERVER = fileURLToPath(new URL('../server/index.mjs', import.meta.url));
const VIEWER = fileURLToPath(new URL('../viewer/', import.meta.url));
const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const base = `http://127.0.0.1:${port}`;
let server;

before(async () => {
  await fs.mkdir(path.join(tmp, 'notebooks'), { recursive: true });
  server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', LAUNCHPAD_REGISTER: '0', H2G2_DIR: path.join(tmp, 'h2g2'), H2G2_NOTEBOOKS_DIR: path.join(tmp, 'notebooks') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/api/modes`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(async () => { server?.kill(); await fs.rm(tmp, { recursive: true, force: true }); });

test('the desktop app recognises the server by /api/modes', async () => {
  const modes = await (await fetch(`${base}/api/modes`)).json();
  assert.ok('new-chapter' in modes, 'desktop/main.mjs looks for the new-chapter mode');
});

test('every font file that fonts.css and the pages ask for is served, as a cacheable woff2', async () => {
  const css = await fs.readFile(path.join(VIEWER, 'css/fonts.css'), 'utf8');
  const sheets = [...css.matchAll(/@import url\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(sheets.length >= 5, 'fonts.css imports the bundled font stylesheets');
  for (const sheet of sheets) {
    const res = await fetch(base + sheet);
    assert.equal(res.status, 200, sheet);
    assert.match(res.headers.get('content-type'), /text\/css/);
    assert.match(await res.text(), /@font-face/);
  }
  const preloads = new Set();
  for (const page of ['home.html', 'notebook.html', 'settings.html']) {
    const html = await fs.readFile(path.join(VIEWER, page), 'utf8');
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic/, `${page} loads no remote fonts`);
    for (const m of html.matchAll(/rel="preload" as="font"[^>]*href="([^"]+)"/g)) preloads.add(m[1]);
  }
  assert.ok(preloads.size >= 2);
  for (const font of preloads) {
    const res = await fetch(base + font);
    assert.equal(res.status, 200, font);
    assert.equal(res.headers.get('content-type'), 'font/woff2');
    assert.match(res.headers.get('cache-control'), /max-age=\d{4,}/, 'fonts may be kept by the browser');
    await res.arrayBuffer();
  }
});

test('every stylesheet and script a page links to exists', async () => {
  for (const page of ['home.html', 'notebook.html', 'settings.html']) {
    const html = await fs.readFile(path.join(VIEWER, page), 'utf8');
    const links = [...html.matchAll(/(?:href|src)="(\/framework\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(links.some((l) => l.endsWith('/css/base.css')) && links.some((l) => l.endsWith('/js/boot.js')), page);
    for (const link of links) assert.equal((await fetch(base + link)).status, 200, `${page}: ${link}`);
  }
});

test('location says where a notebook lives on disk, and 404s for one that does not exist', async () => {
  const made = await fetch(`${base}/api/notebooks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'finder', title: 'Finder', scope: 'general' }) });
  assert.equal(made.status, 201);
  const at = await (await fetch(`${base}/api/notebooks/finder/location`)).json();
  assert.equal(at.place, 'local');
  assert.equal(at.folder, '');
  assert.equal(await fs.realpath(at.dir), await fs.realpath(path.join(tmp, 'notebooks', 'finder')));
  assert.equal((await fetch(`${base}/api/notebooks/nope/location`)).status, 404);
});

// The framework's rules (0.8.0) for an app with no sign-in, applied through framework/server/guard.mjs.
const ask = (url, { method = 'GET', headers = {}, body } = {}) => fetch(base + url, { method, headers, body });

test('a name other than this computer is refused, on pages and on the API (DNS rebinding)', async () => {
  // fetch() does not let a caller set Host, so these go through http.request.
  const statusFor = (url, host) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  for (const url of ['/', '/api/notebooks', '/framework/css/base.css']) assert.equal(await statusFor(url, 'evil.example'), 403, url);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) assert.equal(await statusFor('/api/notebooks', host), 200, host);
});

test('the API refuses another site\'s page, and takes its own pages and tools that send no Origin', async () => {
  const create = (headers) => ask('/api/notebooks', { method: 'POST', headers, body: JSON.stringify({ name: `g${Math.random().toString(36).slice(2, 8)}`, title: 'Guard', scope: 'general' }) });
  // A form or fetch on another site: a "simple" request needs no preflight, so only this check stops it.
  assert.equal((await create({ 'content-type': 'text/plain', origin: 'https://evil.example' })).status, 403);
  // A sandboxed frame (a `viz` block in a chapter) has the origin "null".
  assert.equal((await create({ 'content-type': 'text/plain', origin: 'null' })).status, 403);
  assert.equal((await ask('/api/notebooks', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status, 403);
  // H2G2's own page, and curl / the CLI / the desktop app's main process.
  assert.equal((await create({ 'content-type': 'application/json', origin: base })).status, 201);
  assert.equal((await create({ 'content-type': 'application/json' })).status, 201);
});

test('notebook files stay loadable from a sandboxed viz frame', async () => {
  const frame = { origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' };
  assert.equal((await ask('/notebooks/finder/notebook.json', { headers: frame })).status, 200);
  assert.equal((await ask('/vendor/marked/marked.esm.js', { headers: frame })).status, 200);
});
