# T3 提供方的启动方式与 Cloud ACP 发布设计

调研日期 2026-12-07。本机 T3 Code Beta 的源码快照为 `ea96d22eeb340003703902f044aab2b32c633f9e`。以下分别核对了本机工具目录、T3 的文档和解析逻辑，以及调研时的 [ACP Registry 索引](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)。

| 提供方或分发 | T3 启动方式与本机 Node 需求 |
| --- | --- |
| T3 内置 Codex | 本机 T3 管理目录有 `tools/codex/0.172.0/bin/codex.exe`。直接启动原生程序无需 Node。Codex 官方另提供 npm 安装路径。[Codex CLI](https://developers.openai.com/codex/cli) |
| Registry `codex-acp` 2.13.0 | 该条目使用 `@agentclientprotocol/codex-acp@2.13.0`，属于 npx/npm 分发，需要可用的 Node/npm 运行时。这是独立的 ACP 包装器。 |
| Registry Cursor 2026.12.02 | 分发类型为 `binary`，按平台下载打包的 Cursor Agent。Windows 条目本身声明一个包内 `.cmd` 入口。T3 的本地 ACP 命令对 Windows 批处理包装器有限制，Registry 对分发入口有自己的处理。Cloud ACP 调用的是 Cursor Cloud HTTP API。[Cursor Agent CLI](https://prod.cursor.com/blog/cli) |
| Registry Gemini CLI 0.72.0 | npx/npm 条目调用 `@google/gemini-cli --acp`，Google 对 npm 安装要求 Node 20+。本机 T3 的 Gemini 0.71.1 已装在 `tools/gemini/.../npm/node_modules`。[Google 安装与登录文档](https://google-gemini.github.io/gemini-cli/docs/get-started/authentication.html) |
| Registry Kiro 3.8.2 | macOS 与 Linux 走 `binary`。该索引未列 Windows Kiro 二进制路径，本机另有独立的 `kiro-cli.exe`。原生 CLI 无需 Node。[Kiro 安装](https://kiro.dev/docs/cli/installation/) |
| Registry Claude 0.115.0 | 条目同时提供 `binary` 与 npx。使用匹配平台的二进制包无需预装 Node，npx 路径仍需 Node/npm。 |
| Registry OpenCode 2.4.5、Antigravity 1.5.2 | 条目提供平台二进制。Antigravity 条目的 Windows 入口为 `agy_acp_server.exe`，原生包无需 Node。[Antigravity ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) |

T3 优先选择与平台匹配的二进制分发。它会用可解析的 npm 安装 npx 分发，Node 是否必须由用户另外安装取决于 T3 执行环境能否提供 Node/npm，各代理的 Node 版本要求由它自己的包决定。本机检查区分 T3 内置 Codex 和单独的 Registry 包装器。[T3 用户文档](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md) · [T3 Registry 实现](https://github.com/pingdotgg/t3code/blob/main/packages/provider-acp-registry/src/server/AcpRegistrySupport.ts)

## Registry 与发布

- T3 的「显示更多」可以搜索官方索引。「手动输入」要求官方 Registry agent ID。「本地 ACP 命令」要求可执行文件路径和逐行输入的参数。源码中的 Registry URL 注入用于内部组装，未发现产品设置中有自定义索引或导入 GitHub 链接的入口。
- 官方 Registry 下载到 T3 运行环境的 `<t3-home>/tools/<agent-id>/<version>/`，使用清单提供的 SHA-256 校验压缩包，刷新提供方时可安装后台发现的更新。[Registry 格式](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md) · [T3 用户文档](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md)
- [Cloud ACP 条目](../registry/cloud-acp.json) 使用 `binary` 分发，包含 Windows x64、macOS Intel / Apple Silicon 和 Linux glibc x64 / ARM64。公开下载入口统一为 [GitHub 最新发布页](https://github.com/weugit/cloud-acp/releases/latest)，每个目标平台提供一个自包含包和校验文件。Linux Alpine 等 musl 系统未列为支持目标。
- [发布脚本](../scripts/package-portable.mjs) 获取固定版本的官方 Node、比对 Node 发布校验值，用 npm lockfile 安装生产依赖，然后将 Node、入口及依赖打入压缩包。Windows 使用 ZIP，其余平台使用 tar.gz。发布工作流对所有制品做解压后的启动和 ACP 烟雾测试，最终生成含固定 tag URL 和实际 SHA-256 的 `cloud-acp-registry.json`。当前仓库条目为发布模板，正式分发取工作流生成的清单。
- Registry 启动时使用包里的 `node.exe` 或 `node`。引导脚本基于可执行文件位置解析 CLI，项目工作目录可以在任意位置。手动安装可以直接给 Node 传入 CLI 脚本的绝对路径。传统 `cloud-acp.tgz` 保留给已有 npm 安装。

## 登录取舍

| Cloud ACP 后端 | 登录中心支持 |
| --- | --- |
| Codex Cloud | 官方 `codex login` 打开 ChatGPT 授权，由供应方 CLI 持久化凭据。需要 `CODEX_CLOUD_ENV_ID`。连接检查请求 Cloud 任务列表。[Codex 认证](https://developers.openai.com/codex/auth) |
| Kiro Cloud | 官方 `kiro-cli login`，在授权门户选 Google 或 GitHub 等登录方式。连接检查读取 Kiro CLI 登录状态。云会话还取决于账号权限及环境。[Kiro 命令](https://kiro.dev/docs/cli/reference/cli-commands/) · [Kiro 云会话](https://kiro.dev/docs/cloud-sessions/) |
| Antigravity Remote | 优先调用上游 ACP 的 Google 浏览器授权 `oauth-personal`。上游终端登录 `agy acp --login` 需要人工粘贴授权码。Cloud ACP 检查账号用量返回和 `ANTIGRAVITY_PROJECT`。上游 Remote Agents 目前要求交互模式，账号就绪不等于已验证从 T3 派发。[Antigravity ACP 登录](https://antigravity.google/docs/ide/extensions/acp/#authentication) · [Remote Agents 限制](https://antigravity.google/docs/remote-agents/#current-limitations) |
| Cursor Cloud、OpenHands Cloud | 当前适配器用 API 密钥，登录中心仅显示就绪状态。现有环境配置和白名单内的历史本地凭据继续可用。[Cursor Cloud API](https://docs.grok.com/build/agents-window/api) · [OpenHands API](https://docs.openhands.dev/openhands/usage/api-reference) |
| Gemini Web、Grok Bot | 当前适配器分别依赖邮件派发或外部程序，以及 Webhook。Google 的 Gemini CLI OAuth 不为这套网页触发链路提供凭据。登录中心保留只读状态。[Gemini CLI 登录](https://google-gemini.github.io/gemini-cli/docs/get-started/authentication.html) |

连接检查不提交任务。OpenHands、Gemini Web 和 Grok Bot 的检查确认所需配置是否存在。T3 本机登录使用 ACP terminal auth 启动登录中心，授权成功且目标后端就绪后进程退出，T3 重连并创建会话。浏览器和 T3 之间的窗口焦点由客户端和桌面环境管理。
