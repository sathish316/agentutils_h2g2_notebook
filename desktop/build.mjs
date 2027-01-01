// Builds a double-clickable H2G2 app for this machine: `npm run app:build`.
//
// The app is a thin shell: it holds desktop/main.mjs, the preload and the icon, plus app-config.json naming THIS checkout.
// Notebooks, the server, the viewer and node_modules stay here in the repo (agents work in the repo and read AGENTS.md),
// so the app follows `git pull` without a rebuild; rebuild only when desktop/ changes or the checkout moves.
// Output: dist/desktop/H2G2-<platform>-<arch>/ (H2G2.app on macOS). Drag it to /Applications or run it where it is.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'dist/desktop');
const STAGE = path.join(OUT, 'stage');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const electronVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/electron/package.json'), 'utf8')).version;

/** macOS wants an .icns: build one from icon.png with the system's own tools. */
function icns() {
  const set = path.join(OUT, 'H2G2.iconset');
  fs.rmSync(set, { recursive: true, force: true });
  fs.mkdirSync(set, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const file = path.join(set, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
      execFileSync('sips', ['-z', String(size * scale), String(size * scale), path.join(HERE, 'icon.png'), '--out', file], { stdio: 'ignore' });
    }
  }
  const out = path.join(OUT, 'H2G2.icns');
  execFileSync('iconutil', ['-c', 'icns', set, '-o', out]);
  fs.rmSync(set, { recursive: true, force: true });
  return out;
}

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
for (const file of ['main.mjs', 'preload.cjs', 'icon.png']) fs.copyFileSync(path.join(HERE, file), path.join(STAGE, file));
fs.writeFileSync(path.join(STAGE, 'package.json'), `${JSON.stringify({ name: 'h2g2-desktop', productName: 'H2G2', version: pkg.version, description: pkg.description, type: 'module', main: 'main.mjs' }, null, 2)}\n`);
// The checkout to serve, and the Node that built the app as a fallback when none is on the login shell's PATH.
fs.writeFileSync(path.join(STAGE, 'app-config.json'), `${JSON.stringify({ root: ROOT, node: process.execPath }, null, 2)}\n`);

const [appPath] = await packager({
  dir: STAGE,
  out: OUT,
  name: 'H2G2',
  appBundleId: 'local.h2g2.desktop',
  appVersion: pkg.version,
  appCategoryType: 'public.app-category.education',
  electronVersion,
  platform: process.platform,
  arch: process.arch,
  icon: process.platform === 'darwin' ? icns() : path.join(HERE, 'icon.png'),
  overwrite: true,
  prune: false,
  asar: false,
  quiet: true,
});
fs.rmSync(STAGE, { recursive: true, force: true });
fs.rmSync(path.join(OUT, 'H2G2.icns'), { force: true });

const app = process.platform === 'darwin' ? path.join(appPath, 'H2G2.app') : appPath;
console.log(`Built ${path.relative(ROOT, app)}`);
console.log(`It serves the notebooks in ${ROOT}.`);
if (process.platform === 'darwin') console.log(`Open it:  open "${app}"\nInstall:  cp -R "${app}" /Applications/`);
