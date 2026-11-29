// 离线自测：不启动 DSH，直接跑数据层，验证聚合与出图
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { detectSurfCoreRoot, renderText, renderImage, dayUsage } from '../lib/usage.js';

const root = detectSurfCoreRoot();
console.log('surfCorePath =', root || '(未找到)');
if (!root) process.exit(1);

const today = new Date().toLocaleDateString('sv-SE');
const u = await dayUsage(root, today);
console.log('today =', today);
console.log('  qq   =', u.qq.toLocaleString(), ' ¥' + u.cost.qq.toFixed(2));
console.log('  bili =', u.bili.toLocaleString(), ' ¥' + u.cost.bili.toFixed(2));
console.log('  other=', u.other.toLocaleString(), ' ¥' + u.cost.other.toFixed(2));
console.log('  total=', u.total.toLocaleString(), ' ¥' + u.costTotal.toFixed(2), ' costOk=' + u.costOk);

console.log('\n--- renderText ---');
console.log(await renderText(root, today));

const b64 = await renderImage(root, today);
console.log('\n--- renderImage ---');
console.log('base64 length:', b64 ? b64.length : 'NULL');
if (b64) {
  const out = path.join(os.tmpdir(), 'surfcore-usage-selftest.png');
  fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  console.log('written:', out, fs.statSync(out).size, 'bytes');
}