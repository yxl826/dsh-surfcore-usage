# dsh-surfcore-usage

在 QQ 里查 [SurfCore](https://github.com/Mieksido/surfcore) 的每日用量：Token 与人民币双口径，出图回复。
指令与回复方式都能在 **DSH 设置页**里改。

> ## ⚠️ 前置要求：必须先安装 SurfCore
>
> 本插件**不是独立的数据源**，它读取 SurfCore 记录的用量文件来统计和出图：
>
> - `<SurfCore>/state/token-usage.jsonl`（逐轮 Token 账本）
> - `~/.dsh/surfcore/token-usage-daily.json`（当日快照，含 B站）
> - `~/.dsh/surfcore/token-budget.json`（日限额）
> - `<SurfCore>/src/model-prices.js`（价目表）
>
> **没有 SurfCore，或 SurfCore 从未产生过调用记录，本插件查不到任何数据。**
> SurfCore 需要 `dsh plugin add surfcore` 或用它的安装包部署，并至少运行过一次。
>
> 另外本插件还要能连上 **SnowLuma 的 OneBot 服务**（SurfCore 部署时通常一并提供）：
> `ws://127.0.0.1:3001` 收事件、`http://127.0.0.1:3000` 发消息。
>
> 本插件**只读**这些文件，**不修改** SurfCore，SurfCore 升级不会让它失效。

## 功能

- `/surfuse` 查今天（命令名可在设置里改）
- `/surfuse 2026-11-29` 查指定日期
- `/surfclear 2026-11-29` 删除该日账本记录（先备份）
- 仅主人 QQ 可用，其他人发送静默忽略
- 装了 Pillow 发图片卡片；没有就自动回退纯文本图表
- 展示 token 占用条、分类进度、**近 7 日趋势（横轴按天排布）**、人民币花费与 ¥限额

## 安装

### 方式一：让 DSH 自己装（最省事）

在 DSH 对话框里发一句话就行：

```
帮我安装插件 https://github.com/yxl826/dsh-surfcore-usage
```

DSH 会自己把它装进当前 profile。装完重启 DSH，或按 F5 刷新页面。

### 方式二：手动点添加

1. 打开 DSH，左侧点 **插件**
2. 右上角点 **添加插件**
3. 输入包名 `dsh-surfcore-usage`
4. 点 **安装**
5. 重启 DSH，或按 F5 刷新页面
6. 设置里出现 **SurfCore 用量** 即成功

### 方式三：命令行

```bash
dsh plugin --profile <你的 profile> add dsh-surfcore-usage
```

本地开发时，装目录而不是包名：

```bash
dsh plugin --profile <你的 profile> add <本目录绝对路径>
```

> 桌面端 profile 由 Electron 独占，命令行可能被拒（`managed exclusively by the Electron application`）。
> 遇到就用方式一或方式二。三种方式装完都要重启 DSH 或刷新页面——客户端模块是页面加载时的快照，不刷新看不到新面板。

### 装好之后

打开 **设置 → SurfCore 用量**：

| 项 | 说明 |
|---|---|
| 查询命令 | 默认 `surfuse`，可改成任意词（支持中文，如 `用量`） |
| 清理命令 | 默认 `surfclear` |
| 主人 QQ | 只有这个号有效；留空自动从 SurfCore 配置读取 |
| SurfCore 路径 | 留空自动探测 |
| 回复方式 | 图片卡片 / 文本图表 |

OneBot 地址与令牌自动探测，也可在 `~/.dsh/surfcore-usage/config.json` 手改。

## 数据口径

| 数据 | 来源 |
|---|---|
| QQ / 其他 token 与金额 | 账本 `k=turn` 行按本地日期聚合（`k=base` 是累计快照，计入会重复，故排除） |
| B站 token 与金额 | 当日快照；历史读本插件归档 |
| 日限额 | `token-budget.json` 的 token 与 cny 两套 |
| 金额折算 | 动态载入 SurfCore 的 `model-prices.js`，与 SurfCore 自身计价同口径 |

## 关于"AI 也会回一句"

DSH 插件注册的斜杠命令只对 UI 输入生效；QQ 消息走 SurfCore `bridge.js` → `session.prompt`，不经过命令注册表。
所以在主人号私聊或白名单群发指令时，`bridge.js` 也会把它转给 AI，AI 可能跟着回一句。

想完全静默：**在未加入 `allow.groups` 的群里发**——`bridge.js` 会忽略非白名单会话，只有本插件响应。

## 技术说明

Electron 主进程的 `WebSocket`（Chromium 实现）与 `undici` 的 WebSocket 都无法连上 OneBot 的 ws 服务（握手后 1006），
因此 `lib/ws-min.js` 用 `node:net` 实现了 RFC 6455 的最小客户端，只做接收，发送走 OneBot 的 HTTP API。

注意 SnowLuma 的 **HTTP 与 WS 是两个不同的 accessToken**（`accessToken` / `wsAccessToken`），填错会 401。

## License

MIT