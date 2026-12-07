/**
 * 模型失败自动切换（429 限流 / 超时）
 *
 * 场景：默认用 zai/glm-4.7-flash，遇到 429 或连接超时就切到 zai/glm-4.6v-flash，
 * 并把 SurfCore 的模型设置同步过去（让 QQ 侧和 DSH 侧一致）。
 *
 * 实现要点：
 *   · 只包 llm.stream；只有在**还没吐出任何 chunk**时失败才重试，避免重复输出。
 *   · 只对配置里列出的路由生效；其它模型行为不变。
 *   · 切换成功后写 SurfCore /api/dsh/model（尽力而为，失败只记日志）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG_FILE = path.join(DSH_HOME, 'surfcore-usage', 'model-failover.json');
const SURFCORE_ROOT = path.join(os.homedir(), 'Documents', 'surfcore');
const TOKEN_FILE = path.join(SURFCORE_ROOT, 'state', 'console-token');

export const DEFAULTS = Object.freeze({
  enabled: true,
  // provider/model -> 备用 provider/model
  routes: {
    'zai/glm-4.7-flash': 'zai/glm-4.6v-flash',
  },
  // 判定为「限流/超时」的模式
  patterns: ['429', 'rate limit', 'rate_limit', 'too many requests', 'timeout', 'timed out', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'socket hang up'],
  // 切换后是否同步 SurfCore
  syncSurfCore: true,
  // 这些错误**绝不触发换通道**：流中途断开换了也照样断，只会把 SurfCore 配置改脏。
  neverSwitchPatterns: ['without finish', 'stream ended', 'STREAM_INTERRUPTED'],
});

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}
function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

export function readConfig() {
  const saved = readJson(CONFIG_FILE, null);
  if (!saved || typeof saved !== 'object') { writeJson(CONFIG_FILE, DEFAULTS); return { ...DEFAULTS, routes: { ...DEFAULTS.routes } }; }
  return {
    enabled: saved.enabled !== false,
    routes: saved.routes && typeof saved.routes === 'object' ? { ...saved.routes } : { ...DEFAULTS.routes },
    patterns: Array.isArray(saved.patterns) && saved.patterns.length ? saved.patterns : DEFAULTS.patterns,
    neverSwitch: Array.isArray(saved.neverSwitchPatterns) ? saved.neverSwitchPatterns : DEFAULTS.neverSwitchPatterns,
    syncSurfCore: saved.syncSurfCore !== false,
  };
}

function isRetryableError(err, patterns, neverSwitch = []) {
  const text = `${err?.message ?? err} ${err?.code ?? ''} ${err?.cause?.code ?? ''} ${err?.cause?.message ?? ''}`.toLowerCase();
  // 先排除「永不换通道」的错误（例如流中途断开）
  if (neverSwitch.some((p) => text.includes(String(p).toLowerCase()))) return false;
  return patterns.some((p) => text.includes(String(p).toLowerCase()));
}

async function syncSurfCoreModel(provider, model, { log }) {
  try {
    const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (!token) return false;
    const r = await fetch('http://127.0.0.1:3100/api/dsh/model', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-console-token': token },
      body: JSON.stringify({ provider, model, reasoningEffort: '' }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => null);
    if (j && j.ok) { log(`[model-failover] 已同步 SurfCore 模型 -> ${provider}/${model}`); return true; }
    log(`[model-failover] 同步 SurfCore 失败: ${JSON.stringify(j).slice(0, 160)}`);
    return false;
  } catch (e) {
    log(`[model-failover] 同步 SurfCore 异常: ${String(e?.message ?? e)}`);
    return false;
  }
}

const MARK = Symbol.for('dsh-surfcore-usage.model-failover');

export function installModelFailover(llm, { log = () => {} } = {}) {
  if (!llm || typeof llm.stream !== 'function') return () => {};
  if (llm[MARK]) return llm[MARK].dispose;

  const origStream = llm.stream.bind(llm);
  const stats = { switched: 0, lastSwitch: null };

  function wrapped(opts) {
    const cfg = readConfig();
    if (!cfg.enabled) return origStream(opts);
    const key = `${opts?.provider ?? ''}/${opts?.model ?? ''}`;
    const fallback = cfg.routes?.[key];
    if (!fallback) return origStream(opts);
    const [fp, fm] = String(fallback).split('/');

    return (async function* () {
      let yielded = 0;
      try {
        for await (const chunk of origStream(opts)) { yielded += 1; yield chunk; }
        return;
      } catch (err) {
        if (yielded > 0 || !isRetryableError(err, cfg.patterns, cfg.neverSwitch)) throw err;
        log(`[model-failover] ${key} 失败（${String(err?.message ?? err).slice(0, 90)}），切到 ${fp}/${fm}`);
        stats.switched += 1;
        stats.lastSwitch = { at: Date.now(), from: key, to: `${fp}/${fm}`, reason: String(err?.message ?? err).slice(0, 200) };
        if (cfg.syncSurfCore) void syncSurfCoreModel(fp, fm, { log });
        for await (const chunk of origStream({ ...opts, provider: fp, model: fm })) yield chunk;
      }
    })();
  }

  llm.stream = wrapped;
  const api = {
    stats() { return { ...stats, config: readConfig() }; },
    dispose() { try { delete llm[MARK]; } catch { /* 忽略 */ } llm.stream = origStream; },
  };
  llm[MARK] = api;
  log('[model-failover] 已包装 llm.stream', JSON.stringify(readConfig().routes));
  return api.dispose;
}
