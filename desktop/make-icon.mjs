// Renders desktop/icon.svg to desktop/icon.png (1024×1024, transparent) with Electron's own Chromium: `npm run app:icon`.
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
app.dock?.hide();
app.whenReady().then(async () => {
  const svg = fs.readFileSync(path.join(HERE, 'icon.svg'), 'utf8');
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block}</style>${svg}`)}`);
  await new Promise((r) => setTimeout(r, 300));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  fs.writeFileSync(path.join(HERE, 'icon.png'), image.resize({ width: 1024, height: 1024, quality: 'best' }).toPNG());
  console.log('wrote desktop/icon.png');
  app.quit();
});
