# 开发与发布文档

面向维护者：怎么改、怎么调、怎么发。

---

## 一、这是什么

`dsh-surfcore-usage` 是一个 **DSH（DeepSeek Harness）插件**，做两件事：

1. **Host 端**（`index.js`）：作为**第二个 OneBot 客户端**连 SnowLuma 的 WS（`ws://127.0.0.1:3001`）收 QQ 消息，
   识别 `/surfuse`、`/surfclear`，读 SurfCore 的用量文件，生成图片，再经 OneBot HTTP（`http://127.0.0.1:3000`）发回。
2. **Client 端**（`client.js`）：在 DSH **设置页**注册一个「SurfCore 用量」分区，让用户改命令名、主人 QQ、路径、回复方式。

**它不修改 SurfCore**。只读这四个文件：

```
<SurfCore>/state/token-usage.jsonl        逐轮 Token 账本（k=turn / k=base）
~/.dsh/surfcore/token-usage-daily.json    当日快照（B站只在这里）
~/.dsh/surfcore/token-budget.json         日限额（token + cny）
<SurfCore>/src/model-prices.js            价目表（动态 import，与 SurfCore 同口径）
```

---

## 二、目录结构

```
dsh-surfcore-usage/
├── package.json          包名/版本/导出/files/dsh.client 声明
├── cordis.patch.yml      插入插件行（id 必须等于包名）
├── index.js              Host：OneBot 连接、命令处理、配置 API
├── client.js             Client：设置页（手写 ModuleLoader bundle，无构建）
├── lib/
│   ├── usage.js          数据层：账本聚合、限额、金额折算、文本/图片渲染入口
│   ├── ws-min.js         最小 WebSocket 客户端（node:net 实现，见下）
│   └── render.py         Pillow 图片卡片渲染器
├── locale/{zh,en}.json   插件市场/设置页显示的标题与描述
├── icon.svg              插件图标
├── scripts/selftest.mjs  离线自测（不启动 DSH）
├── README.md             用户文档（市场详情页展示）
└── LICENSE
```

---

## 三、关键设计决策（改代码前先读）

### 1. 为什么自己实现 WebSocket（`lib/ws-min.js`）

实测结论：

| 实现 | 结果 |
|---|---|
| Electron 主进程的 `globalThis.WebSocket`（Chromium） | 握手后 **1006** |
| profile 里 `undici` 的 WebSocket | 同样 **1006** |
| `node:net` 自己实现 RFC 6455 | ✅ 正常 |

底层 TCP 是通的（有诊断日志证明），所以用 `node:net` 手写最小客户端，**只做接收**，发送走 OneBot HTTP。

### 2. SnowLuma 的 HTTP 与 WS 是两个不同 token

```
onebot_<uin>.json → networks.httpServers[0].accessToken   ← 发消息用（accessToken）
                  → networks.wsServers[0].accessToken     ← 收事件用（wsAccessToken）
```

用错会 **401**。`detectWsToken()` 会自动从 `SnowLuma2/config/onebot_*.json` 读。

### 3. 为什么聚合时排除 `k=base` 行

账本里 `k=base` 是**会话累计快照**（重连时写入），`k=turn` 才是逐次增量。
把 base 也加进去会重复计费——实测 11-29 的 base 行合计约 ¥119.92，全加上会严重虚高。
**只聚合 `k=turn`**，且同 `(sid,turn,step,retry)` 取 `seq` 最大（幂等）。

### 4. 金额折算

- **今天**：直接读 `token-usage-daily.json` 的 `cost`（插件实时计价，最权威）。
- **历史日**：用 `priceUsage(buckets, { model, at, table })` 折算，价目表动态 `import()` SurfCore 的 `model-prices.js`，并用 `<SurfCore>/config.json` 的 `pricing` 覆盖。
- 价目表载入失败时金额显示 `—`，**不能让指令失败**。

### 5. 命令必须在运行时读配置

用户能在设置页改命令名，所以 `handle()` 里每次用 `buildCommandRe(cfg)` 构造正则，
而不是启动时算死。`cfg` 是 `let`，POST 保存后重新赋值。

### 6. 主题变量必须用真实存在的名字

踩过的坑：`--dsw-alias-border-secondary` / `--dsw-alias-bg-layer` / `--dsw-alias-label-tertiary`
**在 DSH 里都不存在**，浏览器回退到写死的颜色 → 浅色主题下输入框边框看不见。

可用变量（从 surfcore 的 client.js 核对）：

| 用途 | 变量 |
|---|---|
| 边框 | `--dsw-alias-border-l2` / `-l1` |
| 主/次文字 | `--dsw-alias-label-primary` / `-secondary` |
| 背景 | `--dsw-alias-bg-layer-1` / `-2`、`--dsw-alias-bg-overlay` |
| 品牌 | `--dsw-alias-brand-primary` |
| 状态 | `--dsw-alias-state-success-primary` / `-error-primary` / `-warn-primary` |

深浅主题都可见的稳妥做法：背景用中性灰 `rgba(127,127,127,.06)`。

### 7. 已知限制：AI 也可能回一句

DSH 插件注册的斜杠命令只对 **UI 输入**生效；QQ 消息走 SurfCore `bridge.js` → `session.prompt`，不经过命令注册表。
所以主号私聊 / 白名单群发指令时，bridge 会把同一句也转给 AI。
彻底静默的办法只能是「在未加入 `allow.groups` 的群里发」——bridge 会忽略非白名单会话。

---

## 四、本地调试

### 看日志

```powershell
Get-Content "$env:USERPROFILE\.dsh\surfcore-usage\plugin.log" -Tail 30 -Encoding UTF8
```

关键行：`apply() 进入` → `配置载入` → `设置页 API 已注册` → `已连接 OneBot WS` → `收到命令` / `已发送图片`。

### 离线自测（不启动 DSH）

```powershell
node scripts/selftest.mjs
```

会打印当天四类 token/金额，并在临时目录生成一张卡片 PNG。

### 测配置 API

```powershell
# 端口换成你 DSH 实际的 web 端口
Invoke-WebRequest http://127.0.0.1:11256/dsh-surfcore-usage/api/config
```

### 改完代码怎么生效

| 改动 | 生效方式 |
|---|---|
| `index.js` / `lib/*` | 在「设置 → 插件」停用再启用，或重启 DSH |
| `client.js` | 刷新页面（Ctrl+F5）；不行就重启 DSH |
| `package.json` / `cordis.patch.yml` | **必须重装**：移除 bundle 再装一次 |

重装（本地目录安装）：

```powershell
dsh plugin --profile desktop remove dsh-surfcore-usage
dsh plugin --profile desktop add C:\Users\<你>\.dsh\plugins\dsh-surfcore-usage
```

> 桌面端 profile 由 Electron 独占管理，命令行 `dsh plugin` 会被拒绝；用「设置 → 插件」的添加/移除。

### 数据目录

`~/.dsh/surfcore-usage/`：`config.json`、`history/`（B站归档）、`backup/`（清理前备份）、`plugin.log`、`tmp/`。

---

## 五、发布流程

### 0. 前置

- GitHub 账号 + 一个空仓库 `dsh-surfcore-usage`
- npm 账号（已登录 `npm login`）
- 本机装 git / node ≥ 22

### 1. 改仓库地址（必做）

把 `package.json` 里 **3 处** `GITHUB_USER` 换成你的 GitHub 用户名：

```json
"repository": { "type": "git", "url": "git+https://github.com/GITHUB_USER/dsh-surfcore-usage.git" },
"bugs":       { "url": "https://github.com/GITHUB_USER/dsh-surfcore-usage/issues" },
"homepage":   "https://github.com/GITHUB_USER/dsh-surfcore-usage#readme"
```

同时 `README.md` 里的 `<你>` 占位也替换掉。

### 2. 推 GitHub

```bash
cd dsh-surfcore-usage
git init
git add -A
git commit -m "feat: dsh-surfcore-usage v1.1.0"
git branch -M main
git remote add origin https://github.com/<你的用户名>/dsh-surfcore-usage.git
git push -u origin main
```

### 3. 发 npm

```bash
npm publish --access public
```

包名 `dsh-surfcore-usage` 已确认未被占用。若提示已存在，先改 `package.json` 的 `version`。

发布前可以本地检查包内容：

```bash
npm pack --dry-run
```

应包含：`index.js`、`client.js`、`lib/*`（含 render.py）、`locale/*`、`cordis.patch.yml`、`icon.svg`、`README.md`、`LICENSE`。

### 4. 上架插件市场

市场列表来自社区目录仓库 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)，
**不要**往 dsh-market 仓库提 PR。打开那个仓库提 PR，在 `Usage & Billing` 分类末尾加一行：

```markdown
- [<你的用户名>/dsh-surfcore-usage](https://github.com/<你的用户名>/dsh-surfcore-usage) - Query SurfCore's daily token and CNY spend from QQ with a rendered usage card; commands are configurable in DSH Settings. Requires SurfCore to be installed; reads its usage data and never modifies it.
```

合并后 dsh-market 和 Discover 通常一天内自动收录。

中文列表（`README.zh.md`）如也有对应分类，可同步加一条中文描述。

### 5. 验证安装

在另一台装了 DSH + SurfCore 的机器上：

```bash
dsh plugin --profile <profile> add dsh-surfcore-usage
```

然后「设置 → SurfCore 用量」应出现；发 `/surfuse` 应收到图片卡片。

---

## 六、版本升级清单

改完代码要发新版本时：

1. `package.json` 的 `version` +1（semver）
2. `CHANGELOG.md` 顶部加一节（写清 新增 / 调整 / 修复）
3. 重新 `npm publish`（如需发 npm）
4. `git tag v<version> && git push --tags`
5. 市场条目一般不用改（跟着仓库走）

---

## 七、排错

| 现象 | 原因 / 处理 |
|---|---|
| 设置页没有「SurfCore 用量」 | `dsh.client` 没声明、`client.js` 的 ModuleLoader id 与包名不一致，或没刷新页面 |
| 输入框没边框 / 文字看不见 | 主题变量名写错，回退色在浅色主题下不可见 → 见「三-6」 |
| 插件日志停在 `apply() 进入` 之后 | 缺 `ownerQQ` 或 `surfCorePath`；看配置探测 |
| `WS 错误` + `close 1006` | WS token 用错（见「三-2」），或 SnowLuma 没启动 |
| `handshake rejected: 401` | 同上，`wsAccessToken` 不对 |
| 收到命令但没图 | 没装 Pillow（会自动回退文本）；看日志的 `图片渲染失败，回退文本` |
| 金额显示 `—` | SurfCore 的 `model-prices.js` 载入失败（路径不对或旧版本没有该文件） |
| 发了指令但 AI 也回一句 | 见「三-7」，属预期行为 |

---

## 八、License

MIT