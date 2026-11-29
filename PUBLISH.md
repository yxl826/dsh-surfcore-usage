# 发布清单（手把手）

> 照着做即可。全部命令在 **PowerShell** 里执行，路径按需修改。
> 仓库架构与开发说明见 [DEVELOPMENT.md](DEVELOPMENT.md)。

---

## 第 0 步：准备工具

发布只需要两样东西，缺哪个装哪个（装过就跳到下一步）。

### Git

检查：

```powershell
git --version
```

没有的话：

- 官网下载：https://git-scm.com/download/win （默认选项一路下一步）
- 或便携版（免安装，解压后把 `cmd` 目录加进 PATH）：
  https://github.com/git-for-windows/git/releases/latest → 下载 `MinGit-*-64-bit.zip`

装完**重新打开一个 PowerShell 窗口**再 `git --version` 确认。

### Node.js / npm

检查：

```powershell
node -v
npm -v
```

没有的话装 Node.js LTS（≥ 22）：https://nodejs.org/

### （可选）GitHub CLI

不装也能发布（用网页建仓库 + PAT 推送）。装了更省事：

https://github.com/cli/cli/releases/latest → `gh_*_windows_amd64.zip`，解压后把 `bin` 加进 PATH。

---

## 第 1 步：解压并改一处

解压后得到 `dsh-surfcore-usage` 文件夹，进去：

```powershell
cd C:\path\to\dsh-surfcore-usage
```

**必须先改**：`package.json` 里的 3 处 `GITHUB_USER` 换成你的 GitHub 用户名。

| 字段 | 改成 |
|---|---|
| `repository.url` | `git+https://github.com/<你的用户名>/dsh-surfcore-usage.git` |
| `bugs.url` | `https://github.com/<你的用户名>/dsh-surfcore-usage/issues` |
| `homepage` | `https://github.com/<你的用户名>/dsh-surfcore-usage#readme` |

一条命令替换（把 `你的用户名` 改掉，**不要带尖括号**）：

```powershell
$user = "你的用户名"
$p = "package.json"
(Get-Content $p -Raw -Encoding UTF8).Replace("GITHUB_USER", $user) | Set-Content $p -Encoding UTF8 -NoNewline
```

验证：

```powershell
Select-String -Path package.json -Pattern "github.com"
```

---

## 第 2 步：确认能装、能跑（强烈建议）

先把这份代码装到**你自己**的 DSH 里试一遍，避免发出去才发现装不上：

```powershell
dsh plugin --profile desktop add C:\path\to\dsh-surfcore-usage
```

重启 DSH → 打开「设置 → SurfCore 用量」→ 发一条 `/surfuse` 看是否出图。
确认没问题后移除：

```powershell
dsh plugin --profile desktop remove dsh-surfcore-usage
```

> 桌面端 profile 由 Electron 独占，命令行可能被拒；那就用「设置 → 插件」里手动添加/移除本地目录。

---

## 第 3 步：推到 GitHub

先在 GitHub 网页上建一个**空仓库**，名字必须是 `dsh-surfcore-usage`（不要初始化 README）。

然后：

```powershell
git init
git add -A
git commit -m "feat: dsh-surfcore-usage v1.1.0"
git branch -M main
git remote add origin https://github.com/<你的用户名>/dsh-surfcore-usage.git
git push -u origin main
```

成功标志：仓库页面能看到 `README.md` 渲染正常，顶部有「必须安装 SurfCore」的提示块。

---

## 第 4 步：发 npm

```powershell
npm login
npm whoami          # 确认已登录
npm pack --dry-run  # 看会打包哪些文件（应含 lib/render.py、client.js、locale）
npm publish --access public
```

- 包名 `dsh-surfcore-usage` 已确认**未被占用**。
- 若报 `403 ... already exists`，说明名字被抢了，改 `package.json` 的 `name`（如加前缀）或版本号。
- 若报 `402 Payment Required`，说明是私有包，确认加了 `--access public`。
- 发布后访问 `https://www.npmjs.com/package/dsh-surfcore-usage` 应能看到页面。

---

## 第 5 步：上架插件市场

市场列表来自社区目录仓库：**https://github.com/awesome-dsh-plugin/awesome-dsh-plugin**
（**不要**往 dsh-market 仓库提 PR，那只是市场客户端。）

1. Fork 上面那个仓库
2. 编辑 `README.md`，找到 `### Usage & Billing` 分类，在列表末尾加一行：

```markdown
- [<你的用户名>/dsh-surfcore-usage](https://github.com/<你的用户名>/dsh-surfcore-usage) - Query SurfCore's daily token and CNY spend from QQ with a rendered usage card; commands are configurable in DSH Settings. Requires SurfCore to be installed; reads its usage data and never modifies it.
```

3. 若 `README.zh.md` 有对应中文分类，同步加一条：

```markdown
- [<你的用户名>/dsh-surfcore-usage](https://github.com/<你的用户名>/dsh-surfcore-usage) - 在 QQ 里查询 SurfCore 的每日 Token 与人民币消耗并生成用量卡片，命令可在 DSH 设置页自定义。需要先安装 SurfCore，本插件只读其数据、不修改它。
```

4. 提 PR，标题例如 `Add dsh-surfcore-usage`，正文写一句它做什么、依赖什么。
5. 合并后 dsh-market 和 DSH 的 Discover 通常**一天内**自动收录。

---

## 第 6 步：验证发布结果

```powershell
# 从 npm 装（验证市场安装路径可走通）
dsh plugin --profile desktop add dsh-surfcore-usage
```

或从 GitHub 装：

```powershell
dsh plugin --profile desktop add github:<你的用户名>/dsh-surfcore-usage
```

装好后重启 DSH，设置页出现「SurfCore 用量」即成功。

---

## 后续升级

```powershell
# 改代码后
# 1) package.json 里 version +1（如 1.1.1）
git add -A
git commit -m "fix: ..."
git tag v1.1.1
git push
git push --tags

npm publish --access public
```

---

## 常见报错

| 报错 | 处理 |
|---|---|
| `npm ERR! 403 Forbidden` | 没登录 / 名字被占用 / 无权限 |
| `npm ERR! 402 Payment Required` | 忘了 `--access public`（scoped 包才免费公开） |
| `git push` 要密码 | GitHub 已禁用密码，改用 Personal Access Token 或 SSH |
| `dsh plugin add` 报 `managed exclusively by the Electron application` | 桌面端 profile 不允许命令行写，改用「设置 → 插件」 |
| 装上但设置页没有「SurfCore 用量」 | `client.js` 里的 ModuleLoader id 必须是 `dsh-surfcore-usage`（与包名一致）；刷新页面或重启 DSH |
| 装上但发指令没反应 | 没装 SurfCore、SnowLuma 没运行、或 WS token 填错（看 `~/.dsh/surfcore-usage/plugin.log`） |

---

## 发布前自检清单

- [ ] `package.json` 里没有 `GITHUB_USER`
- [ ] `package.json` 里没有 `"private": true`
- [ ] `package.json` 的 `name` 是 `dsh-surfcore-usage`
- [ ] `client.js` 第一行附近 `id: 'dsh-surfcore-usage'` 与包名一致
- [ ] `cordis.patch.yml` 的 `id` / `name` 都是 `dsh-surfcore-usage`
- [ ] `README.md` 顶部有「必须先安装 SurfCore」的声明
- [ ] 仓库里**没有**真实 QQ 号、token、本机用户名路径
- [ ] `npm pack --dry-run` 包含 `lib/render.py`（漏了图片功能会失效）
- [ ] 在本机装过一次、发过一条指令确认可用