# `cloud-acp`（已迁移到 [weugit/reason-network](https://github.com/weugit/reason-network)） — 多云统一智能体提供方（T3 Code / DSH / Orca / OpenHands / Zed 通用）

> [!WARNING]
> **本仓库已归档并迁移到 [`weugit/reason-network`](https://github.com/weugit/reason-network)**。核心云端/异步能力已在 `reason-network` 中重构并持续维护，本仓库仅作归档备查。
>
> ### 迁移与深度评估结论（归档留底）
>
> - **已迁移能力**：
>   - **`cursor-cloud`**：已迁至 `reason-network/examples/cursor-cloud-bridge.mjs`（含 Windows DPAPI 零明文加密、首次按需弹窗引导、`/models`、多轮 `agentId` 与产物链接）。
>   - **`gemini-web`**：已迁至 `reason-network acp --wakeup-cmd` + `wakeup-xx.mjs`。
>   - **`grok-bot`**：已迁至 Reason Network 在线节点。
> - **剩余模块深度评估结论（归档留底）**：
>   - **Worktree 水合**：原 `src/core/worktree.ts` 逻辑较稳，但放进多节点异步桥接不宜做成自动水合（会污染工作区/冲突），未来高频需要时可在 `cursor-cloud-bridge.mjs` 按需新增 `/hydrate` 指令。
>   - **`codex-cloud`**：原实现调用的 `codex cloud` 子命令在新版 `codex-cli 0.177.4` 中已移除（改为 `codex exec --cloud --env`），且无多轮 follow-up、选模型为空壳；未来有云端长任务需求时按新版 CLI 现写更干净。
>   - **`antigravity-cloud`**：原代码偏半成品（NDJSON 字段靠猜、`resume` 抛错、仅单测 mock），且与本地 Antigravity / Reason Network 节点重叠，不建议迁移。
>   - **`kiro-cloud` / `openhands-cloud` / `smart-router` / Go+Wails 安装器**：暂不迁移，保留在 GitHub 归档备查。

---

把 **Cursor Cloud、Codex Cloud、Kiro Cloud、Antigravity Remote、Gemini 网页版（邮件触发 + T3 MCP 闭环）、OpenHands 免费云沙箱、Grok Bot** 以及**智能路由（Smart Router）**封装为一套标准 **ACP（Agent Client Protocol）** 提供方。

**零下载解压、全可视化浏览器登录、完全依托 GitHub 自动构建与一键升级。**

---

## 一、最简单的安装方式（二选一）

### 方式 A：直接在 T3 Code 界面里填一条链接（完全免下载、免解压、免手动建文件夹）

> 说明：T3 Code 目前尚未开放“粘贴自定义 Registry 地址”的入口（内置 Registry 写死指向官方仓库），因此通过 `Local ACP command` 配合 `npx` 直接拉取 GitHub Release 预编译包，是目前在 T3 界面里**最接近“一条链接直接安装”**的原生体验。

1. 打开 **T3 Code → Settings → Providers → Add provider → Show more → Local ACP command**。
2. 按下表填写（**Arguments 每行填一条**）：
   - **Display name**：`Smart Cloud Router`（或具体云名如 `Gemini Web` / `Cursor Cloud`）
   - **Executable**：`npx`
   - **Arguments**（每行一个）：
     ```text
     -y
     https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz
     --vendor
     smart-router
     ```
3. 点击 **Add** 保存。
4. 在新添加的提供方卡片上直接点击 **Sign in（登录）** → 浏览器会自动弹出 **Cloud ACP 可视化登录中心** → 点按钮完成各家账号登录 → 点右上角 **完成登录并返回 T3 Code**。

### 方式 B：Windows 一行命令全局安装（启动更快，支持 `cloud-acp upgrade` 一键升级）

在 PowerShell 中直接粘贴执行（无需下载 ZIP、无需解压）：

```powershell
irm https://raw.githubusercontent.com/weugit/cloud-acp/main/install.ps1 | iex
```

macOS / Linux 一行命令：

```bash
curl -fsSL https://raw.githubusercontent.com/weugit/cloud-acp/main/install.sh | bash
```

安装完成后会自动在浏览器弹出可视化登录界面。之后在 T3 Code 的 **Local ACP command** 里更简短：
- **Executable**：`cloud-acp`
- **Arguments**：第一行 `--vendor`，第二行填 `smart-router`（或任选下方厂商 ID）。

---

## 二、最简单的各账号浏览器登录操作

无论你在 T3 Code 里点击提供方的 **Sign in** 按钮，还是在终端执行 `cloud-acp setup`，都会自动打开本地可视化页面 `http://127.0.0.1:<随机端口>`：

1. **支持一键跳浏览器 OAuth 的三家（直接复用你已有的订阅额度）**：
   - **Codex Cloud** / **Kiro Cloud** / **Antigravity Remote**：在页面点击「一键跳转浏览器登录」，后台自动拉起对应 CLI 的官方浏览器登录流程，授权后即刻就绪。
   - 登录按钮从启动环境的绝对 PATH 目录查找对应 CLI，也可用 `CODEX_CLI_BIN`、`KIRO_CLI_BIN` 或 `AGY_CLI_BIN` 指定可执行文件的绝对路径。Windows 支持原生 `.exe` 及能验证包入口的 npm 全局 `.cmd` 启动脚本。若使用自定义批处理包装器，请将对应变量改为原生 `.exe` 的绝对路径。
2. **官方页面直达 + 一次粘贴永久保存的四家**：
   - **Cursor Cloud**：点「打开 Cursor 登录/密钥页 ↗」生成 Key 后粘贴保存。
   - **Gemini 网页版**：点「打开 Google 应用专用密码页 ↗」生成 16 位 Gmail 应用专用密码，填入你的 Gmail 地址后保存（**100% 走官方邮件计划任务，不抓 Cookie、零封号风险**）。
   - **OpenHands Cloud（免费单人云沙箱）**：点「打开 OpenHands Cloud 登录 ↗」拿到 API Key 后保存，可配 DeepSeek / OpenRouter 廉价模型。
   - **Grok Bot**：粘贴你的 Routine Webhook 地址保存即可。
3. **所有凭据一次保存，全生态共享**：
   - 保存在本机 `~/.cloud-acp/credentials.json`（权限 `0600`，绝不上传云端）。
   - 不需要在 T3 Code、DeepSeek Harness、Orca、OpenHands、Zed 里重复填环境变量。

设置页仅监听本机回环地址，每次启动都会生成新令牌。请保留自动打开的完整链接。需要手动打开时，运行 `cloud-acp setup --no-browser`，在本机浏览器打开终端显示的完整链接。链接只在本次启动期间有效。

`credentials.json` 只加载设置页提供的字段，下次保存时会移除文件中其余字段。若曾手工在该文件中配置 CLI 路径、Gemini 自定义派发、SMTP 主机、Webhook 监听地址等高级选项，请在再次保存前，将仍需要的 Cloud ACP 变量移到启动 Cloud ACP 的终端环境，或填到 ACP 提供方的环境变量设置中。设置页字段会沿用现有保存值。

---

## 三、9 个可用提供方（`--vendor` 参数）

| `--vendor` 值 | 适用场景 | 核心能力 |
| :--- | :--- | :--- |
| `smart-router` | **日常首选（一个顶六个）** | 自动按任务意图分流（前端→Cursor、审查→Codex、Spec→Kiro、深研→Gemini Web、容器脏活→OpenHands），遇 429 自动冷却并切下一家 |
| `cursor-cloud` | UI 修改、云端浏览器录屏验证 | REST API v1、动态拉模型列表、自动下载录屏/截图到 `.t3-artifacts/`、Worktree 自动水合、关闭自动归档省额度 |
| `codex-cloud` | 后端逻辑、单测、严格代码审查 | 配置 `CODEX_CLOUD_ENV_ID`，等待任务完成后将补丁应用到本地 Worktree |
| `kiro-cloud` | Spec 驱动开发、大模块重构 | 持久化 `sess_<id>` 支持多轮续聊与远端分支水合 |
| `antigravity-cloud` | Google 生态云端代理 | 配置 `ANTIGRAVITY_PROJECT` 为远端项目 ID，通过 `agy --remote-agent --project=<项目ID> -i` 启动，通过 `--conversation` 续接 |
| `gemini-web` | **深度调研、大架构评审、长报告/代码** | Gmail `[T3-GEMINI-TASK]` 触发，T3 MCP 补充上下文，支持 Git 分支、结果文件和可选的签名回调 |
| `openhands-cloud` | 需干净 Linux 沙箱的脏活/开源维护 | 吃 OpenHands 单人免费云沙箱 + BYOK 便宜模型 |
| `grok-bot` | 定时巡检、Webhook 异步联动 | 触发 Grok Bot Routine，可选接收签名回调 |
| `mock` | 10 秒零凭证连通性测试 | 无需任何账号即可验证 T3 / DSH / Orca / Zed 接入是否正常 |

Windows 上如果 PATH 里只有 Codex 的 `.cmd` 启动脚本，将 `CODEX_CLI_BIN` 设置为原生 `codex.exe` 的完整路径。

### Gemini Web 自定义派发

在 Cloud ACP 的启动环境中设置 `GEMINI_WEB_DISPATCH_PROGRAM` 为程序路径，`GEMINI_WEB_DISPATCH_ARGS` 为可选的 JSON 字符串数组。自定义派发优先于 SMTP，程序从 stdin 读取包含 `subject`、`body`、`envelope` 的 JSON，提示词在 `body` 中。例如在 PowerShell 中运行 Node 脚本：

```powershell
$env:GEMINI_WEB_DISPATCH_PROGRAM = 'C:\Program Files\nodejs\node.exe'
$env:GEMINI_WEB_DISPATCH_ARGS = '["C:/My Scripts/dispatch.mjs","--notify"]'
```

仅配置旧 `GEMINI_WEB_DISPATCH_CMD` 时，仍可用单引号或双引号包住含空格的程序与参数。未闭合的引号会报错。`%VAR%`、`$VAR`、通配符、管道和重定向符号按字面传递。旧配置依赖这些 shell 行为或 Windows 批处理时，请把对应逻辑移到派发脚本，再用程序路径和参数数组调用该脚本。两种格式同时存在时，以 `GEMINI_WEB_DISPATCH_PROGRAM` 为准。

### 可选的 Webhook 回调

Webhook 回调默认关闭（`CLOUD_ACP_WEBHOOK_PORT=0`）。Cursor 通过轮询查询进度，Gemini Web 通过 Git 分支或结果文件收取结果，Grok Bot 返回触发请求的响应。

为云端发送方启用回调时，在提供方环境中设置以下变量。

- `CLOUD_ACP_WEBHOOK_PORT=18765` 启用监听，也可用 `--webhook-port 18765` 指定端口。
- `CLOUD_ACP_WEBHOOK_HOST` 默认是 `127.0.0.1`。同机反向代理可沿用默认值，代理在另一台机器或容器时可配置它能访问的监听地址。
- `CLOUD_ACP_WEBHOOK_PUBLIC_URL` 设为云端可访问的 HTTPS 基础地址，例如 `https://callbacks.example.com`，并将回调请求转发到监听端口。若公网地址包含路径前缀，代理转发时须去掉前缀。
- `CLOUD_ACP_WEBHOOK_SECRET` 必填。回调方用相同密钥对原始 HTTP 请求体计算 HMAC-SHA256，以十六进制值填写 `X-Webhook-Signature`。未配置密钥时服务拒绝启动，签名缺失或无效的请求返回 HTTP 401。

---

## 四、在 T3 Code 里的日常高频玩法

1. **单聊 / 手动切模型**：新建线程直接选 `Smart Cloud Router` 或任意具体云提供方，随时单聊和改规则。
2. **`Shift`-Click 跨云同题赛马**：新建线程按住 `Shift` 同时点选 `Cursor Cloud` + `Codex Cloud` + `Gemini Web`，一条提示词拉起多个隔离 Worktree 并行出方案，原生 Inline Diff 横向比稿。
3. **总调度自动委派（`@model` / `delegate_task`）**：在总调度线程里直接用自然语言交代规则（如“先让 `Gemini Web` 深研方案，再派 `Cursor Cloud` 写代码”），子任务以独立可交互子线程运行，随时可在手机端插话纠偏。
4. **一键套用跨云持久化工作流**：把 [`examples/t3-workflow-multicloud.ts`](examples/t3-workflow-multicloud.ts) 放到 `~/.t3/workflows/`（Windows 为 `C:\Users\<你>\.t3\workflows\`），即可串联 `Gemini Web 深研 → Cursor & Codex 并行构建审查 → 手机弹窗审批`。
5. **同时接入 DeepSeek Harness / Orca / OpenHands / Zed**：见 [`examples/dsh-subagent-acp.yml`](examples/dsh-subagent-acp.yml)，同一命令零修改复用。

---

## 五、全自动部署与升级（全部在 GitHub 上闭环搞定）

本项目已配置完整的 GitHub Actions CI/CD 流水线，无需任何第三方托管服务器：

- **每次 Push / PR（`.github/workflows/ci.yml`）**：自动在 Node 22 上跑 TypeScript 严格类型检查与全套端到端测试。
- **发布新版本（`.github/workflows/release.yml`）**：只要在 GitHub 上推送一个版本标签（例如 `git tag v0.1.1 && git push --tags`），或在 GitHub Actions 页面点击 **Run workflow**，GitHub 会自动编译、测试、打包 `cloud-acp.tgz` 及 SHA-256 校验文件，并更新固定的最新下载地址：
  `https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`
- **客户端一键升级**：
  - 使用方式 A（`npx -y <latest URL>`）的用户：清一下 npx 缓存或重拉即用最新版；
  - 使用方式 B（全局安装）的用户：在终端运行一行 **`cloud-acp upgrade`** 即可自动从 GitHub 最新 Release 原地升级。
  - 升级使用当前 Node.js 安装中的 `npm-cli.js`。Windows 从 Node 所在目录的 `node_modules/npm/bin` 查找，macOS / Linux 从 Node 安装前缀的 `lib/node_modules/npm/bin` 查找。若当前 Node 安装把 npm 放在其他位置，可改用自带 npm 的 Node 安装，或自行执行 `npm i -g https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`。
- **未来更进一步（全自动托管更新）**：版本稳定后，只需向官方 [`agentclientprotocol/registry`](https://github.com/agentclientprotocol/registry) 提交一个 JSON 注册 PR，T3 Code 就会直接在内置商店里搜到 `cloud-acp`，并自动后台静默检查更新与 SHA-256 校验。

---

## 六、常用诊断命令

```bash
cloud-acp setup      # 打开浏览器可视化登录中心
cloud-acp doctor     # 一键检测所有云端账号与 CLI 就绪状态
cloud-acp sessions   # 查看所有持久化跨云会话与远端分支
cloud-acp upgrade    # 从 GitHub Releases 一键升级到最新版
```
