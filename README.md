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

便携包内置 Node 和运行依赖，支持用本地 ACP 命令启动。

---

## 一、安装

打开 [GitHub 最新发布页](https://github.com/weugit/cloud-acp/releases/latest)，下载与 T3 所在系统匹配的便携包。解压后，用包内的 Node 和脚本绝对路径添加本地 ACP 命令。Windows、macOS 和 Linux 的步骤见[一页安装指南](docs/install.md)。运行便携包无需提前安装 Node.js 或 npm。

## 二、账号授权

在 T3 的提供方卡片点「登录」，或在终端运行 `cloud-acp setup`。登录中心调用 Codex、Kiro 或 Antigravity CLI 的官方浏览器授权。授权完成且目标后端通过就绪检查后，T3 会重连。登录中心的「测试连接」显示 Smart Router 和后端的状态。

- CLI 可以从 PATH 解析，也可使用 `CODEX_CLI_BIN`、`KIRO_CLI_BIN` 或 `AGY_CLI_BIN` 指定可信的可执行文件绝对路径。Codex Cloud 需要在提供方环境设定 `CODEX_CLOUD_ENV_ID`，Antigravity Remote 需要 `ANTIGRAVITY_PROJECT`。
- Cursor Cloud、OpenHands Cloud、Gemini Web 和 Grok Bot 的现有适配器继续读取启动环境中的 API 密钥、邮件派发或 Webhook 配置。历史 `credentials.json` 也可加载白名单字段。登录中心只提供状态查看。
- 登录中心监听本机回环地址。手动打开时运行 `cloud-acp setup --no-browser`，使用终端给出的本次启动链接。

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

## 五、发布和升级

- [发布工作流](.github/workflows/release.yml) 构建和校验 Windows x64、macOS Intel / Apple Silicon、Linux x64 / ARM64 便携包，并生成带版本与 SHA-256 的 ACP Registry 清单。发布和 T3 支持范围见[技术调研](docs/t3-provider-research.md)。
- 便携版升级时，从 GitHub 下载新版并解压到新目录，再更新 T3 的可执行文件和入口脚本路径。
- 现有 npm 全局安装可继续执行 `cloud-acp upgrade`，命令通过当前 Node 安装的 npm 更新 `cloud-acp.tgz`。

## 六、常用诊断命令

```bash
cloud-acp setup      # 打开 Cloud ACP 登录中心
cloud-acp doctor     # 一键检测所有云端账号与 CLI 就绪状态
cloud-acp sessions   # 查看所有持久化跨云会话与远端分支
cloud-acp upgrade    # 升级 npm 全局安装，或查看便携版下载入口
```
