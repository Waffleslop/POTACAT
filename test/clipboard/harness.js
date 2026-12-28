'use strict';
// Electron main for test/clipboard-electron-test.js. Runs the two clipboard
// writes main.js makes, lifted from its source, and reads them back.
const { app, clipboard, ClipboardItem, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const out = process.argv.find((a) => a.startsWith('--out=')).slice(6);
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
const imageCall = src.match(/await clipboard\.write\(\[new ClipboardItem\(.*\)\]\);/);
const textCall = src.match(/await clipboard\.writeText\(String\(text \|\| ''\)\);/);

app.whenReady().then(async () => {
  const r = {};
  try {
    const AsyncFunction = (async () => {}).constructor;
    const bgra = Buffer.alloc(8 * 4 * 4);
    for (let i = 0; i < bgra.length; i += 4) { bgra[i] = 10; bgra[i + 1] = 200; bgra[i + 2] = 90; bgra[i + 3] = 255; }
    const image = nativeImage.createFromBitmap(bgra, { width: 8, height: 4 });
    await new AsyncFunction('clipboard', 'ClipboardItem', 'image', imageCall[0])(clipboard, ClipboardItem, image);
    const items = await clipboard.read();
    const item = items.find((i) => i.types.includes('image/png'));
    const back = nativeImage.createFromBuffer(Buffer.from(await (await item.getType('image/png')).arrayBuffer()));
    r.size = back.getSize();
    r.pixel = [...back.toBitmap().subarray(0, 4)];
    await new AsyncFunction('clipboard', 'text', textCall[0])(clipboard, 'K3SBP 14.074');
    r.text = await clipboard.readText();
  } catch (e) { r.error = e.stack || String(e); }
  fs.writeFileSync(out, JSON.stringify(r));
  app.exit(0);
});
