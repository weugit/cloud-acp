# 在 T3 Code 安装 Cloud ACP

1. 下载与你的 **T3 运行环境**匹配的压缩包，解压到固定目录。Windows x64 使用 ZIP，macOS 和 Linux 选择对应架构的 `.tar.gz`。同名 `.sha256` 文件可核对下载结果。运行便携包无需另外安装 Node.js 或 npm。[Windows x64 直链](https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp-windows-x86_64.zip) · [GitHub 最新发布页](https://github.com/weugit/cloud-acp/releases/latest)
2. T3 打开「设置 → 智能体提供方 → 添加提供方 → 显示更多 → 本地 ACP 命令」。Windows 示例解压目录是 `C:\Tools\Cloud ACP`。将下面的路径替换为你的实际路径，逐行添加参数，路径含空格时直接填写。

   **可执行文件**

   ```text
   C:\Tools\Cloud ACP\node.exe
   ```

   **参数**

   ```text
   C:\Tools\Cloud ACP\dist\src\cli.js
   --vendor
   smart-router
   ```

   macOS / Linux 用解压目录里的 `node`，第一个参数填 `dist/src/cli.js` 的绝对路径。点击「下一步」，填写标签 `cloud-acp`，再点「添加实例」。要直连某个后端，将最后一行改为 `kiro-cloud`、`codex-cloud` 或其他 [后端 ID](../README.md#三9-个可用提供方--vendor-参数)。
3. 在实例卡片点击「登录」。登录中心会用后端 CLI 启动浏览器授权。完成授权并通过就绪检查后，切换回 T3，新建「无项目」会话，选择刚添加的实例并发送「只回复：安装成功」。如果还没有安装选中的后端 CLI，先安装该 CLI。Codex Cloud 需要 `CODEX_CLOUD_ENV_ID`，Antigravity Remote 需要 `ANTIGRAVITY_PROJECT`，可在提供方环境里设置。Kiro Cloud 接收有 Git 仓库的项目任务时，需要先在 Kiro 连接代码托管账号。登录中心的「测试连接」会列出已就绪的后端。可单独添加 `mock` 实例，用本地模拟回复检验 ACP 链路。

T3 当前可搜索官方 ACP Registry，也可启动本地命令。GitHub 网址用于下载压缩包。等对应 Registry 条目正式收录后，才可在搜索框输入 `Cloud ACP` 由 T3 下载。更新便携版时，将新版解压到新目录，再更新 T3 里的可执行文件及脚本路径。
