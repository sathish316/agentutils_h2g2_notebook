// The dummy notebooks (dummy-data/, used by `npm run dummy`) stay valid, and the offline dummy agent's
// "add topic" script still produces a valid chapter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startAgent, handshake, newSession } from '../server/acp-client.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h2g2-dummy-'));
const notebooks = path.join(tmp, '.dummy', 'notebooks');
fs.cpSync(path.join(ROOT, 'dummy-data', 'notebooks'), notebooks, { recursive: true });
const env = { ...process.env, H2G2_DIR: path.join(tmp, 'h2g2'), H2G2_NOTEBOOKS_DIR: notebooks };
const validate = (name) => execFileSync(process.execPath, [path.join(ROOT, 'framework', 'cli.mjs'), 'validate', name], { env, encoding: 'utf8' });

test('dummy notebooks validate', () => {
  for (const name of ['tea-brewing', 'kitchen-chemistry', 'sourdough']) assert.match(validate(name), /ok/);
});

test('dummy agent adds a topic to the tea chapter', async () => {
  const client = startAgent(
    {
      command: process.execPath,
      args: [path.join(ROOT, 'agentapps_framework/acp_framework/ts/dummy/dummy-agent.ts')],
      env: { DUMMY_ACP_SCRIPT: path.join(ROOT, 'dummy-data', 'dummy-agent.json') },
    },
    {
      cwd: tmp,
      fs: {
        readTextFile: async ({ path: p }) => fs.readFileSync(p, 'utf8'),
        writeTextFile: async ({ path: p, content }) => fs.writeFileSync(p, content),
      },
    },
  );
  try {
    await handshake(client);
    const { sessionId } = await newSession(client, tmp);
    await client.prompt(sessionId, '- Name: tea-brewing\n...\nAdd one `## ` topic to this chapter');
  } finally {
    client.close();
  }
  const chapter = fs.readFileSync(path.join(notebooks, 'tea-brewing', 'chapters', 'tea-basics.md'), 'utf8');
  assert.match(chapter, /^## Choosing a teapot$/m);
  assert.match(validate('tea-brewing'), /ok/);
});
