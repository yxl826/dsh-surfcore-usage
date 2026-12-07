/**
 * SurfCore 每日调用次数上限（默认 700/天）——**更新不回退**实现
 *
 * 为什么这样做：
 *   · SurfCore 原生只有「单会话每天最多醒 N 次」（tokenGuard.maxWakesPerDay），
 *     没有全局「今天总共调用模型多少次」的上限。
 *   · 直接改 SurfCore 源码，一次更新就会被覆盖。
 *
 * 三层设计，只有第 3 层碰 SurfCore，且每次 DSH 启动幂等重打：
 *   1. 计数（本插件，只读）：从账本 state/token-usage.jsonl 数去重后的 turn 记录
 *   2. 落盘（用户数据）：~/.dsh/surfcore/daily-calls.json
 *   3. 闸门（SurfCore 补丁）：token-guard.js 里插入读该文件、超限拦截的判断
 *
 * 上限放 SurfCore config.json 的 tokenGuard.maxDailyCalls（也是用户数据）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MARK_BEGIN = '/* === daily-call-cap:begin（由 dsh-surfcore-usage 自动维护，请勿手改） === */';
export const MARK_END = '/* === daily-call-cap:end === */';
export const IMPORT_MARK = '/* === daily-call-cap:imports（dsh-surfcore-usage 自动维护） === */';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const SURFCORE_DIR = path.join(DSH_HOME, 'surfcore');
export const CAP_FILE = path.join(SURFCORE_DIR, 'daily-calls.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/**
 * 找 SurfCore 源码根目录（账本 state/token-usage.jsonl 在这里）。
 * 顺序：配置里的 qqbotRoot → 常见位置 → DSH 插件目录。
 */
export function detectRoot() {
  const cfg = readJson(path.join(SURFCORE_DIR, 'config.json'), {});
  const candidates = [
    cfg && cfg.qqbotRoot,
    path.join(os.homedir(), 'Documents', 'surfcore'),
    path.join(os.homedir(), 'surfcore'),
    path.join(DSH_HOME, 'plugins', 'surfcore'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'state', 'token-usage.jsonl'))
        || fs.existsSync(path.join(dir, 'src', 'token-guard.js'))) return dir;
    } catch { /* 继续 */ }
  }
  return null;
}

export function localDay(ts) {
  return new Date(Number(ts) || Date.now()).toLocaleDateString('sv-SE', { timeZone: 'UTC' });
}

/**
 * 读上限（tokenGuard.maxDailyCalls），0/缺失 = 不限。
 * 优先读 **运行中的** 配置 $DSH_HOME/surfcore/config.json（用户数据，更新不覆盖），
 * 仓库里的 config.json 只是模板，可能没有这个键。
 */
export function readLimit(root) {
  const candidates = [path.join(SURFCORE_DIR, 'config.json')];
  if (root) candidates.push(path.join(root, 'config.json'));
  for (const file of candidates) {
    const cfg = readJson(file, null);
    if (!cfg) continue;
    const v = Number(cfg.tokenGuard && cfg.tokenGuard.maxDailyCalls);
    if (Number.isFinite(v) && v > 0) return Math.round(v);
    if (cfg.tokenGuard) return 0; // 读到了配置但这个键没设
  }
  return 0;
}

/** 从账本数当天去重后的调用次数 */
export function countCalls(root, day) {
  const d = day || localDay();
  const base = root || detectRoot() || SURFCORE_DIR;
  const file = path.join(base, 'state', 'token-usage.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return 0; }
  const seen = new Set();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || rec.k !== 'turn' || !rec.t) continue;
    if (localDay(rec.t) !== d) continue;
    const b = rec.b || {};
    const tokens = ['cacheMiss', 'cacheHit', 'cacheWrite', 'output']
      .reduce(function (s, k) { return s + (Number(b[k]) || 0); }, 0);
    if (!tokens) continue;
    const r = rec.retry == null ? 0 : rec.retry;
    seen.add(String(rec.sid) + '|' + rec.turn + '|' + rec.step + '|' + r);
  }
  return seen.size;
}

/** 刷新计数文件 */
export function refreshCapState(root, day) {
  const d = day || localDay();
  const limit = readLimit(root);
  const calls = countCalls(root, d);
  const blocked = limit > 0 && calls >= limit;
  writeJson(CAP_FILE, { day: d, calls: calls, limit: limit, blocked: blocked, at: Date.now(), source: 'dsh-surfcore-usage' });
  return { day: d, calls: calls, limit: limit, blocked: blocked };
}

const IMPORT_BODY = [
  IMPORT_MARK,
  "import { existsSync as __capExists, readFileSync as __capRead } from 'node:fs';",
  "import { join as __capJoin } from 'node:path';",
  "import { homedir as __capHome } from 'node:os';",
  '',
].join('\n');

const PATCH_BODY = [
  MARK_BEGIN,
  '  // 全局每日调用次数上限（dsh-surfcore-usage 维护）：读计数文件，超了就拦。',
  '  // 只拦自动唤醒；@ / 叫名字 这类 direct 仍放行，避免跨天前叫不应。',
  '  try {',
  '    if (direct !== true) {',
  "      const __capPath = __capJoin(__capJoin(process.env.DSH_HOME || __capJoin(__capHome(), '.dsh'), 'surfcore'), 'daily-calls.json');",
  "      const __cap = __capExists(__capPath) ? JSON.parse(__capRead(__capPath, 'utf8')) : null;",
  '      const __today = new Date().toLocaleDateString("sv-SE", { timeZone: "UTC" });',
  '      if (__cap && __cap.day === __today && Number(__cap.limit) > 0 && Number(__cap.calls) >= Number(__cap.limit)) {',
  '        return {',
  '          blocked: true,',
  '          reason: "dailyCalls",',
  '          dayCount: Number(__cap.calls),',
  '          maxDay: Number(__cap.limit),',
  '          free: free,',
  '          retryAfterMs: Math.max(60000, msUntilNextLocalDay(now)),',
  '          error: "每日调用上限：今天已调用 " + Number(__cap.calls) + "/" + Number(__cap.limit) + " 次，暂停自动唤醒（@ / 叫名字 / 提问不受限）"',
  '        };',
  '      }',
  '    }',
  '  } catch (e) { /* 计数文件坏了不影响原有逻辑 */ }',
  '  ' + MARK_END,
].join('\n');

/**
 * 幂等补丁：顶部 import + evaluateWakeBudget 里的闸门。
 */
export function ensurePatched(root) {
  const file = path.join(root || detectRoot() || SURFCORE_DIR, 'src', 'token-guard.js');
  if (!fs.existsSync(file)) return { ok: false, action: 'missing-file', file: file };
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, action: 'error', error: String((e && e.message) || e) }; }

  const actions = [];
  try {
    if (src.indexOf(IMPORT_MARK) < 0) {
      src = IMPORT_BODY + src;
      actions.push('import');
    }
    if (src.indexOf(MARK_BEGIN) < 0) {
      const anchor = '  if (g.enabled === false) return { blocked: false, dayCount, maxDay, free };';
      if (src.indexOf(anchor) < 0) return { ok: false, action: 'anchor-not-found', file: file, actions: actions };
      src = src.replace(anchor, anchor + '\n' + PATCH_BODY);
      actions.push('gate');
    }
    if (actions.length === 0) return { ok: true, action: 'already', file: file };
    fs.copyFileSync(file, file + '.dailycap.bak');
    fs.writeFileSync(file, src, 'utf8');
    return { ok: true, action: 'patched', file: file, actions: actions };
  } catch (e) {
    return { ok: false, action: 'error', error: String((e && e.message) || e), actions: actions };
  }
}

/** 补丁是否在位 */
export function isPatched(root) {
  const file = path.join(root || detectRoot() || SURFCORE_DIR, 'src', 'token-guard.js');
  try {
    const s = fs.readFileSync(file, 'utf8');
    return s.indexOf(MARK_BEGIN) >= 0 && s.indexOf(IMPORT_MARK) >= 0;
  } catch { return false; }
}
