// Talks to Cmux (https://cmux.com), the terminal H2G2 can run in, through its `cmux` command: list the browser tabs
// that are open, read one, open one. Cmux only answers programs that were started from one of its terminals, so the
// H2G2 server has to run in Cmux (npm run cmux).
import { execFile } from 'node:child_process';

// H2G2_CMUX points at another command (the tests and `npm run dummy` use a fake one).
const command = () => process.env.H2G2_CMUX || process.env.CMUX_BUNDLED_CLI_PATH || 'cmux';
const TIMEOUT_MS = 30_000;
const HOW = 'Start H2G2 from a Cmux terminal with `npm run cmux`.';

function cmux(args) {
  return new Promise((resolve, reject) => {
    execFile(command(), args, { timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout.replace(/\r?\n$/, ''));
      if (err.code === 'ENOENT') return reject(new Error(`Cmux was not found. ${HOW}`));
      if (err.killed) return reject(new Error(`Cmux did not answer in ${TIMEOUT_MS / 1000} seconds.`));
      const said = String(stderr || stdout || err.message).trim().split('\n')[0].replace(/^error:\s*/i, '');
      // Cmux refuses programs that were not started in it, and has no socket when the app is closed.
      const outside = /access denied|socket|connect/i.test(said);
      reject(new Error(`Cmux said: ${said}${outside ? ` ${HOW}` : ''}`));
    });
  });
}

/** Every browser tab open in Cmux, in all windows and workspaces: [{ surface, title, url }]. Does not change focus. */
export async function listTabs() {
  const out = await cmux(['tree', '--all', '--json']);
  let tree;
  try { tree = JSON.parse(out); } catch { throw new Error('Cmux gave a list of open tabs that H2G2 could not read. Check that Cmux is up to date.'); }
  const found = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'browser' && node.ref) found.set(node.ref, { surface: node.ref, title: node.title || '', url: node.url || '' });
    for (const v of Object.values(node)) walk(v);
  };
  walk(tree);
  return [...found.values()];
}

/** The text a tab shows inside the first element that matches selector. */
export const tabText = (surface, selector) => cmux(['browser', '--surface', surface, 'get', 'text', selector]);

/** Open an address in a new browser pane beside the terminal. */
export const openTab = (url) => cmux(['new-pane', '--type', 'browser', '--direction', 'right', '--focus', 'false', '--url', url]);
