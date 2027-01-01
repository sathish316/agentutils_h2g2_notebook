import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NOTEBOOKS_DIR, createNotebook, setArchived, setDetails, setTags, normalizeTag, listNotebooks, addChapter, addReference, validateNotebook, loadNotebookForViewer, countWords, slugify, extractTopics } from '../lib/notebook.mjs';
import { parseInfo } from '../viewer/js/shared/fence.js';

const NAME = `zz-test-${process.pid}`;

test('slugify and topics', () => {
  assert.equal(slugify('Consumer Groups & Rebalancing!'), 'consumer-groups-rebalancing');
  const topics = extractTopics('# T\n## A\n```md\n## not a topic\n```\n## A\n## `B` *c*');
  assert.deepEqual(topics.map((t) => t.id), ['a', 'a-1', 'b-c']);
});

test('fence info parsing', () => {
  const i = parseInfo('python run autorun title="Hello world" height=300');
  assert.equal(i.lang, 'python');
  assert.ok(i.flags.has('run') && i.flags.has('autorun'));
  assert.deepEqual(i.opts, { title: 'Hello world', height: '300' });
});

test('word count: prose only', async (t) => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('# Two words\n\nDon’t count [this link](https://example.com/a/b) or [@ref-id] markers.'), 8);
  assert.equal(countWords('> [!NOTE]\n> One **two** `three`.\n\n```js\nnot these words\n```\n\nfour'), 4);
  assert.equal(countWords('````md\n```js\ninner\n```\nstill code\n````\n| a | b |\n|---|---|\n'), 2, 'a longer fence holds a shorter one');

  const name = `${NAME}-words`;
  t.after(() => fs.rm(path.join(NOTEBOOKS_DIR, name), { recursive: true, force: true }));
  await createNotebook(name, { title: 'Words', scope: 'general' });
  await addChapter(name, { title: 'One' });
  await addChapter(name, { title: 'Two', planned: true });
  await fs.writeFile(path.join(NOTEBOOKS_DIR, name, 'chapters/one.md'), '# One\n\n## Topic\nThree more words.\n');
  const { chapters } = (await loadNotebookForViewer(name)).toc;
  assert.equal(chapters[0].words, 5);
  assert.ok(!('words' in chapters[1]), 'a planned chapter has nothing to count');
});

test('notebook lifecycle + validation', async (t) => {
  t.after(() => fs.rm(path.join(NOTEBOOKS_DIR, NAME), { recursive: true, force: true }));
  await createNotebook(NAME, { title: 'Test', scope: 'general' });
  await addChapter(NAME, { title: 'Intro' });
  await addChapter(NAME, { title: 'Before intro', before: 'intro' });
  await addChapter(NAME, { title: 'Child', parent: 'intro' });
  const ref = await addReference(NAME, { category: 'Docs', title: 'Spec', url: 'https://example.com', chapter: 'intro' });
  const again = await addReference(NAME, { category: 'Docs', title: 'Spec 2', url: 'https://example.com', chapter: 'child' });
  assert.equal(again.id, ref.id);
  const file = path.join(NOTEBOOKS_DIR, NAME, 'chapters/intro.md');
  await fs.writeFile(file, `# Intro\n\n## One\nText [@${ref.id}] and [@missing].\n`);
  const v = await validateNotebook(NAME);
  assert.deepEqual(v.errors, ['chapters/intro.md: citation [@missing] has no entry in references.json']);
  const nb = await loadNotebookForViewer(NAME);
  assert.deepEqual(nb.toc.chapters.map((c) => c.id), ['before-intro', 'intro']);
  assert.equal(nb.toc.chapters[1].children[0].id, 'child');
  assert.deepEqual(nb.toc.chapters[1].topics, [{ id: 'one', title: 'One' }]);
});

test('planned chapters are promoted in place', async (t) => {
  const name = `${NAME}-plan`;
  t.after(() => fs.rm(path.join(NOTEBOOKS_DIR, name), { recursive: true, force: true }));
  await createNotebook(name, { title: 'Plan', scope: 'general' });
  await addChapter(name, { title: 'One' });
  await addChapter(name, { title: 'Two', summary: 'later', planned: true });
  await addChapter(name, { title: 'Three', planned: true });
  assert.deepEqual((await validateNotebook(name)).errors, []);
  const listed = async () => { const n = (await listNotebooks()).find((x) => x.name === name); return [n.chapterCount, n.writtenCount]; };
  assert.deepEqual(await listed(), [3, 1], 'the library counts the plan and what is written apart');
  let nb = await loadNotebookForViewer(name);
  assert.equal(nb.toc.chapters[1].status, 'planned');
  assert.equal(nb.toc.chapters[1].file, undefined);
  const promoted = await addChapter(name, { id: 'two' });
  assert.ok(promoted.promoted);
  nb = await loadNotebookForViewer(name);
  assert.deepEqual(nb.toc.chapters.map((c) => [c.id, c.status || 'written']), [['one', 'written'], ['two', 'written'], ['three', 'planned']]);
  assert.equal(nb.toc.chapters[1].summary, 'later');
  assert.deepEqual(await listed(), [3, 2]);
  assert.deepEqual((await validateNotebook(name)).errors, []);
});

test('archive and unarchive', async (t) => {
  const name = `${NAME}-arch`;
  t.after(() => fs.rm(path.join(NOTEBOOKS_DIR, name), { recursive: true, force: true }));
  await createNotebook(name, { title: 'Arch', scope: 'general' });
  const find = async () => (await listNotebooks()).find((n) => n.name === name);
  assert.ok(!(await find()).archived);
  await setArchived(name, true);
  assert.equal((await find()).archived, true);
  assert.equal((await validateNotebook(name)).errors.length, 0);
  await setArchived(name, false);
  assert.ok(!('archived' in (await find())));
});

test('edit title and description', async (t) => {
  const name = `${NAME}-details`;
  t.after(() => fs.rm(path.join(NOTEBOOKS_DIR, name), { recursive: true, force: true }));
  await createNotebook(name, { title: 'Old', description: 'old d', scope: 'general' });
  assert.deepEqual(await setDetails(name, { title: '  New  ', description: ' new d ' }), { title: 'New', description: 'new d' });
  const nb = (await listNotebooks()).find((n) => n.name === name);
  assert.equal(nb.title, 'New');
  assert.equal(nb.description, 'new d');
  await setDetails(name, { description: '' });
  assert.equal((await listNotebooks()).find((n) => n.name === name).title, 'New');
  await assert.rejects(setDetails(name, { title: '  ' }), /empty/);
  assert.equal((await validateNotebook(name)).errors.length, 0);
});

test('archive an empty folder, then start it', async (t) => {
  const name = `${NAME}-empty`;
  const dir = path.join(NOTEBOOKS_DIR, name);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(dir, { recursive: true });
  const find = async () => (await listNotebooks()).find((n) => n.name === name);
  assert.equal((await find()).initialized, false);
  await setArchived(name, true);
  assert.equal((await find()).archived, true);
  await setArchived(name, false);
  assert.ok(!(await find()).archived);
  await setArchived(name, true);
  await createNotebook(name, { title: 'Started', scope: 'general' });
  const nb = await find();
  assert.ok(nb.initialized && nb.archived, 'stays archived once started');
  await assert.rejects(fs.access(path.join(dir, '.archived')));
});

test('tags: normalize, set, clear, and carry over from an empty folder', async (t) => {
  assert.equal(normalizeTag('#Jira Platform'), 'jira-platform');
  assert.equal(normalizeTag('  ##'), '');
  const name = `${NAME}-tags`;
  const dir = path.join(NOTEBOOKS_DIR, name);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(dir, { recursive: true });
  const find = async () => (await listNotebooks()).find((n) => n.name === name);
  assert.deepEqual((await find()).tags, []);
  assert.deepEqual(await setTags(name, ['#JDM', 'org', 'jdm', '!!']), ['jdm', 'org']);
  assert.deepEqual((await find()).tags, ['jdm', 'org']);
  await createNotebook(name, { title: 'Tagged', scope: 'org' });
  assert.deepEqual((await find()).tags, ['jdm', 'org'], 'tags survive starting the notebook');
  await assert.rejects(fs.access(path.join(dir, '.tags.json')));
  await setTags(name, ['kafka']);
  assert.deepEqual((await find()).tags, ['kafka']);
  assert.equal((await validateNotebook(name)).errors.length, 0);
  await setTags(name, []);
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'notebook.json'), 'utf8'));
  assert.ok(!('tags' in meta));
});
