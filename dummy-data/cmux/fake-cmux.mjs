#!/usr/bin/env node
// Stands in for the `cmux` command in dummy runs and tests (H2G2_CMUX). Knows only the commands framework/lib/cmux.mjs
// uses. Its tabs show pages that H2G2 itself serves (FAKE_CMUX_BASE), so nothing goes to the internet.
import fs from 'node:fs';

const base = process.env.FAKE_CMUX_BASE;
const BOOK = new URL('../notebooks/tea-brewing/assets/free-book.html', import.meta.url);
const tab = (n, title, url) => ({ ref: `surface:${n}`, type: 'browser', title, url });
const TABS = [
  tab(3, 'Members’ corner (made up, needs an account)', `${base}/notebooks/tea-brewing/assets/free-book.html?chapter=members`),
  tab(2, '3. Counting Cups', `${base}/notebooks/tea-brewing/assets/free-book.html?session=secret#recipe`),
  tab(4, 'Still loading', `${base}/notebooks/tea-brewing/assets/gone.html`),
  tab(5, 'H2G2 · Library', `${base}/`),
  tab(6, 'Blank', 'about:blank'),
];
const fail = (msg) => { console.error(`Error: ${msg}`); process.exit(1); };
const args = process.argv.slice(2);

/** Roughly what a browser's innerText gives for <main>. */
const shown = () => /<main>([\s\S]*)<\/main>/.exec(fs.readFileSync(BOOK, 'utf8'))[1]
  .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\n(?=[A-Z\d])/g, '\n\n').trim();
const MEMBERS = 'Welcome back. Only people who signed in can see this paragraph about storing old tea, which the public page does not have. '.repeat(4);

if (process.env.FAKE_CMUX_DOWN) fail('Access denied - only processes started inside cmux can connect');
if (process.env.FAKE_CMUX_LOG) fs.appendFileSync(process.env.FAKE_CMUX_LOG, `${args.join(' ')}\n`);

if (args[0] === 'tree') {
  console.log(JSON.stringify({ windows: [{ ref: 'window:1', workspaces: [{ ref: 'workspace:1', panes: [
    { ref: 'pane:1', surfaces: [{ ref: 'surface:1', type: 'terminal', title: 'H2G2', url: null }] }, { ref: 'pane:2', surfaces: TABS },
  ] }] }] }));
} else if (args[0] === 'ping') {
  console.log('PONG');
} else if (args[0] === 'new-pane') {
  console.log('OK surface:9 pane:3');
} else if (args[0] === 'browser' && args[1] === '--surface' && args[3] === 'get' && args[4] === 'text') {
  const text = { 'surface:2': shown, 'surface:3': () => MEMBERS, 'surface:4': () => 'Loading…' }[args[2]];
  if (!text) fail(`Surface not found: ${args[2]}`);
  if (args[5] !== 'main') fail(`Element not found: ${args[5]}`);
  console.log(text());
} else {
  fail(`Unknown command: ${args.join(' ')}`);
}
