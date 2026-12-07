/**
 * 按模型限制并发（llm.stream 信号量）
 *
 * 为什么在这里做：DSH 的 llm 服务是可包装的流式接口，第三方 provider（如 zai）
 * 常常对同一模型有并发/限流约束；DSH 原生 provider schema 里没有并发字段，
 * 所以在插件层包一层信号量：同一个 provider/model 同时最多 N 条流在进行，
 * 其余的排队等待，拿到槽位后才真正发起请求。
 *
 * 槽位在**整条流消费期间**持有（不是只在发起时），因此并发限制对上游是真实生效的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const CONFIG_FILE = path.join(DSH_HOME, 'surfcore-usage', 'model-concurrency.json');

export const DEFAULTS = Object.freeze({
  enabled: true,
  // 未列出的模型并发不限（0 = 不限）
  defaultMax: 0,
  // provider/model -> 最大并发
  models: {
    'zai/glm-4.7-flash': 1,
    'zai/glm-4.6v-flash': 1,
  },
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
  if (!saved || typeof saved !== 'object') {
    writeJson(CONFIG_FILE, DEFAULTS);
    return { ...DEFAULTS, models: { ...DEFAULTS.models } };
  }
  return {
    enabled: saved.enabled !== false,
    defaultMax: Number(saved.defaultMax) > 0 ? Math.round(Number(saved.defaultMax)) : 0,
    models: saved.models && typeof saved.models === 'object' ? { ...saved.models } : { ...DEFAULTS.models },
  };
}

export function saveConfig(patch = {}) {
  const next = { ...readConfig(), ...patch };
  if (patch.models && typeof patch.models === 'object') next.models = { ...patch.models };
  writeJson(CONFIG_FILE, next);
  return next;
}

const PATCH_MARK = Symbol.for('dsh-surfcore-usage.model-concurrency');

/**
 * 把 llm.stream 包成带信号量的版本。
 * @returns {() => void} 还原函数
 */
export function installModelConcurrency(llm, { log = () => {} } = {}) {
  if (!llm || typeof llm.stream !== 'function') {
    log('[model-concurrency] llm.stream 不可用，跳过');
    return () => {};
  }
  if (llm[PATCH_MARK]) {
    log('[model-concurrency] 已经装过了，跳过重复包装');
    return llm[PATCH_MARK].dispose;
  }

  const origStream = llm.stream.bind(llm);
  const states = new Map(); // key -> { active, waiters: [] }

  function limitOf(key) {
    const cfg = readConfig();
    if (!cfg.enabled) return 0;
    const v = Number(cfg.models?.[key]);
    if (Number.isFinite(v) && v > 0) return Math.round(v);
    return cfg.defaultMax > 0 ? cfg.defaultMax : 0;
  }

  function stateOf(key) {
    if (!states.has(key)) states.set(key, { active: 0, waiters: [] });
    return states.get(key);
  }

  function acquire(key, max) {
    const st = stateOf(key);
    if (st.active < max) {
      st.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      st.waiters.push(() => { st.active += 1; resolve(); });
    });
  }

  function release(key) {
    const st = states.get(key);
    if (!st) return;
    st.active = Math.max(0, st.active - 1);
    const next = st.waiters.shift();
    if (next) next();
  }

  function limitedStream(opts) {
    const key = `${opts?.provider ?? ''}/${opts?.model ?? ''}`;
    const max = limitOf(key);
    if (!max) return origStream(opts);
    const iter = (async function* () {
      await acquire(key, max);
      try {
        for await (const chunk of origStream(opts)) yield chunk;
      } finally {
        release(key);
      }
    })();
    return iter;
  }

  llm.stream = limitedStream;

  const api = {
    stats() {
      const out = [];
      for (const [key, st] of states) {
        const max = limitOf(key);
        if (max > 0 || st.active > 0) out.push({ key, max, active: st.active, waiting: st.waiters.length });
      }
      return out.sort((a, b) => b.active - a.active);
    },
    dispose() {
      try { delete llm[PATCH_MARK]; } catch { /* 忽略 */ }
      llm.stream = origStream;
    },
  };
  llm[PATCH_MARK] = api;
  log('[model-concurrency] 已包装 llm.stream', JSON.stringify(readConfig().models));
  return api.dispose;
}
