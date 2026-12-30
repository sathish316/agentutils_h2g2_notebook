// Lessons from a free book open in Cmux, end to end over HTTP with a fake `cmux` command and a fake agent.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { knownBooks, publicAddress, shareInPage, statedLicence } from '../lib/free-books.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'h2g2-free-books-'));
const at = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const PROMPT = path.join(tmp, 'prompt.txt');
const CMUX_LOG = path.join(tmp, 'cmux.log');
const servers = [];

async function start(extra = {}) {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), LAUNCHPAD_REGISTER: '0', H2G2_DIR: path.join(tmp, 'h2g2'), H2G2_NOTEBOOKS_DIR: path.join(tmp, 'notebooks'),
    H2G2_CMUX: at('../../dummy-data/cmux/fake-cmux.mjs'), FAKE_CMUX_BASE: base, FAKE_CMUX_LOG: CMUX_LOG, H2G2_LOCAL_BOOKS: '1', ...extra,
  };
  const server = spawn(process.execPath, [at('../server/index.mjs')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(server);
  await new Promise((resolve, reject) => { server.stdout.on('data', (d) => String(d).includes('running at') && resolve()); server.on('exit', () => reject(new Error('server exited'))); });
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return Object.assign(call, { base });
}
const idle = async (name) => {
  for (let i = 0; i < 300; i++) {
    if (!(await call('GET', `/api/notebooks/${name}/state`)).data.running) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail('the lesson did not finish');
};

let call;
before(async () => {
  await fs.cp(at('../../dummy-data/notebooks'), path.join(tmp, 'notebooks'), { recursive: true });
  call = await start();
  const agents = { teacher: { name: 'Teacher', command: process.execPath, args: [at('./fixtures/fake-lesson-agent.mjs')], env: { LESSON_LOG: PROMPT } } };
  assert.equal((await call('PUT', '/api/settings', { defaultAgent: 'teacher', agents })).status, 200);
});
beforeEach(() => fs.rm(PROMPT, { force: true }));
after(async () => { for (const s of servers) { s.removeAllListeners('exit'); s.kill(); } await fs.rm(tmp, { recursive: true, force: true }); });

test('only public web addresses count, without what could carry a session', () => {
  assert.equal(publicAddress('https://lean-lang.org/functional_programming_in_lean/Monads/?token=x#monads'), 'https://lean-lang.org/functional_programming_in_lean/Monads/');
  for (const url of ['http://localhost:4242/', 'http://127.0.0.1/', 'http://10.1.2.3/a', 'http://192.168.1.4/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[::ffff:10.0.0.1]/', 'http://wiki/page', 'https://docs.corp/x', 'https://me:pw@example.org/', 'file:///etc/hosts', 'about:blank', '']) assert.equal(publicAddress(url), null, url);
});

test('the known books have an address, a licence and a line about them', async () => {
  const books = await knownBooks();
  assert.ok(books.some((b) => /Lean/.test(b.title)));
  for (const b of books) {
    assert.match(b.url, /^https:\/\/.+\/$/, 'ends in / so that it only matches its own pages');
    for (const k of ['title', 'author', 'licence', 'about']) assert.ok(b[k], `${b.title}: ${k}`);
  }
});

test('compares what a tab shows with the public page', () => {
  const prose = 'A structure groups several values into one, and each of its fields has a name and a type that the reader can look up.';
  assert.equal(shareInPage(prose, `<main><p>${prose.replace('several values', '<em>several</em>\n values')}</p></main>`), 1);
  assert.ok(shareInPage(`${prose} ∀ x, P x`, `<p>${prose}</p><span>\\(\\forall x, P x\\)</span>`) > 0.7, 'a formula may differ');
  assert.equal(shareInPage(prose, `<p>Sign in to read on.</p><script>${prose}</script><!-- ${prose} -->`), 0);
  assert.ok(shareInPage(`${prose} ${'and the rest of the chapter goes on for members with many other words '.repeat(5)}`, `<p>${prose}</p>`) < 0.5, 'a preview is not the page');
  assert.equal(shareInPage('', '<p>x</p>'), 0);
});

test('finds the licence a page states', () => {
  assert.equal(statedLicence('<a href="https://creativecommons.org/licenses/by-sa/4.0/">licence</a>'), 'CC BY-SA 4.0');
  assert.equal(statedLicence('<a href="https://creativecommons.org/publicdomain/zero/1.0/">'), 'public domain (Creative Commons)');
  assert.equal(statedLicence('<p>© 2025. Text licensed under CC BY 4.0.</p>'), 'CC BY 4.0');
  assert.equal(statedLicence('<p>All rights reserved.</p>'), '');
});

test('lists the pages open in Cmux, not H2G2 itself', async () => {
  const { data } = await call('GET', '/api/free-books');
  assert.deepEqual(data.pages.map((p) => p.surface).sort(), ['surface:2', 'surface:3', 'surface:4']);
  assert.ok(data.pages.every((p) => !/secret|#/.test(p.link)));
  assert.ok(data.known.length);
});

test('a lesson: the page goes to the agent, one chapter comes back, and the page is saved nowhere', async () => {
  const r = await call('POST', '/api/free-books/lesson', { surface: 'surface:2', newTitle: 'Tea by numbers', focus: 'Why zero cups works' });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.name, 'tea-by-numbers');
  await idle('tea-by-numbers');

  const prompt = await fs.readFile(PROMPT, 'utf8');
  const page = /<<<page (\w+)\n([\s\S]+)\npage \1>>>/.exec(prompt)[2];
  assert.match(page, /^3\. Counting Cups[\s\S]+two grams & the pot itself "drinks"[\s\S]+#eval grams 4 {3}-- 9[\s\S]+empty pot takes\.$/);
  assert.match(prompt, /- Licence: CC BY 4\.0/);
  assert.match(prompt, /> Lesson from 3\. Counting Cups\n> Why zero cups works/);
  assert.match(prompt, /learning plan/, 'the first lesson plans the notebook');
  assert.doesNotMatch(prompt, /secret|undefined|\{\{/);

  const nb = (await call('GET', '/api/notebooks/tea-by-numbers')).data;
  assert.deepEqual(nb.toc.chapters.map((c) => c.title), ['Recipes are functions']);
  const [ref] = nb.references.categories[0].items;
  assert.deepEqual([ref.source, ref.url], ['book', `${call.base}/notebooks/tea-brewing/assets/free-book.html`]);
  assert.deepEqual((await call('GET', '/api/notebooks/tea-by-numbers/validate')).data, { errors: [], warnings: [] });
  for (const dir of ['h2g2', 'notebooks/tea-by-numbers']) {
    for (const f of await fs.readdir(path.join(tmp, dir), { recursive: true, withFileTypes: true })) {
      if (f.isFile()) assert.doesNotMatch(await fs.readFile(path.join(f.parentPath, f.name), 'utf8'), /empty pot takes/, f.name);
    }
  }

  const more = await call('POST', '/api/free-books/lesson', { surface: 'surface:2', notebook: 'tea-brewing' });
  assert.equal(more.status, 202, JSON.stringify(more.data));
  await idle('tea-brewing');
  assert.doesNotMatch(await fs.readFile(PROMPT, 'utf8'), /notebook's first request/);
});

test('refuses what is not free to read, and leaves no empty notebook behind', async () => {
  const refused = async (body, why) => {
    const r = await call('POST', '/api/free-books/lesson', { surface: 'surface:2', newTitle: 'Nope', ...body });
    assert.equal(r.status, 400);
    assert.match(r.data.error, why);
  };
  await refused({ surface: 'surface:3' }, /without signing in, and most of what this tab shows is missing/);
  await refused({ surface: 'surface:4' }, /too little text/);
  await refused({ surface: 'surface:6' }, /no longer open/);
  await refused({ surface: '--help' }, /no longer open/);
  await refused({ newTitle: 'Tea by numbers' }, /already a notebook/);
  await refused({ newTitle: ' ' }, /title/);
  await refused({ notebook: 'missing' }, /No notebook/);
  await refused({ agentId: 'nobody' }, /Unknown agent/);
  assert.equal((await call('GET', '/api/notebooks/nope')).status, 404);
  const direct = await call('POST', '/api/notebooks/tea-brewing/ask', { mode: 'lesson', message: 'x', page: { text: 'x' } });
  assert.equal(direct.status, 400);
});

test('pages on this machine or a private network are never read', async () => {
  const strict = await start({ H2G2_LOCAL_BOOKS: '' });
  assert.deepEqual((await strict('GET', '/api/free-books')).data.pages, []);
  assert.match((await strict('POST', '/api/free-books/lesson', { surface: 'surface:2', newTitle: 'Nope' })).data.error, /public website/);
});

test('opens a known book in Cmux, and nothing else', async () => {
  const [book] = await knownBooks();
  assert.equal((await call('POST', '/api/free-books/open', { url: book.url })).status, 200);
  assert.match(await fs.readFile(CMUX_LOG, 'utf8'), new RegExp(`new-pane --type browser .*--url ${book.url}`));
  assert.equal((await call('POST', '/api/free-books/open', { url: 'https://example.org/' })).status, 400);
});

test('outside Cmux the dialog says what to do', async () => {
  const outside = await start({ FAKE_CMUX_DOWN: '1' });
  const { data } = await outside('GET', '/api/free-books');
  assert.deepEqual(data.pages, []);
  assert.match(data.error, /Access denied.*npm run cmux/);
  const missing = await start({ H2G2_CMUX: path.join(tmp, 'no-such-cmux') });
  assert.match((await missing('GET', '/api/free-books')).data.error, /Cmux was not found/);
});
