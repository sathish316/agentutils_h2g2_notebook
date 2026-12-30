// Free books open in a Cmux browser tab. H2G2 takes the text of the page the reader has open, and an agent turns it into
// one lesson. "Free" is checked, not assumed: H2G2 asks for the same address without any sign-in, and only goes on when
// what the tab shows is there too. A page behind an account, a paywall or a company network is refused.
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import { randomUUID } from 'node:crypto';
import { FRAMEWORK_DIR } from './paths.mjs';
import { listTabs, openTab, tabText } from './cmux.mjs';

const CONTENT = ['main', '[role="main"]', 'article', 'body']; // where book sites keep the page's own text
const MIN_TEXT = 300;
const MAX_TEXT = 120_000; // a very long chapter; the agent is told when the end is missing
const MAX_HTML = 10_000_000;
const FETCH_TIMEOUT_MS = 20_000;
const SAMPLES = 200;
const SAME = 0.5; // formulas and code can differ between the tab and the raw page; prose does not

export const knownBooks = async () => JSON.parse(await fs.readFile(path.join(FRAMEWORK_DIR, 'free-books.json'), 'utf8')).books;

// ---- which tabs -----------------------------------------------------------------------------------------
const PRIVATE = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) PRIVATE.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 127], ['::ffff:0:0', 96], ['fc00::', 7], ['fe80::', 10]]) PRIVATE.addSubnet(ip, bits, 'ipv6');
const isPrivateIp = (ip) => PRIVATE.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
// The tests and `npm run dummy` serve their made-up book from this machine.
const localAllowed = () => process.env.H2G2_LOCAL_BOOKS === '1';

/** The address to read and cite, without query or fragment (either can carry a session), or null for a private one. */
export function publicAddress(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const local = net.isIP(host) ? isPrivateIp(host) : !host.includes('.') || /\.(local|localhost|internal|lan|home|corp|intranet)$/i.test(host);
  return local && !localAllowed() ? null : `${u.origin}${u.pathname}`;
}

/** Tabs that could be a free book, the ones H2G2 knows first: [{ surface, title, link, book }]. */
export async function listOpenPages() {
  const books = await knownBooks();
  const pages = (await listTabs()).flatMap((t) => {
    const link = publicAddress(t.url);
    if (!link) return [];
    const book = books.find((b) => link.startsWith(b.url)) || null;
    return [{ surface: t.surface, title: t.title.trim() || link, link, book }];
  });
  return pages.sort((a, b) => !!b.book - !!a.book);
}

/** Open one of the known books in Cmux. Only those: the address comes from the browser. */
export async function openKnownBook(url) {
  const book = (await knownBooks()).find((b) => b.url === url);
  if (!book) throw new Error('H2G2 only opens the books on its list. Open any other book in Cmux yourself.');
  await openTab(book.url);
  return book;
}

// ---- is it free to read ---------------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const codePoint = (n) => { try { return String.fromCodePoint(n); } catch { return ' '; } };
const plainText = (html) => html
  .replace(/<!--[\s\S]*?-->|<(script|style|template)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]*>/g, '')
  .replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) => (hex ? codePoint(parseInt(hex, 16)) : dec ? codePoint(Number(dec)) : ENTITIES[name.toLowerCase()] ?? all));
const squash = (s) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** How much of the text is in the page as anyone gets it: 0 to 1, from runs of five words spread over the text. */
export function shareInPage(text, html) {
  const words = text.split(/\s+/).map(squash).filter(Boolean);
  const page = squash(plainText(html));
  const runs = Math.max(0, words.length - 4);
  if (!runs) return 0;
  const n = Math.min(SAMPLES, runs);
  let hits = 0;
  for (let i = 0; i < n; i++) {
    const at = Math.floor((i * runs) / n);
    if (page.includes(words.slice(at, at + 5).join(''))) hits++;
  }
  return hits / n;
}

/** The licence a page states, e.g. "CC BY-SA 4.0", or ''. */
export function statedLicence(html) {
  const link = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/(\d\.\d)/i.exec(html);
  if (link) return link[1].toLowerCase() === 'publicdomain' ? 'public domain (Creative Commons)' : `CC ${link[2].toUpperCase()} ${link[3]}`;
  return /\bCC[ -]BY(?:-[A-Z]{2})*(?: \d\.\d)?\b/.exec(plainText(html))?.[0] ?? '';
}

/** The page as a visitor without an account gets it. fetch() sends no cookies. */
async function fetchAsAnyone(link) {
  const refuse = (why) => { throw new Error(`H2G2 only uses books that anyone can read without signing in, and ${why}`); };
  const { hostname } = new URL(link);
  if (!localAllowed() && !net.isIP(hostname)) {
    const ips = await lookup(hostname, { all: true }).catch(() => []);
    if (ips.some((a) => isPrivateIp(a.address))) refuse('this page is on a private network.');
  }
  let res;
  try {
    res = await fetch(link, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'text/html' } });
  } catch (err) {
    throw new Error(`H2G2 could not reach ${hostname} to check that this book is free to read (${err.cause?.code || err.message}).`);
  }
  if (!res.ok) refuse(`${hostname} answered ${res.status} when H2G2 asked for this page that way.`);
  const html = await res.text();
  if (html.length > MAX_HTML) refuse('this page is too large to check.');
  return { html, refuse };
}

// ---- reading --------------------------------------------------------------------------------------------
/**
 * The open page of a free book: { id, title, link, book, licence, text, cut }. Nothing is written to disk. Refuses a tab
 * that is gone, shows too little text, or shows something that is not free to read.
 */
export async function readOpenBook(surface) {
  const open = (await listOpenPages()).find((p) => p.surface === surface);
  if (!open) throw new Error('That tab is no longer open, or it is not on a public website. Refresh the list and pick again.');
  let text = '';
  for (const selector of CONTENT) {
    // Cmux answers with an error when the page has no such element.
    text = (await tabText(surface, selector).catch(() => '')).trim();
    if (text.length >= MIN_TEXT) break;
  }
  if (text.length < MIN_TEXT) throw new Error('This page shows too little text for a lesson. Open a chapter, wait until it has loaded, and try again.');
  const { html, refuse } = await fetchAsAnyone(open.link);
  if (shareInPage(text, html) < SAME) refuse('most of what this tab shows is missing when H2G2 asks for the page that way.');
  return {
    id: randomUUID().slice(0, 8), title: open.title, link: open.link, book: open.book, licence: open.book?.licence || statedLicence(html),
    text: text.slice(0, MAX_TEXT), cut: text.length > MAX_TEXT,
  };
}
