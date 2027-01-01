// macOS takes the Cmd+Tab label from the running bundle, even after app.setName().
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import electron from 'electron';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
let executable = electron;
if (process.platform === 'darwin') {
  const contents = path.join(root, 'dist', 'desktop', 'H2G2-darwin-' + process.arch, 'H2G2.app', 'Contents');
  const app = path.join(contents, 'Resources', 'app');
  executable = path.join(contents, 'MacOS', 'H2G2');
  function current() {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(app, 'app-config.json'), 'utf8'));
      return config.root === root && config.node === process.execPath && fs.existsSync(executable)
        && ['main.mjs', 'preload.cjs', 'icon.png'].every(file =>
          fs.readFileSync(path.join(app, file)).equals(fs.readFileSync(path.join(import.meta.dirname, file))))
        && ['build.mjs', '../package.json', '../node_modules/electron/package.json'].every(file =>
          fs.statSync(path.join(import.meta.dirname, file)).mtimeMs <= fs.statSync(path.join(app, 'app-config.json')).mtimeMs);
    } catch { return false; }
  }
  if (!current()) execFileSync(process.execPath, [path.join(import.meta.dirname, 'build.mjs')], { stdio: 'inherit' });
} else {
  args.unshift(root);
}
if (process.platform === 'win32') execFileSync(executable, args, { stdio: 'inherit' });
else process.execve(executable, [executable, ...args], process.env);
