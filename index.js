/**
 * surfcore-usage —— 独立 DSH 插件
 *
 * 自己作为第二个 OneBot 客户端连接 SnowLuma 的 WS，接收 QQ 消息，
 * 识别 /surfuse、/surfclear 后直接回图/回文本。
 * **不读取、不修改 SurfCore 的 bridge.js**，只读它的用量数据文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { refreshCapState, CAP_FILE } from './lib/daily-cap.js';
import { installModelConcurrency, readConfig as readConcConfig } from './lib/model-concurrency.js';
import { installModelFailover, readConfig as readFoConfig } from './lib/model-failover.js';
import {
  DSH_HOME, PLUGIN_HOME, detectSurfCoreRoot, detectSurfCoreSettings,
  readJson, writeJson, localDay, renderText, renderImage, clearDay,
} from './lib/usage.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(PLUGIN_HOME, 'config.json');

// 版本号直接读 package.json，避免两处各写一遍导致对不上。
// 注意：不能在模块顶层一次性求值——DSH 的 ESM 模块按 URL 缓存，
// 升级版本后即使 disable/enable 插件，顶层常量仍是旧值，
// 界面上就会一直显示升级前的版本号。改成按 mtime 缓存的懒读取。
const PKG_FILE = path.join(MODULE_DIR, 'package.json');
let pkgCache = { mtime: -1, data: { name: 'dsh-surfcore-usage', version: '0.0.0', description: '' } };
function pkg() {
  try {
    const st = fs.statSync(PKG_FILE);
    if (st.mtimeMs !== pkgCache.mtime) {
      pkgCache = { mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(PKG_FILE, 'utf8')) };
    }
  } catch { /* 读失败沿用上一次的值 */ }
  return pkgCache.data;
}

const DEFAULTS = {
  enabled: true,
  ownerQQ: '',
  surfCorePath: '',
  wsUrl: '',
  httpUrl: '',
  accessToken: '',
  wsAccessToken: '',
  imageReply: true,
  cmdUsage: 'surfuse',
  cmdClear: 'surfclear',
  // 悬浮框 / 自定义效果图
  // background 留空字符串时，渲染器会回落到插件自带的「大肥鱼竖屏壁纸」
  background: '',
  theme: 'light',
  cardOpacity: 0.2,
  cardBlur: 6,
  accentColor: '',
  showDevice: true,
};

function loadConfig() {
  const saved = readJson(CONFIG_FILE, null);
  const base = { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
  const root = String(base.surfCorePath || '').trim() || detectSurfCoreRoot() || '';
  const auto = detectSurfCoreSettings(root);
  const merged = {
    ...base,
    surfCorePath: root,
    ownerQQ: String(base.ownerQQ || '').trim() || auto.ownerQQ,
    wsUrl: String(base.wsUrl || '').trim() || auto.wsUrl,
    httpUrl: String(base.httpUrl || '').trim() || auto.httpUrl,
    accessToken: String(base.accessToken || '').trim() || auto.accessToken,
    wsAccessToken: String(base.wsAccessToken || '').trim() || auto.wsAccessToken,
    cmdUsage: normalizeCmd(base.cmdUsage, 'surfuse'),
    cmdClear: normalizeCmd(base.cmdClear, 'surfclear'),
  };
  if (!saved) writeJson(CONFIG_FILE, merged);
  return merged;
}

/** 命令名只保留安全字符（字母数字下划线连字符，允许中文） */
function normalizeCmd(value, fallback) {
  const s = String(value ?? '').trim().replace(/^\/+/, '');
  if (!s) return fallback;
  if (!/^[\w\u4e00-\u9fa5-]{1,32}$/u.test(s)) return fallback;
  return s;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 按当前配置构造命令正则（用户可自定义命令名） */
function buildCommandRe(cfg) {
  return new RegExp(`^\\/(${escapeRe(cfg.cmdUsage)}|${escapeRe(cfg.cmdClear)})(?:\\s+(\\S+))?$`, 'i');
}


/** 从 OneBot message 段里拼出纯文本 */
function plainOf(message, raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (!Array.isArray(message)) return String(message ?? '').trim();
  const parts = [];
  for (const seg of message) {
    if (seg?.type === 'text' && seg.data?.text) parts.push(String(seg.data.text));
  }
  return parts.join('').trim();
}

function validDate(arg) {
  const s = String(arg ?? '').trim();
  if (!s) return localDay();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00`);
  if (Number.isNaN(d.getTime()) || localDay(d) !== s) return null;
  return s;
}

export const inject = ['webServer', 'llm'];

export function apply(ctx, config = {}) {
  const LOG_FILE = path.join(PLUGIN_HOME, 'plugin.log');
  const writeLog = (level, args) => {
    try {
      fs.mkdirSync(PLUGIN_HOME, { recursive: true });
      const line = `${new Date().toISOString()} [${level}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
      fs.appendFileSync(LOG_FILE, line, 'utf8');
    } catch { /* 忽略 */ }
  };
  const log = (...args) => {
    writeLog('info', args);
    try { ctx.logger?.('surfcore-usage')?.info?.(...args); } catch { /* 忽略 */ }
    try { console.log('[surfcore-usage]', ...args); } catch { /* 忽略 */ }
  };
  const logErr = (...args) => {
    writeLog('error', args);
    try { console.log('[surfcore-usage][ERR]', ...args); } catch { /* 忽略 */ }
  };

  log('apply() 进入', { node: process.versions?.node, electron: process.versions?.electron });

  // ── 模型保护：按模型限并发 + 429/超时自动切备用模型 ──────────────
  // 装在 apply 最前面：即使后面因为没配 ownerQQ 提前 return，这两层保护也要生效。
  try {
    const llmSvc = ctx.get ? ctx.get('llm') : ctx.llm;
    if (llmSvc && typeof llmSvc.stream === 'function') {
      const disposeConc = installModelConcurrency(llmSvc, { log });
      ctx.effect(() => disposeConc);
      log('[model-concurrency] 已启用', JSON.stringify(readConcConfig().models));

      const disposeFo = installModelFailover(llmSvc, { log });
      ctx.effect(() => disposeFo);
      log('[model-failover] 已启用', JSON.stringify(readFoConfig().routes));
    } else {
      log('[model-guard] llm 服务不可用，跳过');
    }
  } catch (e) { logErr('[model-guard] 安装失败', String((e && e.message) || e)); }

  const cfgRef = { cfg: loadConfig() };
  let cfg = cfgRef.cfg;
  log('配置载入', cfg);
  if (cfg.enabled === false) { log('插件已停用（config.enabled=false）'); return; }
  if (!cfg.ownerQQ) { logErr('未配置 ownerQQ，且无法从 SurfCore 配置探测'); return; }
  if (!cfg.surfCorePath) { logErr('未找到 SurfCore 目录'); return; }

  // ── 每日调用次数上限（700/天，更新不回退）────────────────────────────
  // 每次 DSH 启动都幂等补一次 SurfCore 的 token-guard 补丁：SurfCore 更新后
  // 源码被覆盖，这里会自动补回去。计数走账本，落盘到 daily-calls.json。
  try {
    // 补丁已按需求回退：这里只统计，不再改 SurfCore 源码
    log('[daily-cap] 已停用源码补丁（仅保留用量统计）');

    const st = refreshCapState(cfg.surfCorePath);
    log('[daily-cap] 今日调用', st.calls, '/', st.limit || '不限', st.blocked ? '已达上限' : '');
  } catch (e) { logErr('[daily-cap] 初始化失败', String(e && e.message || e)); }

  ctx.effect(() => {
    // 每分钟刷新计数；每 10 分钟确认补丁还在（SurfCore 可能在运行中被更新）
    let tick = 0;
    const timer = setInterval(() => {
      try {
        tick += 1;
        refreshCapState(cfgRef.cfg.surfCorePath);
        if (tick % 10 === 0) {
          const rootNow = cfgRef.cfg.surfCorePath;
          // 补丁已停用：不再自动重打
        }
      } catch (e) { logErr('[daily-cap] tick 失败', String(e && e.message || e)); }
    }, 60000);
    timer.unref?.();
    return () => clearInterval(timer);
  });

  let closed = false;
  let sock = null;
  let retryTimer = null;
  const queue = [];
  let busy = false;

  // ── 发送 ────────────────────────────────────────────────────────────
  async function callApi(action, payload) {
    const url = `${cfg.httpUrl}/${action}`;
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    const json = await res.json().catch(() => ({}));
    if (json?.status === 'failed' || json?.retcode) {
      throw new Error(`OneBot ${action} 失败：${json?.retcode ?? ''} ${json?.message ?? json?.wording ?? ''}`.trim());
    }
    return json;
  }

  function target(kind, id) {
    return kind === 'group' ? { group_id: Number(id) } : { user_id: Number(id) };
  }
  const sendAction = (kind) => (kind === 'group' ? 'send_group_msg' : 'send_private_msg');

  async function replyText(kind, id, text) {
    await callApi(sendAction(kind), { ...target(kind, id), message: [{ type: 'text', data: { text } }] });
  }

  async function replyImage(kind, id, b64, caption) {
    const message = [{ type: 'image', data: { file: 'base64://' + b64 } }];
    if (caption) message.push({ type: 'text', data: { text: '\n' + caption } });
    await callApi(sendAction(kind), { ...target(kind, id), message });
  }

  // ── 命令处理 ────────────────────────────────────────────────────────
  async function handle(kind, id, userId, text) {
    const m = buildCommandRe(cfg).exec(text);
    if (!m) return false;
    if (String(userId) !== String(cfg.ownerQQ)) return true; // 非主人：静默忽略
    log('收到命令', { kind, id, userId, text });

    const isClearCmd = m[1].toLowerCase() === String(cfg.cmdClear).toLowerCase();
    const date = validDate(m[2]);
    if (!date) {
      await replyText(kind, id, '日期格式不对，请用 YYYY-MM-DD（如 /surfuse 2026-11-28）');
      return true;
    }

    if (isClearCmd) {
      const r = clearDay(cfg.surfCorePath, date);
      if (!r.ok) { await replyText(kind, id, `清理失败：${r.error}`); return true; }
      const lines = [
        `已清理 ${date}：`,
        `  账本条目：${r.removed} 条`,
        `  历史归档：${r.archRemoved ? '已删除' : '无'}`,
        `  当日快照：${r.snapReset ? '已归零' : r.isToday ? '未改动' : '不涉及'}`,
        `  备份：${r.bakDir}`,
      ];
      await replyText(kind, id, lines.join('\n'));
      return true;
    }

    if (cfg.imageReply) {
      const b64 = await renderImage(cfg.surfCorePath, date, {
        device: cfg.showDevice !== false,
        style: {
          background: cfg.background || '',
          theme: cfg.theme || 'light',
          opacity: Number(cfg.cardOpacity ?? 0.2),
          blur: Number(cfg.cardBlur ?? 6),
          accent: cfg.accentColor || '',
        },
      });
      if (b64) { await replyImage(kind, id, b64, `SurfCore 用量 ${date}`); log('已发送图片', date); return true; }
      log('图片渲染失败，回退文本');
    }
    await replyText(kind, id, await renderText(cfg.surfCorePath, date));
    log('已发送文本', date);
    return true;
  }

  async function drain() {
    if (busy || closed) return;
    busy = true;
    try {
      while (queue.length && !closed) {
        const job = queue.shift();
        try { await handle(job.kind, job.id, job.userId, job.text); }
        catch (error) { logErr('处理失败', String(error?.message ?? error)); }
      }
    } finally { busy = false; }
  }

  // ── WS 实现解析 ─────────────────────────────────────────────────────
  // Electron 主进程的 globalThis.WebSocket 是 Chromium 实现，连 OneBot 的 ws 服务
  // 会直接 1006 断开；改用 profile 里 undici 的 Node 实现。
  function findUndici() {
    const cands = [];
    if (process.env.DSH_PROFILE_DIR) {
      cands.push(path.join(process.env.DSH_PROFILE_DIR, 'node_modules', 'undici', 'index.js'));
    }
    try {
      for (const d of fs.readdirSync(path.join(DSH_HOME, 'profiles'))) {
        cands.push(path.join(DSH_HOME, 'profiles', d, 'node_modules', 'undici', 'index.js'));
      }
    } catch { /* 忽略 */ }
    for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch { /* 继续 */ } }
    return null;
  }

  async function resolveWebSocket() {
    // 首选自己写的 node:net 实现：Electron 的 Chromium WebSocket 与 undici 都在
    // 握手阶段失败（TCO 可达但 1006），而裸 TCP 是通的。
    try {
      const mod = await import('./lib/ws-min.js');
      if (typeof mod.MiniWebSocket === 'function') { log('使用内置 MiniWebSocket（node:net）'); return mod.MiniWebSocket; }
    } catch (error) { logErr('MiniWebSocket 载入失败', String(error?.message ?? error)); }

    const entry = findUndici();
    if (entry) {
      try {
        const mod = await import(pathToFileURL(entry).href);
        const WS = mod.WebSocket ?? mod.default?.WebSocket;
        if (typeof WS === 'function') { log('回退 undici WebSocket', entry); return WS; }
      } catch (error) { logErr('undici 载入失败', String(error?.message ?? error)); }
    }
    if (typeof globalThis.WebSocket === 'function') { log('回退全局 WebSocket'); return globalThis.WebSocket; }
    return null;
  }

  // 诊断：先确认底层 TCP 能到 OneBot 端口，再区分是网络问题还是 WS 握手问题
  async function diagnoseTcp() {
    try {
      const u = new URL(cfg.wsUrl);
      const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
      const host = u.hostname;
      await new Promise((resolve, reject) => {
        const s = net.connect({ port, host }, () => { log('诊断：TCP 可达', `${host}:${port}`); s.end(); resolve(); });
        s.setTimeout(4000, () => { s.destroy(); reject(new Error('timeout')); });
        s.on('error', (e) => reject(new Error(`${e.code}: ${e.message}`)));
      });
    } catch (error) {
      logErr('诊断：TCP 不可达', String(error?.message ?? error));
    }
  }

  /**
   * 把 access_token 拼到 URL 上。
   * Electron 主进程的 WebSocket 是 Chromium 实现，不认构造函数的 headers 选项，
   * 用 query 参数是 OneBot v11 标准做法，两种实现都支持。
   */
  function withToken(url, token) {
    if (!token) return url;
    try {
      const u = new URL(url);
      if (!u.searchParams.has('access_token')) u.searchParams.set('access_token', token);
      return u.toString();
    } catch { return url; }
  }

  // ── WS 连接 ─────────────────────────────────────────────────────────
  async function connect() {
    if (closed) return;
    const WSImpl = await resolveWebSocket();
    if (!WSImpl) { logErr('没有可用的 WebSocket 实现，插件不启动'); return; }
    const url = withToken(cfg.wsUrl, cfg.wsAccessToken);
    let ws;
    try {
      ws = new WSImpl(url);
    } catch (error) {
      logErr('建立 WS 失败', String(error?.message ?? error));
      schedule();
      return;
    }
    sock = ws;

    ws.addEventListener('open', () => log('已连接 OneBot WS', cfg.wsUrl));
    ws.addEventListener('message', (ev) => {
      let data;
      try { data = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (data?.post_type !== 'message') return;
      if (data?.self_id && String(data.self_id) === String(data.user_id)) return;
      const kind = data.message_type === 'group' ? 'group' : 'private';
      const id = kind === 'group' ? data.group_id : data.user_id;
      const userId = data.user_id ?? data.sender?.user_id;
      const text = plainOf(data.message, data.raw_message);
      if (!text || !text.startsWith('/')) return;
      queue.push({ kind, id, userId, text });
      void drain();
    });
    ws.addEventListener('close', (ev) => {
      sock = null;
      if (!closed) { log('WS 关闭，5 秒后重连', ev?.code ?? ''); schedule(); }
    });
    ws.addEventListener('error', (ev) => {
      logErr('WS 错误', String(ev?.message ?? ev?.type ?? 'unknown'));
    });
  }

  function schedule() {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, 5000);
  }

  // ── 设置页配置 API ──────────────────────────────────────────────────
  const API_BASE = '/dsh-surfcore-usage/api';

  function sendJson(res, status, body) {
    try {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    } catch { /* 忽略 */ }
  }

  /** 只接受本机回环且同源的请求（防 CSRF） */
  function isLocalRequest(req) {
    const host = String(req?.headers?.host || '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false;
    const site = String(req?.headers?.['sec-fetch-site'] || '');
    if (site && site !== 'same-origin' && site !== 'none') return false;
    return true;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      let over = false;
      req.on('data', (c) => {
        if (over) return;
        data += c;
        if (data.length > 65536) { over = true; data = ''; try { req.destroy(); } catch { /* 忽略 */ } }
      });
      req.on('end', () => { if (!over) resolve(data); });
      req.on('error', () => resolve(''));
    });
  }

  /** 读二进制 body（背景图上传用），上限 16MB。 */
  function readBodyBuffer(req, limit = 16 * 1024 * 1024) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let over = false;
      req.on('data', (c) => {
        if (over) return;
        size += c.length;
        if (size > limit) { over = true; try { req.destroy(); } catch { /* 忽略 */ } return; }
        chunks.push(c);
      });
      req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); else resolve(null); });
      req.on('error', () => resolve(null));
    });
  }

  /** 按文件头判断图片类型，返回 {ext, mime} 或 null。 */
  function sniffImage(buf) {
    if (!buf || buf.length < 12) return null;
    const b = buf;
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: 'png', mime: 'image/png' };
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
    if (b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
    if (b.slice(0, 3).toString('ascii') === 'GIF') return { ext: 'gif', mime: 'image/gif' };
    if (b[0] === 0x42 && b[1] === 0x4d) return { ext: 'bmp', mime: 'image/bmp' };
    return null;
  }

  function publicConfig() {
    return {
      enabled: cfg.enabled,
      ownerQQ: cfg.ownerQQ,
      surfCorePath: cfg.surfCorePath,
      wsUrl: cfg.wsUrl,
      httpUrl: cfg.httpUrl,
      accessToken: cfg.accessToken ? '***' : '',
      wsAccessToken: cfg.wsAccessToken ? '***' : '',
      imageReply: cfg.imageReply,
      cmdUsage: cfg.cmdUsage,
      cmdClear: cfg.cmdClear,
      background: cfg.background || '',
      theme: cfg.theme || 'light',
      cardOpacity: Number(cfg.cardOpacity ?? 0.2),
      cardBlur: Number(cfg.cardBlur ?? 6),
      accentColor: cfg.accentColor || '',
      showDevice: cfg.showDevice !== false,
      connected: Boolean(sock),
      // 关于区块用：版本号 / 插件名 / 描述，统一从 package.json 取（懒读，升级后立即生效）
      version: pkg().version || '0.0.0',
      pluginName: pkg().name || 'dsh-surfcore-usage',
      pluginDesc: pkg().description || '',
    };
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: API_BASE,
      handler: async (req, res) => {
        if (!isLocalRequest(req)) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return; }
        let pathname = '/';
        try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { /* 忽略 */ }

        if (pathname === `${API_BASE}/concurrency` && req.method === 'GET') {
          try {
            const cfgC = readConcConfig();
            const llmSvc = ctx.get ? ctx.get('llm') : ctx.llm;
            const stats = llmSvc && llmSvc[Symbol.for('dsh-surfcore-usage.model-concurrency')]
              ? llmSvc[Symbol.for('dsh-surfcore-usage.model-concurrency')].stats()
              : [];
            sendJson(res, 200, { ok: true, enabled: cfgC.enabled, defaultMax: cfgC.defaultMax, models: cfgC.models, stats, file: 'model-concurrency.json' });
          } catch (e) { sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }); }
          return;
        }

        if (pathname === `${API_BASE}/cap` && req.method === 'GET') {
          try {
            const root = cfgRef.cfg.surfCorePath;
            const st = refreshCapState(root);
            sendJson(res, 200, { ok: true, day: st.day, calls: st.calls, limit: st.limit, blocked: st.blocked, patched: false, capFile: CAP_FILE });
          } catch (e) { sendJson(res, 200, { ok: false, error: String(e && e.message || e) }); }
          return;
        }


        if (pathname === `${API_BASE}/config` && req.method === 'GET') {
          sendJson(res, 200, { ok: true, config: publicConfig() });
          return;
        }

        if (pathname === `${API_BASE}/preview` && req.method === 'POST') {
          const raw = await readBody(req);
          let patch;
          try { patch = JSON.parse(raw); } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return; }
          if (!patch || typeof patch !== 'object') { sendJson(res, 400, { ok: false, error: 'invalid body' }); return; }
          const merged = {
            ...loadConfig(),
            background: typeof patch.background === 'string' ? patch.background.trim() : (cfg.background || ''),
            theme: ['dark', 'light'].includes(patch.theme) ? patch.theme : (cfg.theme || 'light'),
            cardOpacity: Number.isFinite(Number(patch.cardOpacity)) ? Number(patch.cardOpacity) : (cfg.cardOpacity ?? 0.2),
            cardBlur: Number.isFinite(Number(patch.cardBlur)) ? Number(patch.cardBlur) : (cfg.cardBlur ?? 6),
            accentColor: typeof patch.accentColor === 'string' ? patch.accentColor.trim() : (cfg.accentColor || ''),
            showDevice: typeof patch.showDevice === 'boolean' ? patch.showDevice : (cfg.showDevice !== false),
          };
          try {
            const b64 = await renderImage(merged.surfCorePath, localDay(), {
              device: merged.showDevice,
              style: {
                background: merged.background,
                theme: merged.theme,
                opacity: merged.cardOpacity,
                blur: merged.cardBlur,
                accent: merged.accentColor,
              },
            });
            if (!b64) { sendJson(res, 500, { ok: false, error: '渲染失败（检查 Pillow 是否可用）' }); return; }
            sendJson(res, 200, { ok: true, image: 'data:image/png;base64,' + b64 });
          } catch (e) {
            sendJson(res, 500, { ok: false, error: String(e?.message || e) });
          }
          return;
        }

        if (pathname === `${API_BASE}/background` && req.method === 'POST') {
          // 直接上传背景图（二进制 body），存到插件目录，配置里记绝对路径。
          try {
            const buf = await readBodyBuffer(req);
            if (!buf || !buf.length) { sendJson(res, 400, { ok: false, error: '空文件' }); return; }
            if (buf.length > 16 * 1024 * 1024) { sendJson(res, 413, { ok: false, error: '图片不能超过 16MB' }); return; }
            const kind = sniffImage(buf);
            if (!kind) { sendJson(res, 400, { ok: false, error: '不是有效图片（支持 PNG/JPG/WebP/GIF/BMP）' }); return; }
            const dir = path.join(PLUGIN_HOME, 'assets');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, 'background.' + kind.ext);
            fs.writeFileSync(file, buf);
            // 清掉旧扩展名的残留
            for (const e of ['png', 'jpg', 'webp', 'gif', 'bmp']) {
              const old = path.join(dir, 'background.' + e);
              if (old !== file && fs.existsSync(old)) { try { fs.unlinkSync(old); } catch { /* 忽略 */ } }
            }
            const next = { ...loadConfig(), background: file };
            writeJson(CONFIG_FILE, next);
            cfg = next;
            sendJson(res, 200, { ok: true, background: file, bytes: buf.length, config: publicConfig() });
          } catch (e) {
            sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
          }
          return;
        }

        if (pathname === `${API_BASE}/background` && req.method === 'DELETE') {
          const dir = path.join(PLUGIN_HOME, 'assets');
          for (const e of ['png', 'jpg', 'webp', 'gif', 'bmp']) {
            const old = path.join(dir, 'background.' + e);
            if (fs.existsSync(old)) { try { fs.unlinkSync(old); } catch { /* 忽略 */ } }
          }
          const next = { ...loadConfig(), background: '' };
          writeJson(CONFIG_FILE, next);
          cfg = next;
          sendJson(res, 200, { ok: true, config: publicConfig() });
          return;
        }

        if (pathname === `${API_BASE}/config` && req.method === 'POST') {
          const raw = await readBody(req);
          let patch;
          try { patch = JSON.parse(raw); } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return; }
          if (!patch || typeof patch !== 'object') { sendJson(res, 400, { ok: false, error: 'invalid body' }); return; }

          const next = { ...loadConfig() };
          const takeStr = (k) => (typeof patch[k] === 'string' ? patch[k].trim() : undefined);
          const ownerQQ = takeStr('ownerQQ');
          if (ownerQQ !== undefined) next.ownerQQ = ownerQQ.replace(/\D/g, '');
          const rootPath = takeStr('surfCorePath');
          if (rootPath !== undefined) next.surfCorePath = rootPath;
          const wsUrl = takeStr('wsUrl');
          if (wsUrl !== undefined && wsUrl) next.wsUrl = wsUrl;
          const httpUrl = takeStr('httpUrl');
          if (httpUrl !== undefined && httpUrl) next.httpUrl = httpUrl;
          const cu = takeStr('cmdUsage');
          if (cu !== undefined) next.cmdUsage = normalizeCmd(cu, 'surfuse');
          const cc = takeStr('cmdClear');
          if (cc !== undefined) next.cmdClear = normalizeCmd(cc, 'surfclear');
          const at = takeStr('accessToken');
          if (at && at !== '***') next.accessToken = at;
          const wst = takeStr('wsAccessToken');
          if (wst && wst !== '***') next.wsAccessToken = wst;
          if (typeof patch.imageReply === 'boolean') next.imageReply = patch.imageReply;
          if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
          // 悬浮框风格配置
          if (typeof patch.background === 'string') next.background = patch.background.trim();
          if (['dark', 'light'].includes(patch.theme)) next.theme = patch.theme;
          if (patch.cardOpacity !== undefined) {
            const o = Number(patch.cardOpacity);
            if (Number.isFinite(o)) next.cardOpacity = Math.min(1, Math.max(0.0, o));
          }
          if (patch.cardBlur !== undefined) {
            const b = Number(patch.cardBlur);
            if (Number.isFinite(b)) next.cardBlur = Math.min(24, Math.max(0, Math.round(b)));
          }
          if (typeof patch.accentColor === 'string') next.accentColor = patch.accentColor.trim();
          if (typeof patch.showDevice === 'boolean') next.showDevice = patch.showDevice;

          if (next.cmdUsage.toLowerCase() === next.cmdClear.toLowerCase()) {
            sendJson(res, 400, { ok: false, error: '查询命令与清理命令不能同名' });
            return;
          }
          if (next.ownerQQ && !/^\d{5,12}$/.test(next.ownerQQ)) {
            sendJson(res, 400, { ok: false, error: '主人 QQ 应为 5-12 位数字' });
            return;
          }

          writeJson(CONFIG_FILE, next);
          cfg = next;
          log('配置已更新', { cmdUsage: next.cmdUsage, cmdClear: next.cmdClear, ownerQQ: next.ownerQQ, imageReply: next.imageReply });
          sendJson(res, 200, { ok: true, config: publicConfig() });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not found' });
      },
    });
    return () => { try { dispose?.(); } catch { /* 忽略 */ } };
  }, 'dsh-surfcore-usage: settings api');

  log('设置页 API 已注册：' + API_BASE);

  void (async () => {
    await diagnoseTcp();
    await connect();
  })();

  ctx.effect(() => () => {
    closed = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    try { sock?.close(); } catch { /* 忽略 */ }
    sock = null;
    log('插件已卸载，连接已关闭');
  });

  log(`已启动：主人 ${cfg.ownerQQ}，SurfCore ${cfg.surfCorePath}`);
}