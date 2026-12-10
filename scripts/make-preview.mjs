import { renderImage } from '../lib/usage.js';
import fs from 'node:fs';
import path from 'node:path';

const root = 'C:\\Users\\Administrator\\Documents\\surfcore';
const date = '2026-12-10';
const outDir = path.resolve('preview');
fs.mkdirSync(outDir, { recursive: true });

const bgPath = path.resolve('preview/user-background.jpg');
const bg = fs.existsSync(bgPath) ? 'file:///' + bgPath.replace(/\\/g, '/') : '';

for (const theme of ['dark', 'light']) {
  const b64 = await renderImage(root, date, {
    device: true,
    style: { theme, background: bg, opacity: 0, blur: 24, accent: '' },
  });
  if (!b64) { console.log(theme, 'FAILED'); continue; }
  const file = path.join(outDir, `usage-${theme}.png`);
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  console.log(theme, '->', file, fs.statSync(file).size, 'bytes');
}
