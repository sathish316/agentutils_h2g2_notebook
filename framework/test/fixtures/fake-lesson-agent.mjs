// Fake ACP agent for the free-book tests: saves the prompt to LESSON_LOG, then writes a chapter through the CLI like a
// real agent would.
import fs from 'node:fs';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-lesson' }, authMethods: [] } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's1' } });
  if (msg.method !== 'session/prompt') return;
  const { text } = msg.params.prompt[0];
  fs.writeFileSync(process.env.LESSON_LOG, text);
  const name = /^- Name: (.+)$/m.exec(text)[1];
  const link = /^- Address: (.+)$/m.exec(text)[1];
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8' }));
  const chapter = cli('chapter', name, '--title', 'Recipes are functions');
  const ref = cli('ref', name, '--category', 'Books', '--title', 'The book', '--url', link, '--source', 'book', '--chapter', chapter.id);
  fs.writeFileSync(chapter.path, `# Recipes are functions\n\nOne rule covers every pot [@${ref.id}].\n\n## Key takeaways\n\n- Write the rule once.\n`);
  send({ id: msg.id, result: { stopReason: 'end_turn' } });
});
