# Cloud ACP 零依赖安装与极简登录重构收尾总结

本文档汇总 `refactor/zero-dep-login` 分支的重构、自检和已知限制。原总结截至 `bee91a0`，2026-12-07 补测时本地与 GitHub 分支头均为 `51e3c84`。补测使用包含现有未提交修复的工作树。

- **核对基准**：`aad251f..bee91a0` 覆盖原重构的 3 个提交，`aad251f..51e3c84` 另含 Windows 便携安装引导程序提交。
- **关联文档**：[docs/install.md](install.md)、[docs/t3-provider-research.md](t3-provider-research.md)、[docs/t3-improvements.md](t3-improvements.md)、[README.md](../README.md)
- **端到端自检留档**：`D:\Codex\Open\cloud-acp-e2e-notes\zero-dep\自检记录.md`（及同目录 17 张 T3 界面截图 `01-providers.png`–`17-no-project-result.png`）

---

## 一、各提交变更说明

| 提交 | 说明 | 变更统计 |
| --- | --- | --- |
| `325a123` | 精简登录中心并接通 ACP 浏览器授权 | 11 files, +504 / -422 |
| `e08d9a1` | 构建自包含便携包和 ACP Registry 发布清单 | 8 files, +343 / -15 |
| `bee91a0` | 记录 T3 分发调研与便携安装步骤 | 5 files, +89 / -93 |
| `51e3c84` | 新增 Windows 便携安装引导程序和预构建 EXE | 44 files, +4475 / -1 |

### 1. `325a123` — 精简登录中心并接通 ACP 浏览器授权

- **登录中心前端与服务重写（[src/setup/web-ui.ts](../src/setup/web-ui.ts)）**：
  - 删除全部表单控件（无 `<input>`、`<textarea>`、`<select>`）、外部密钥页链接、命令输出框以及 `POST /api/save`、`POST /api/done` 接口。
  - 页面仅保留三个区块：①「账号授权」（Codex / Kiro / Antigravity 三个 OAuth 按钮）；②「Smart Router」（只读就绪汇总 + 7 个后端只读状态列表 +「测试连接」按钮）；③「T3 本地 ACP 命令」（只读展示当前 `executable` 与 `args` 及复制按钮）。
  - 增加 `returnToClient` 自动返回机制：当由 T3 的 `--login` 拉起且目标后端（或 `smart-router` 任一后端）就绪、且无进行中登录时，`GET /api/status` 返回 `canReturn: true`，页面提示「登录已就绪，已通知 T3 继续。请切换回 T3。」并在 1200ms 后结束回环服务。
  - 修复登录完成后进程卡住问题：`close()` 将 `server.closeIdleConnections()` 改为 `server.closeAllConnections()`，并取消定时器与进行中的登录（`clearTimeout` + `loginAbort.abort()`），防止浏览器未完成/保持的回环连接阻止进程退出。
  - Windows 浏览器拉起由 `cmd /c start` 改为 `rundll32.exe url.dll,FileProtocolHandler <url>`（`shell: false`）。
  - `POST /api/cli-login` 增加 4096 字节请求体上限、严格单字段 `{ vendor }` 校验、并发登录返回 `409`，不回显 CLI 原始 stdout/stderr，非 CLI 后端状态改用静态描述避免泄露私有环境变量。
  - `SIGINT` / `SIGTERM` 取消登录时设置 `process.exitCode = 1`。
- **可信 CLI 解析与 Antigravity ACP 浏览器授权（[src/setup/cli-login.ts](../src/setup/cli-login.ts)）**：
  - 抽离 `resolveVendorCli` 与 `runVendorCli`，强制 `shell: false`，支持原生可执行文件及经 `package.json` `bin` 校验的 Windows npm `.cmd` shim。
  - `runCliLogin` 支持 `AbortSignal`；`antigravity-cloud` 不再运行需人工粘贴授权码的终端登录，改为通过 stdio 启动 `agy acp` 并调用官方 ACP `authenticate({ methodId: "oauth-personal" })` 触发 Google 浏览器授权；`codex-cloud` 与 `kiro-cloud` 继续执行官方 `login`。
- **ACP 协议认证与版本号对齐（[src/acp/server.ts](../src/acp/server.ts)、[src/cli.ts](../src/cli.ts)）**：
  - `createCloudAcpApp` 新增 `version` 参数，由 `src/cli.ts` 读取 `package.json` 传入（当前 `0.1.1`）。
  - 仅对支持 CLI/OAuth 登录的后端与 `smart-router` 暴露 `terminal` 类型 `authMethods`（`args: ["--login"]`）；非 OAuth 后端返回 `authMethods: []`。
  - `authenticate` 校验 `supportsLogin` 与 `methodId` 匹配；`session/new` 在 `supportsLogin` 时先执行 `checkReady()`，未就绪抛出 `RequestError.authRequired`，驱动 T3 弹出登录入口。
  - `src/cli.ts` 区分 `--login`（`returnToClient: true`）与 `setup`/`login`；检测便携包形态（`process.execPath` 位于包根目录且存在 `registry.cjs`），在便携版执行 `cloud-acp upgrade` 时提示下载新版并解压到新目录；同步更新 `--help` 文案。
- **后端健康检查升级（[src/vendors/codex-cloud.ts](../src/vendors/codex-cloud.ts)、[src/vendors/kiro-cloud.ts](../src/vendors/kiro-cloud.ts)、[src/vendors/antigravity-cloud.ts](../src/vendors/antigravity-cloud.ts)、[src/vendors/smart-router.ts](../src/vendors/smart-router.ts)）**：
  - 三个 CLI 后端统一经 `runVendorCli` 调用，并将 `healthCheck()` 升级为真实状态检查：`codex cloud list --env <envId> --limit 1 --json`、`kiro-cli whoami --format json`、`agy usage --json`（仍分别前置校验 `CODEX_CLOUD_ENV_ID`、`ANTIGRAVITY_PROJECT`）。
  - `SmartRouterAdapter.healthCheck()` 改为 `Promise.all` 并发检查候选后端。
- **测试补全（[tests/acp-e2e.test.ts](../tests/acp-e2e.test.ts)、[tests/cli-login.test.ts](../tests/cli-login.test.ts)、[tests/setup-web-ui.test.ts](../tests/setup-web-ui.test.ts)）**：
  - 覆盖未授权拒绝 `session/new`、非法 `methodId` 拒绝、Antigravity ACP `oauth-personal`、HTML 无表单元素、`/api/save` 返回 `404`、`/api/cli-login` 白名单与并发 `409`、存在未完成浏览器连接时正常退出且不泄露私有 Webhook 凭据。

### 2. `e08d9a1` — 构建自包含便携包和 ACP Registry 发布清单

- **自包含打包脚本（[scripts/package-portable.mjs](../scripts/package-portable.mjs)）**：
  - 下载固定版本官方 Node.js `v22.23.5`，校验 `SHASUMS256.txt` 后提取 `node.exe`（Windows）或 `node`（macOS/Linux，权限 `0o755`）及 `NODE-LICENSE`。
  - 拷贝编译产物 `dist/src`（排除 `.map`/`.d.ts`）、`package.json`、`package-lock.json`、`LICENSE`、`README.md`、`scripts/registry.cjs`，在隔离目录运行 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，清理 `.bin` 和 lockfile 后打包为 `.zip`（Windows）或 `.tar.gz`（macOS/Linux），并生成同名 `.sha256`。
  - `manifest <TAG>` 子命令校验 tag 与 `package.json` 版本一致及 5 平台归档 SHA-256，生成最终 `tmp/release/cloud-acp-registry.json`。
  - 在 Windows 主机拒绝直接打包 Unix 归档，以保证可执行权限位正确。
- **Registry 引导与冒烟脚本（[scripts/registry.cjs](../scripts/registry.cjs)、[scripts/smoke-portable.mjs](../scripts/smoke-portable.mjs)）**：
  - `registry.cjs` 依据 `__dirname` 解析同包内的 `dist/src/cli.js` 并写入 `process.argv`，确保项目工作目录位于任意位置时均可启动。
  - `smoke-portable.mjs` 在含空格解压路径、独立含空格 `cwd`、`PATH=""`（Windows 仅留 `SystemRoot`）和隔离 `CLOUD_ACP_HOME` 条件下，验证内置 Node `--version`、Registry 启动与未授权拦截、以及直连 `mock` 后端返回「安装成功」。
- **ACP Registry 清单模板与 CI 发布流（[registry/cloud-acp.json](../registry/cloud-acp.json)、[.github/workflows/release.yml](../.github/workflows/release.yml)、[package.json](../package.json)、[.gitignore](../.gitignore)、[LICENSE](../LICENSE)）**：
  - `registry/cloud-acp.json` 按官方 `binary` 规范声明 5 个平台：`windows-x86_64`、`darwin-aarch64`、`darwin-x86_64`、`linux-aarch64`、`linux-x86_64`，入口为 `./node.exe` 或 `./node` 配合 `-e` 加载同目录 `registry.cjs`。
  - `.github/workflows/release.yml` 拆分为 `portable`（5 平台 matrix 构建 + `smoke-portable.mjs` 冒烟 + 上传 artifact，权限 `contents: read`）与 `release`（汇总生成 `cloud-acp-registry.json`、保留传统 `cloud-acp.tgz` 与 `.sha256`、`gh release create --verify-tag`，权限 `contents: write`）。
  - `package.json` 新增 `release:portable` 脚本；`.gitignore` 新增 `tmp/`；补齐 MIT [LICENSE](../LICENSE)。

### 3. `bee91a0` — 记录 T3 分发调研与便携安装步骤

- 新增 [docs/t3-provider-research.md](t3-provider-research.md)：记录 2026-12-07 对 T3 Code Beta（源码快照 `ea96d22eeb340003703902f044aab2b32c633f9e`）、本机工具目录及官方 ACP Registry 索引的调研结果，以及发布与登录取舍。
- 新增 [docs/install.md](install.md)：23 行一页以内最终用户安装指南。
- 新增 [docs/t3-improvements.md](t3-improvements.md)：汇总 5 条面向 T3 侧的安装与登录改进建议。
- 更新 [README.md](../README.md) 与 [examples/t3-providers-windows.md](../examples/t3-providers-windows.md)：移除过时的 `npx -y cloud-acp.tgz` 与表单填密钥说明，改为便携包 + 内置 Node 路径 + 极简登录中心说明。

---

## 二、按原需求逐项的完成状态

### 一、零依赖安装

| 序号 | 原始需求要点 | 状态 | 完成情况与原因说明 |
| --- | --- | --- | --- |
| 1 | 研究 T3 里其他提供方（Cursor、Codex、Gemini、Kiro 等）的安装方式：npx、本地可执行文件还是其他方式启动，是否需要本机预装 Node | **完成** | 已在 [docs/t3-provider-research.md](t3-provider-research.md) 系统核对 T3 内置 Codex、Registry `codex-acp`、Cursor、Gemini CLI、Kiro、Claude、OpenCode、Antigravity 的分发类型（`binary` vs `npx`）及本机 Node 依赖条件。 |
| 2 | 设计并实现自包含打包方案：把 Node 运行时、依赖、入口脚本全部打进一个发布包，GitHub 上提供单一下载地址（只改发布脚本/工作流，不要真的打 tag 或发布） | **完成** | 已实现 5 平台自包含打包脚本（内置校验过的 Node v22.23.5、`dist/src`、生产依赖 `node_modules`、`registry.cjs`）、冒烟脚本、Registry 清单与 GitHub Actions 发布流；公开入口统一指向 `releases/latest` 及平台固定直链；严格遵守未打新 tag、未触发实际发布的约束。 |
| 3 | T3 粘贴 GitHub 地址到智能体提供方设置页后，自动识别、下载、解压、启动，用户全程不需要手动装任何东西 | **未做** | **受限于 T3 当前产品能力**（不可在本仓库内改动）。实测及 T3 源码核对表明，T3 仅支持官方 ACP Registry 搜索、按官方 Registry ID 手动输入或本地 ACP 命令，无自定义 GitHub Release URL 导入入口；粘贴发布页 URL 后显示「找到 0 个兼容的智能体。」。cloud-acp 侧已备好官方格式清单 `registry/cloud-acp.json` 与发布流，需后续向官方 Registry 提交收录或由 T3 增加 URL 导入能力（见 [docs/t3-improvements.md](t3-improvements.md) 第 4 条）。 |
| 4 | 解决 Windows 上 `npx.cmd` 批处理不被识别的问题：发布包内直接提供 `node.exe` 加脚本路径的启动方式，T3 添加向导识别 `npx.cmd` 时自动给出替换方案 | **部分完成** | **cloud-acp 侧已完成**：Windows 便携包内置 `node.exe`，文档、`--help`、登录中心复制卡片与 Registry 清单均改用 `node.exe` + `dist\src\cli.js`（或 `registry.cjs`），完全脱离 `npx.cmd`；后端 CLI 调用亦自动解析 Windows npm `.cmd` shim 并用 `shell: false` 启动。<br>**T3 侧未做**：T3 添加向导自动检测 `npx.cmd` 并给出替换建议属于 T3 客户端功能，已记入 [docs/t3-improvements.md](t3-improvements.md) 第 2 条。 |
| 5 | 安装向导极简化：本地 ACP 命令放到首屏，支持一次粘贴多行参数 | **未做** | **属于 T3 客户端向导功能**（本仓库无法修改 T3 UI）。当前 T3 仍需「添加提供方 → 显示更多 → 本地 ACP 命令」并逐行点击「+ 添加参数」。cloud-acp 侧在登录中心提供了一键复制可执行路径/参数的辅助卡片，并将该两项需求写入 [docs/t3-improvements.md](t3-improvements.md) 第 1、3 条。 |

### 二、极简登录中心

| 序号 | 原始需求要点 | 状态 | 完成情况与原因说明 |
| --- | --- | --- | --- |
| 1 | 删除所有 API key 输入框、邮箱密码字段、多余可选项 | **完成** | [src/setup/web-ui.ts](../src/setup/web-ui.ts) 已删除全部 `<input>`/`<textarea>`/`<select>` 与所有配置项、外部密钥页直达链接及 `/api/save` 写入接口，测试已断言防护。 |
| 2 | 只保留各提供方的 OAuth 登录按钮（如 Google、GitHub 等），点击跳转授权，浏览器授权完自动返回显示成功 | **部分完成** | ① **只读展示已实测**。登录中心仅有 Codex、Kiro、Antigravity 三个授权按钮。Cursor Cloud、Gemini Web、OpenHands Cloud、Grok Bot 仅展示状态和配置说明。四者的登录请求均返回 HTTP `400`。<br>② **从按钮到官方登录页已实测**。Codex 到 OpenAI 登录页，Kiro 选 Google 后到 Google 登录页，Antigravity 在 WSL 空沙盒经 `oauth-personal` 到 Google 登录页。三者均停在需要人工使用新账号登录或注册的位置。`canReturn` 均为 `false`，OAuth 回调、回环服务结束及 T3「已认证」待实测。<br>③ **切换回 T3 需要人工操作**。这次停在登录阶段，未到达授权成功后的窗口切换步骤。 |
| 3 | 去掉复杂的配置面板，Smart Router 状态、后端信息等改为只读展示，加一个测试连接按钮 | **完成** | 复杂多卡片配置面板与日志框已移除；Smart Router 汇总与 7 个后端状态改为只读展示，并新增「测试连接」按钮（实时并发探测且不提交远端任务）。页面保留只读的本地命令复制区块。 |
| 4 | 登录成功后 T3 能直接选中该提供方跑任务 | **部分完成** | **链路已打通**：T3 复测登录后状态变为「已认证 / 已登录」，新建会话模型选择器可选中 `cloud-acp zero-dep` 及 `Auto (Intent + Quota Aware)` / `Cost Saver` / `Coding Max`，发送提示词后成功经 Smart Router 调起 Kiro CLI；隔离环境使用 `mock` 后端亦收到「安装成功」。<br>**真实后端未回复成功**：Kiro 账号受订阅与代码托管连接限制返回错误，未得到真实模型正文回复。 |

### 三、自检

| 序号 | 原始需求要点 | 状态 | 完成情况与原因说明 |
| --- | --- | --- | --- |
| 1 | 在类似全新机器的隔离环境（或至少模拟无 Node 环境）验证安装流程 | **部分完成** | 已通过 [scripts/smoke-portable.mjs](../scripts/smoke-portable.mjs) 在 **Windows x64** 与 **WSL Ubuntu Linux x64** 上，于含空格解压目录、独立工作目录、`PATH=""` 及隔离 `CLOUD_ACP_HOME` 条件下完成内置 Node v22.23.5、Registry 引导、未授权拒绝与 `mock` 问答（「安装成功」）验证；但 macOS（x64/arm64）和 Linux ARM64 仅完成打包与 SHA-256 生成，未在目标平台实机运行。 |
| 2 | 全程用 `cua-driver` 在 T3 界面上走一遍：粘贴地址、安装、登录、派最小任务，记录每步 | **部分完成** | 原有 7 步 T3 界面实测及 17 张截图留在 `D:\Codex\Open\cloud-acp-e2e-notes\zero-dep\自检记录.md`。本轮从隔离登录中心补测三个 OAuth 跳转，留存官方登录页、协议和回环监听证据。T3 URL 自动安装、新账号授权后的 T3 状态及真实后端回复「安装成功」仍待验证。 |
| 3 | 给出最终的用户安装步骤文档（一页以内） | **完成** | 已产出 [docs/install.md](install.md)（共 23 行，一页以内），覆盖下载校验、T3 本地 ACP 命令配置、登录及最小验证步骤。 |

---

## 三、测试与验证结果

### 1. 自动化测试与类型检查（`51e3c84` 加现有未提交改动）

- `npm run typecheck`（`tsc --noEmit`）：**通过**（退出码 `0`）。
- `npm test`（`npm run build && node --test dist/tests/*.test.js`）：**41/41 通过**（`pass 41`, `fail 0`, `skipped 0`）。原记录为 36 项，差额来自 [tests/smart-router.test.ts](../tests/smart-router.test.ts) 的 5 项现有未提交测试，覆盖提交被拒时回退、汇总错误和清理挂起状态、已收到 Kiro 会话 ID 时停止回退、Codex 与 Antigravity 的拒绝回退，以及清理过期会话记录。
  - 覆盖：ACP 完整会话生命周期与终端认证拦截、模型白名单护栏、stdio 纯 JSON-RPC 往返、Smart Router 路由与 429 冷却回退及持久恢复、Antigravity / Codex / Gemini Web 派发与安全参数校验、Windows CLI 原生路径与 npm `.cmd` shim 解析、Antigravity ACP `oauth-personal` 授权、登录中心启动令牌/Host/Origin/无写入端点/CLI 白名单/未完成连接退出/凭据隐私保护、历史 `credentials.json` 白名单加载与清理、自升级命令构建、多字节子进程流与 Webhook 签名校验。

### 2. 便携包制品与隔离冒烟（核对 `tmp/release/` 与 `自检记录.md`）

- 本地 gitignored 目录 `tmp/release/` 已包含全部 5 平台压缩包及 `.sha256` 校验文件，以及已写入实际 SHA-256 的 `cloud-acp-registry.json`（目标：`windows-x86_64.zip`、`darwin-aarch64.tar.gz`、`darwin-x86_64.tar.gz`、`linux-aarch64.tar.gz`、`linux-x86_64.tar.gz`）。
- 据 `自检记录.md` 记录，Windows x64 与 WSL Ubuntu Linux x64 解压后在 `PATH=""`、独立工作目录、隔离 `CLOUD_ACP_HOME` 子进程中通过 `scripts/smoke-portable.mjs`：确认内置 Node `v22.23.5`、Registry 引导入口启动、终端认证声明、未授权拒绝会话，以及 `node + dist/src/cli.js --vendor mock` 返回含「安装成功」的响应。

### 3. T3 界面自检关键节点（核对 `自检记录.md` 及截图）

1. **粘贴 GitHub URL 识别测试（`04-github-url-search.png`）**：在「设置 → 智能体提供方 → 添加提供方 → 显示更多」的 Registry 搜索框粘贴 `https://github.com/weugit/cloud-acp/releases/latest`，界面提示「未找到兼容的智能体 / 试试更宽泛的搜索词。」（无障碍树读到「找到 0 个兼容的智能体。」），未触发下载。
2. **本地 ACP 命令添加（`06-local-command.png`–`08-installed.png`）**：填入包内 `node.exe`、`dist\src\cli.js`、`--vendor`、`smart-router` 与隔离 `CLOUD_ACP_HOME`，成功添加实例 `cloud-acp zero-dep`（显示 `v0.1.1`、「可用」并提示「登录」）。
3. **登录卡住排查与复测通过（`09-t3-sign-in.png`–`12-t3-login-result.png`）**：首次点击登录时因 Chrome 保留回环连接阻止 setup 进程退出；在 `325a123` 改为 `server.closeAllConnections()` 并补充回归测试后重新打包复测，点「重试登录」后 setup 进程退出，T3 重连并进入「已认证 / 已登录」（显示「切换账户」「退出登录」）。
4. **最小任务派发（`13-model-picker.png`–`17-no-project-result.png`）**：选中 `Auto (Intent + Quota Aware)` 发送「无需运行工具或修改文件。只回复：安装成功」，在项目会话与无项目会话中均成功经 Smart Router 调起 `kiro-cli`，分别因未连接代码托管服务与缺少订阅权限而返回错误。

### 4. 新账号 OAuth 补测（2026-12-07）

测试从沙盒的真实 Cloud ACP 登录中心点击授权，使用 `--login --no-browser` 启动与 T3 登录入口相同的回环逻辑。浏览器在空配置中打开官方 CLI 生成的链接。三次均未提交账号信息。截图与脱敏日志见 `D:\Codex\Open\cloud-acp-e2e-notes\zero-dep\oauth-fresh\20261207-140844\实测记录.md`。

| 后端 | 实际到达 | 本次停点 |
| --- | --- | --- |
| Codex | Windows `codex login` 生成 `https://auth.openai.com/oauth/authorize`，浏览器到 `https://auth.openai.com/log-in`，显示 `Welcome back`。 | 需新 ChatGPT 测试账号。未配置 `CODEX_CLOUD_ENV_ID`，完成账号授权后也需要填入该账号可用的环境 ID 才能验证就绪。 |
| Kiro | Windows `kiro-cli login` 打开 `https://app.kiro.dev/signin`。选择 Google 后到 `https://accounts.google.com/v3/signin/identifier`，同时观测到 CLI 在 `127.0.0.1:3128` 监听。 | 需 Google 测试账号。复测在待授权时截图，随后登录中心显示「授权超时，请重试。」本轮没有用新账号跑 Kiro 云任务。 |
| Antigravity | Windows 沙盒的 `agy` 已可读取账号用量，直接 ACP 探测也返回已有账号档位。另用 WSL 空沙盒验证 `agy usage --json` 未登录，再从按钮调用 `oauth-personal`，成功到达 Google 登录页并监听 `localhost:35903/auth/callback`。 | 需 Google 测试账号及可用的 `ANTIGRAVITY_PROJECT`。WSL 需要可用的图形显示，首轮在无显示环境下收到 CLI 拒绝，启用 WSLg 显示后重测完成跳转。 |

三条新账号授权都停在人工登录或注册前，未观察到 OAuth 回调、`canReturn: true`、自动结束回环服务或 T3 显示「已认证」。既有 T3 截图中的 Kiro 登录成功来自历史授权。自动化测试、独立 CLI 探测和便携包冒烟各有独立证据。

---

## 四、基于实际 Diff 与源码的专项核对

### 核对方法

本次收尾总结未仅凭旧记录转述，而是对仓库实际代码与历史执行了以下核对：

1. 执行 `git log --oneline aad251f..refactor/zero-dep-login`、`git diff --stat aad251f..refactor/zero-dep-login` 及三个提交（`325a123`、`e08d9a1`、`bee91a0`）的完整 `git show` diff 审查。
2. 全文阅读现行 [src/setup/web-ui.ts](../src/setup/web-ui.ts)、[src/setup/cli-login.ts](../src/setup/cli-login.ts)、[src/core/credentials.ts](../src/core/credentials.ts)、[src/core/subprocess.ts](../src/core/subprocess.ts)、[src/acp/server.ts](../src/acp/server.ts)、[src/cli.ts](../src/cli.ts)、四个非 OAuth 后端适配器及核心测试文件。
3. 使用 PowerShell `Select-String` 对 `src/**/*.ts` 与 `scripts/*.{mjs,cjs}` 全局扫描 `<input`、`<textarea`、`<select`、`/api/save`、`saveCredentials`、`shell:`、`spawn`、`exec`。
4. 复核 `D:\Codex\Open\cloud-acp-e2e-notes\zero-dep\自检记录.md` 及关键截图（`04`、`06`、`12`、`15`、`17`），并在当前 `HEAD` 复跑 `npm run typecheck` 与 `npm test`。

### 4.1 API Key 输入框是否确实全部删掉

**结论：是，已全部删除。**

- 核对 `git show 325a123 -- src/setup/web-ui.ts` 与现行 [src/setup/web-ui.ts](../src/setup/web-ui.ts)（`renderSetupHtml()` 第 200–331 行）：原先 8 张配置卡片中的所有 API key、Gmail 邮箱与 16 位应用专用密码、Webhook、默认模型、路由优先级、模型白名单输入框及保存按钮均已删除。
- 全局搜索 `src/` 与 `scripts/` 确认没有任何 `<input>`、`<textarea>`、`<select>` 或 `/api/save` 实现；[tests/setup-web-ui.test.ts](../tests/setup-web-ui.test.ts) 第 98 行以正则 `/<(input|textarea|select)\b|\/api\/save/` 校验首页 HTML，第 140 行断言 `POST /api/save` 返回 `404`。
- `src/setup/web-ui.ts` 已不再导入 `saveCredentials`、`loadCredentialsSync` 或 `maskSecret`。整个 `src/` 中仅剩 `src/acp/server.ts` 第 182–193 行的 ACP `logout` 处理器仍调用 `saveCredentials` 将历史凭据字段置 `null`（仅清理，不提供写入界面）。

### 4.2 没有 OAuth、只能用 API Key（或邮件/Webhook）的提供方如何处理

涉及 4 个非 OAuth 后端：**Cursor Cloud**（`CURSOR_API_KEY`）、**OpenHands Cloud**（`OPENHANDS_API_KEY`）、**Gemini Web**（SMTP 邮件/外部派发程序）、**Grok Bot**（Webhook URL/Secret）。核对相关源码后的实际行为如下：

1. **登录中心 UI（只读状态，不泄露配置值）**：不提供登录按钮与输入框；仅在「Smart Router」只读列表中展示「已就绪 / 未就绪」。`src/setup/web-ui.ts` 第 58 行限定仅对 `isCliLoginVendor` 返回 `healthCheck().details`，非 OAuth 后端一律返回静态 `descriptions` 文本（防止把 `GROK_BOT_WEBHOOK_URL` 等环境变量值透出到 `/api/status`）。
2. **凭据与环境变量读取**：适配器继续读取启动环境（例如 T3 提供方设置的「变量」）；`src/cli.ts` 第 116 行仍会在启动时调用 `hydrateEnvFromCredentials()`，兼容读取 `~/.cloud-acp/credentials.json` 中的白名单历史字段（且不覆盖显式环境变量）。
3. **ACP 协议行为**：`src/acp/server.ts` 第 96 行定义 `supportsLogin = isCliLoginVendor(vendor.id) || vendor.id === "smart-router"`。直连这 4 个非 OAuth 后端时，`initialize` 返回 `authMethods: []`、`authenticate` 返回 `invalidParams`、`session/new` 不做登录门禁拦截（缺配会在运行或 `doctor`/登录中心状态中体现）；在 `smart-router` 模式下，只要已通过环境变量或历史凭据就绪，仍会参与健康汇总与任务路由。
4. **登录接口拒绝**：`POST /api/cli-login` 对 `cursor-cloud` 等非白名单 vendor 返回 `400`（`tests/setup-web-ui.test.ts` 第 141–146 行已覆盖）。

### 4.3 已有安全加固保留情况

对照 `aad251f` 前 5 个加固提交（`cb99104`、`47e70d6`、`b964473`、`0d545df`、`aad251f`），逐项核对如下：

| 安全加固项 | 状态 | 核对证据（文件与行号） |
| --- | --- | --- |
| **setup token（启动令牌）** | **已保留** | `src/setup/web-ui.ts:45,63-64,76,81-86,152`：每次启动以 `randomBytes(32)` 生成 64 位 hex 令牌放在 URL fragment（`/#token=...`），不嵌入 HTML；所有 API 强制校验请求头 `x-cloud-acp-setup-token` 并使用 `timingSafeEqual`，拒绝缺失/错误/query 参数（`401`）；附带 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`。 |
| **Host / Origin 校验** | **已保留** | `src/setup/web-ui.ts:65-72,144`：仅监听 `127.0.0.1` 随机端口；要求 `Host` 严格等于 `127.0.0.1:<port>` 或 `localhost:<port>`，存在 `Origin` 时严格等于 `http://<host>`，否则返回 `403`。 |
| **保存字段白名单** | **已保留并收紧** | Web 端 `POST /api/save` 已彻底删除（`404`）；底层 `src/core/credentials.ts:8-28,41,58,74-77` 完整保留 `MANAGED_CREDENTIAL_KEYS`（13 个字段）与 `isManagedCredentialKey()`：`loadCredentialsSync` / `hydrateEnvFromCredentials` 仅加载白名单字段，`saveCredentials` 拒绝非白名单字段并以 `0600` 原子替换且修剪旧文件多余键。 |
| **CLI 登录白名单** | **已保留并扩展** | `src/setup/cli-login.ts:9-19,37-101` 仍仅允许 `codex-cloud` / `kiro-cloud` / `antigravity-cloud`（`Object.hasOwn` 防原型污染），仅解析绝对 `PATH` 目录（排除 `cwd`）或受信任绝对路径环境变量中的原生程序及经 `package.json` `bin` 校验的 npm `.cmd` shim，拒绝任意批处理包装器；`src/setup/web-ui.ts:106-117,183-198` 额外增加 4096 字节上限、仅允许单键 `{ vendor }` 与并发 `409` 保护；3 个 CLI 后端健康检查与执行也统一复用 `runVendorCli`。 |
| **`shell: false`** | **已保留并进一步加固** | 全仓库扫描 `src/**/*.ts` 与 `scripts/*.{mjs,cjs}` 确认无任何 `shell: true`、`exec()`、`execSync()`、`execFile()`。`src/core/subprocess.ts:38` 默认 `shell: false`；`src/setup/cli-login.ts:110,124`、`src/core/self-upgrade.ts:19`、`src/vendors/gemini-web.ts:345` 及新增的 `scripts/package-portable.mjs:26`、`scripts/smoke-portable.mjs:20,26,51` 均显式 `shell: false`；`src/setup/web-ui.ts:17` 还将 Windows 打开浏览器由 `cmd /c start` 加固为 `rundll32.exe` + `shell: false`。 |

---

## 五、已知限制

1. **T3 不能从粘贴的 GitHub 地址自动安装**：
   在 T3 的 ACP Registry 搜索框粘贴 GitHub 发布页 URL（`https://github.com/weugit/cloud-acp/releases/latest`）后，界面显示「找到 0 个兼容的智能体。」/「未找到兼容的智能体」，不会触发下载或安装；「手动输入」仅支持官方 Registry ID。要实现 T3 内自动下载安装，需要提交并获官方 ACP Registry 收录，或等待 T3 侧增加 GitHub Release / 分发清单 URL 导入功能。
2. **真实后端没有回复「安装成功」**：
   端到端测试中 T3 已将提示词经 Smart Router 派发给 Kiro，但因账号侧限制未能获得正常回复：
   - 无项目会话：Kiro 返回 `A subscription is required to create a space.`、`ForbiddenException`、`ACP new_session failed`（订阅权限不足）；
   - 有项目会话（`cloud-acp` 仓库）：Kiro 返回 `Attaching a repository (--repo) requires a connected source provider.`（需先在 Kiro 设置连接代码托管服务）。
   （T3 侧栏会话标题显示的「安装成功」取自用户提示词，并非模型回复。）
3. **跨平台便携包实机运行未全覆盖**：
   5 个平台的压缩包与 `.sha256` 均已在本地打好，但仅 **Windows x64** 与 **Linux x64（WSL Ubuntu）** 在解压后以清空 `PATH` 的子进程做过实际启动与冒烟验证；**macOS（x64 / arm64）** 和 **Linux ARM64** 包在本机未跑过，需在对应平台或 GitHub Actions matrix 中实测验证（另外 Linux 目标针对 glibc 环境，Alpine 等 musl 系统未列为支持目标）。
4. **新账号 OAuth 已到官方登录页，回调和 T3 状态待测**：
   三个后端的人工停点见上节。用户需用从未授权过的测试账号完成登录、按页面要求注册或验证并确认授权。Codex 和 Antigravity 需填各自的新账号配置。回调后观察登录中心提示和回环服务退出，再手动切回隔离 T3 查看「已认证」。

---

## 六、仓库状态与核对注记

- **分支与提交**：本地 `refactor/zero-dep-login` 与 GitHub `weugit/cloud-acp` 同名分支均在 `51e3c84`，其父提交为原记录的 `bee91a0`。本地和 GitHub 的 `main` 均在 `aad251f`。
- **补测范围**：本轮只更新总结和工作区外的自检留档。现有安装程序改动、路由修复及测试保留在工作树。本轮没有提交、推送、打 tag 或建 PR。
- **【推断】后续正式发布前需注意版本递增**：核对 `package.json`（第 3 行 `"version": "0.1.1"`）、`scripts/package-portable.mjs`（第 99 行校验 `tag === "v" + version`）及 `git show-ref --tags`（`v0.1.1` 已指向历史提交 `11dc57f`），推断后续若要通过 `.github/workflows/release.yml` 正式发版，需先将 `package.json`（及 `package-lock.json`、`registry/cloud-acp.json` 模板版本）递增至新版本号，再打匹配的新 tag，以免与既有 `v0.1.1` 冲突；同理，macOS（x64/arm64）与 Linux ARM64 在 GitHub Actions `portable` matrix 中能否顺利通过 `smoke-portable.mjs`，目前仅基于脚本逻辑与 Linux x64 / Windows x64 实测结果作**【推断】**，尚未在真实 macOS 与 ARM64 硬件上观测。
