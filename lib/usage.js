/**
 * SurfCore 用量数据层（独立插件版）
 *
 * 读 SurfCore 的账本 / 当日快照 / 额度，按日聚合 Token 与人民币，
 * 并生成文本图表或图片卡片的输入。**只读 SurfCore 的文件，不修改它。**
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const DSH_SURFCORE = path.join(DSH_HOME, 'surfcore');
// 插件自己的数据目录（配置 + 归档）
export const PLUGIN_HOME = path.join(DSH_HOME, 'surfcore-usage');
export const HISTORY_DIR = path.join(PLUGIN_HOME, 'history');
// 旧版（bridge 补丁）的归档位置：读它以便历史不丢
const LEGACY_HISTORY = path.join(DSH_SURFCORE, 'extensions', 'surf-usage', 'history');

const DAILY_FILE = path.join(DSH_SURFCORE, 'token-usage-daily.json');
const BUDGET_FILE = path.join(DSH_SURFCORE, 'token-budget.json');

export function localDay(ts = Date.now()) {
  return new Date(Number(ts) || Date.now()).toLocaleDateString('sv-SE');
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* 忽略 */ }
}

/** 从 SurfCore 的插件配置里猜 surfcore 根目录 */
export function detectSurfCoreRoot() {
  const candidates = [
    readJson(path.join(DSH_SURFCORE, 'config.json'), {})?.qqbotRoot,
    path.join(os.homedir(), 'Documents', 'surfcore'),
    path.join(os.homedir(), 'surfcore'),
    path.join(DSH_HOME, 'plugins', 'surfcore'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'src', 'bridge.js')) && fs.existsSync(path.join(c, 'package.json'))) return c;
    } catch { /* 继续 */ }
  }
  return null;
}

/** 从 SurfCore 配置里猜主人 QQ 与 OneBot 连接信息 */
export function detectSurfCoreSettings(root) {
  const cfg = readJson(path.join(root || DSH_SURFCORE, 'config.json'), {});
  const snow = cfg?.snowluma || {};
  return {
    ownerQQ: String(cfg?.ownerQQ ?? cfg?.admin?.qq ?? '').trim(),
    httpUrl: String(snow.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    wsUrl: String(snow.wsUrl || 'ws://127.0.0.1:3001'),
    // HTTP 与 WS 在 SnowLuma 里是两个独立令牌：accessToken 用于 HTTP 发送，
    // wsAccessToken 必须另有其值，否则 WS 握手会 401。
    accessToken: String(snow.accessToken || ''),
    wsAccessToken: detectWsToken(snow),
  };
}

/** 从 SnowLuma 的 OneBot 配置里读 wsServers 的 accessToken */
export function detectWsToken(snow) {
  const homes = [
    snow?.homeDir,
    path.join(os.homedir(), 'SnowLuma2'),
  ].filter(Boolean);
  for (const home of homes) {
    const cfgDir = path.join(home, 'config');
    let files = [];
    try {
      files = fs.readdirSync(cfgDir).filter((f) => /^onebot_.*\.json$/i.test(f));
    } catch { continue; }
    for (const f of files) {
      const conf = readJson(path.join(cfgDir, f), null);
      const tok = conf?.networks?.wsServers?.[0]?.accessToken;
      if (tok) return String(tok);
    }
  }
  return '';
}

// 价目表：从 SurfCore 的 src/model-prices.js 动态载入，保持与它同口径
let priceMod;
let priceCache;
async function getPriceModule(root) {
  if (priceMod !== undefined) return priceMod;
  try {
    const p = path.join(root, 'src', 'model-prices.js');
    priceMod = fs.existsSync(p) ? await import(pathToFileURL(p).href) : null;
  } catch { priceMod = null; }
  return priceMod;
}

async function getPriceTable(root) {
  if (priceCache) return priceCache;
  const mod = await getPriceModule(root);
  if (!mod?.resolvePriceTable) return null;
  try {
    const cfg = readJson(path.join(root, 'config.json'), {});
    priceCache = mod.resolvePriceTable(cfg?.pricing);
  } catch { priceCache = null; }
  return priceCache;
}

function categoryOfKey(key) {
  const k = String(key ?? '');
  if (k.startsWith('group:') || k.startsWith('private:')) return 'qq';
  if (k.startsWith('bili')) return 'bili';
  return 'other';
}

const sumTokens = (b) => ['cacheMiss', 'cacheHit', 'cacheWrite', 'output']
  .reduce((s, k) => s + (Number(b?.[k]) || 0), 0);

/**
 * 按本地日期聚合账本（只取 k=turn；k=base 是会话累计快照，计入会重复）。
 * 同时按价目表折算人民币。
 */
export async function aggregateLedger(root, date) {
  const out = { qq: 0, bili: 0, other: 0, samples: 0, cost: { qq: 0, bili: 0, other: 0 }, costOk: false };
  if (!root) return out;
  const file = path.join(root, 'state', 'token-usage.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  const mod = await getPriceModule(root);
  const table = await getPriceTable(root);

  const chosen = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.k !== 'turn' || !rec.t) continue;
    if (localDay(rec.t) !== date) continue;
    const tokens = sumTokens(rec.b);
    if (!tokens) continue;
    const sk = `${rec.sid}|${rec.turn}|${rec.step}|${rec.retry ?? 0}`;
    const seq = Number.isFinite(Number(rec.seq)) ? Number(rec.seq) : -1;
    const prev = chosen.get(sk);
    if (prev && prev.seq >= seq) continue;
    let cost = null;
    if (mod?.priceUsage && table) {
      try { cost = mod.priceUsage(rec.b, { model: rec.model, at: rec.t, table }).cost.total; } catch { cost = null; }
    }
    chosen.set(sk, { seq, tokens, cat: categoryOfKey(rec.key), cost });
  }
  for (const s of chosen.values()) {
    out[s.cat] += s.tokens;
    out.samples += 1;
    if (s.cost != null) { out.cost[s.cat] += s.cost; out.costOk = true; }
  }
  return out;
}

/** 当天快照归档，保证以后能查历史 B站 */
export function archiveToday() {
  try {
    if (!fs.existsSync(DAILY_FILE)) return;
    const snap = readJson(DAILY_FILE, null);
    if (!snap?.day) return;
    writeJson(path.join(HISTORY_DIR, `${snap.day}.json`), snap);
  } catch { /* 忽略 */ }
}

function readArchive(day) {
  return readJson(path.join(HISTORY_DIR, `${day}.json`), null)
    || readJson(path.join(LEGACY_HISTORY, `${day}.json`), null);
}

export async function dayUsage(root, date) {
  const today = localDay();
  const isToday = date === today;
  const agg = await aggregateLedger(root, date);

  let qq = agg.qq;
  let other = agg.other;
  let bili = 0;
  let biliNote = '';
  let cost = { ...agg.cost, bili: 0 };
  let costOk = agg.costOk;

  if (isToday) {
    const snap = readJson(DAILY_FILE, null);
    if (snap?.day === today) {
      qq = Number(snap.qq?.tokens) || agg.qq;
      bili = Number(snap.bili?.tokens) || 0;
      other = Number(snap.other?.tokens) || agg.other;
      if (snap.qq?.cost != null) {
        cost = {
          qq: Number(snap.qq.cost) || 0,
          bili: Number(snap.bili?.cost) || 0,
          other: Number(snap.other?.cost) || 0,
        };
        costOk = true;
      }
    }
    archiveToday();
  } else {
    const arch = readArchive(date);
    if (arch?.day === date) {
      bili = Number(arch.bili?.tokens) || 0;
      if (arch.qq?.tokens != null) qq = Number(arch.qq.tokens) || qq;
      if (arch.other?.tokens != null) other = Number(arch.other.tokens) || other;
      if (arch.qq?.cost != null) {
        cost = {
          qq: Number(arch.qq.cost) || 0,
          bili: Number(arch.bili?.cost) || 0,
          other: Number(arch.other?.cost) || 0,
        };
        costOk = true;
      }
    } else {
      biliNote = '（B站历史无存档，仅当日快照可查）';
    }
  }

  const total = qq + bili + other;
  return { date, qq, bili, other, total, cost, costTotal: cost.qq + cost.bili + cost.other, costOk, biliNote, isToday };
}

export function limits() {
  const b = readJson(BUDGET_FILE, {});
  const l = b?.limits || {};
  const tok = (k) => { const v = Number(l?.[k]?.tokens); return Number.isFinite(v) && v > 0 ? v : 0; };
  const cny = (k) => { const v = Number(l?.[k]?.cny); return Number.isFinite(v) && v > 0 ? v : 0; };
  return {
    qq: tok('qq'), bili: tok('bili'), other: tok('other'), total: tok('total'),
    cny: { qq: cny('qq'), bili: cny('bili'), other: cny('other'), total: cny('total') },
  };
}

export async function lastDays(root, days = 7) {
  const out = [];
  const now = Date.now();
  for (let i = days - 1; i >= 0; i--) {
    const key = localDay(now - i * 86400000);
    const agg = await aggregateLedger(root, key);
    const arch = readArchive(key);
    const snap = key === localDay() ? readJson(DAILY_FILE, null) : null;
    const bili = (snap?.day === key ? Number(snap?.bili?.tokens) || 0 : 0)
      || (arch?.day === key ? Number(arch?.bili?.tokens) || 0 : 0);
    out.push({ day: key, total: agg.qq + agg.other + bili });
  }
  return out;
}

/** 删除单日账本记录（先备份） */
export function clearDay(root, date) {
  const today = localDay();
  if (!root) return { ok: false, error: 'SurfCore 路径未配置' };
  const file = path.join(root, 'state', 'token-usage.jsonl');
  const bakDir = path.join(PLUGIN_HOME, 'backup');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let removed = 0;
  try {
    fs.mkdirSync(bakDir, { recursive: true });
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { raw = ''; }
    const kept = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { kept.push(line); continue; }
      if (rec?.k === 'turn' && rec.t && localDay(rec.t) === date) { removed += 1; continue; }
      kept.push(line);
    }
    if (removed > 0) {
      fs.writeFileSync(path.join(bakDir, `ledger-${date}-${stamp}.jsonl.bak`), raw, 'utf8');
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, kept.map((l) => `${l}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }

  // 归档
  let archRemoved = false;
  const archFile = path.join(HISTORY_DIR, `${date}.json`);
  if (fs.existsSync(archFile)) {
    try { fs.renameSync(archFile, path.join(bakDir, `archive-${date}-${stamp}.json.bak`)); archRemoved = true; } catch { /* 忽略 */ }
  }

  // 今天：快照归零
  let snapReset = false;
  if (date === today && fs.existsSync(DAILY_FILE)) {
    try {
      const snap = readJson(DAILY_FILE, {});
      fs.writeFileSync(path.join(bakDir, `daily-${date}-${stamp}.json.bak`), JSON.stringify(snap, null, 2), 'utf8');
      const zero = () => ({ cost: 0, tokens: 0 });
      writeJson(DAILY_FILE, { ...snap, qq: zero(), bili: zero(), other: zero(), total: zero(), sessions: {} });
      snapReset = true;
    } catch { /* 忽略 */ }
  }

  return { ok: true, removed, archRemoved, snapReset, bakDir, isToday: date === today };
}

// ── 文本渲染 ────────────────────────────────────────────────────────────
const fmt = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-US');
const pct = (used, limit) => {
  const l = Number(limit);
  if (!Number.isFinite(l) || l <= 0) return null;
  return ((Math.max(0, Number(used) || 0) / l) * 100).toFixed(2);
};
function bar(ratio, width = 20) {
  const r = Math.max(0, Number(ratio) || 0);
  if (r > 1) {
    const ov = Math.min(Math.ceil((r - 1) * width), width / 2 | 0);
    return '█'.repeat(width) + '▶' + '█'.repeat(ov) + ' 超额';
  }
  const f = Math.round(r * width);
  return '█'.repeat(f) + '░'.repeat(width - f);
}
const SPARK = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
function sparkline(vals) {
  const v = (vals || []).map((x) => Math.max(0, Number(x) || 0));
  if (!v.length) return '';
  const mx = Math.max(...v, 1);
  return v.map((x) => SPARK[Math.min(7, Math.floor((x / mx) * 7.999))]).join('');
}
function compact(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return fmt(v);
}

export async function renderText(root, date) {
  const u = await dayUsage(root, date);
  const lim = limits();
  const tr = lim.total > 0 ? u.total / lim.total : null;
  const cny = u.costOk ? `¥${u.costTotal.toFixed(2)}` : '—';
  const lines = [`━━ SurfCore 用量 · ${date} ━━━━━━━━━━━`, ''];
  if (tr == null) lines.push(`◉ 合计 ${fmt(u.total)} token  ·  ${cny}  ·  日限额不限`);
  else {
    lines.push(`◉ 合计占用 ${(tr * 100).toFixed(1)}%  ${bar(tr)}`);
    lines.push(`  ${fmt(u.total)} / ${fmt(lim.total)} token  ·  剩余 ${fmt(Math.max(0, lim.total - u.total))}`);
    lines.push(`  花费 ${cny}  ·  日限额不限`);
  }
  lines.push('');
  for (const [label, used, limit, c] of [
    ['B站', u.bili, lim.bili, u.cost.bili],
    ['QQ ', u.qq, lim.qq, u.cost.qq],
    ['其他', u.other, lim.other, u.cost.other],
  ]) {
    const r = limit > 0 ? used / limit : null;
    const p = r == null ? '不限' : `${(r * 100).toFixed(1)}%`;
    lines.push(`${label} ${r == null ? bar(0) : bar(r)} ${p.padStart(6)}  ${compact(used)}${u.costOk ? `  ¥${c.toFixed(2)}` : ''}`);
  }
  if (u.biliNote) lines.push(`  ${u.biliNote}`);
  lines.push('');
  if (u.isToday) {
    const t = await lastDays(root, 7);
    lines.push(`近7日 ${sparkline(t.map((x) => x.total))}  合计 ${compact(t.reduce((s, x) => s + x.total, 0))} token`);
    lines.push('');
  }
  lines.push('── 明细 ────────────────────────');
  lines.push(`B站：${fmt(u.bili)} token / ${u.costOk ? u.cost.bili.toFixed(2) + '元' : '—'}`);
  lines.push(`QQ：${fmt(u.qq)} token / ${u.costOk ? u.cost.qq.toFixed(2) + '元' : '—'}`);
  lines.push(`其他：${fmt(u.other)} token / ${u.costOk ? u.cost.other.toFixed(2) + '元' : '—'}`);
  if (u.costOk) lines.push(`人民币：¥${u.costTotal.toFixed(2)}${lim.cny.total > 0 ? ` / 限额 ¥${lim.cny.total.toFixed(2)}` : ''}`);
  return lines.join('\n');
}

// ── 图片渲染 ────────────────────────────────────────────────────────────
function findPython() {
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'),
    'python', 'python3',
  ];
  for (const p of cands) {
    try {
      if (p === 'python' || p === 'python3' || fs.existsSync(p)) {
        execFileSync(p, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 8000 });
        return p;
      }
    } catch { /* 继续 */ }
  }
  return null;
}

/** 生成图片 base64；失败返回 null（调用方回退文本） */
export async function renderImage(root, date) {
  try {
    const py = findPython();
    if (!py) return null;
    const script = path.join(MODULE_DIR, 'render.py');
    if (!fs.existsSync(script)) return null;
    const u = await dayUsage(root, date);
    const lim = limits();
    const trend = u.isToday ? (await lastDays(root, 7)).map((x) => ({ day: x.day.slice(5), total: x.total })) : [];
    const payload = {
      date: u.date, bili: u.bili, qq: u.qq, other: u.other, total: u.total,
      lim, cost: { ...u.cost, total: u.costTotal }, costOk: u.costOk,
      trend, biliNote: u.biliNote,
    };
    const dir = path.join(PLUGIN_HOME, 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    const jsonFile = path.join(dir, `${process.pid}-${Date.now()}.json`);
    const pngFile = path.join(dir, `${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(jsonFile, JSON.stringify(payload), 'utf8');
    execFileSync(py, [script, jsonFile, pngFile], { timeout: 30000, stdio: 'ignore' });
    const b64 = fs.readFileSync(pngFile).toString('base64');
    try { fs.rmSync(jsonFile, { force: true }); fs.rmSync(pngFile, { force: true }); } catch { /* 忽略 */ }
    return b64;
  } catch {
    return null;
  }
}