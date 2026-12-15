# cloud-acp 安装助手（Windows，Go + Wails v2）

一个绿色 exe：检测 T3 / Node / 网络 → 解压便携包到 `%LOCALAPPDATA%\cloud-acp` → 登录 → 可选“注册到 T3”。

## 构建与测试

```bash
npm run build:installer      # go test + wails build（windows/amd64, CGO_ENABLED=0）+ UPX 副本 → tmp/installer/
npm run test:installer       # 只跑 Go 单元测试
PLAYWRIGHT_DIR=<装了 playwright 的目录> SHOTS=<截图目录> node installer/uitest/ui-flow.mjs   # 前端流程（模拟后端）
cloud-acp-setup.exe --selftest --t3-home <沙箱目录> --out report.json                         # Windows 无界面自检
```

`--selftest` 只在 `--t3-home` 指向的沙箱里写文件，指向真实的 `%USERPROFILE%\.t3` 或当前 `T3CODE_HOME` 时直接拒绝。

## 行为

- **T3 检测**：`T3CODE_HOME`，否则 `%USERPROFILE%\.t3`；必须存在 `userdata\settings.json`。设置了 `T3CODE_HOME` 但找不到文件时不回退；T3 检测失败时立即停在第一步，不再阻塞于后续网络探测。
- **注册到 T3**（默认不勾）：先备份为 `settings.json.bak-cloud-acp-<时间>`，只改 `providerInstances.acpRegistry_cloud_acp_local` 这一段字节，其余内容（注释、尾逗号、CRLF、BOM、其他提供方）原样保留；写同目录临时文件 → 重新解析并校验“只有这一条变了” → 改名覆盖（Windows 含短重试避免与文件监视器短暂冲突）。仅在需要 `ELECTRON_RUN_AS_NODE=1` 时写入 `environment` 字段。同 id 已存在且内容不同会先展示并要求确认。文件解析失败时拒绝写入、不动原文件。
- **卸载**：只删本程序那一条（同样备份 + 原子替换）；可选删除带 `.cloud-acp-install.json` 标记的安装目录（删除前自动停止本程序拉起的登录中心进程，避免 Windows 占用 `node.exe`）。不碰 T3 的 `secrets`。
- **commandPath 选择顺序**：
  1. T3 安装目录里的独立 `node.exe`（T3 0.1.14 / Beta 目录实测无此文件）；
  2. 便携包里的 `node.exe`（官方 Node 22 LTS，SHA-256 校验，路径独立于 T3 升级改名且无需 Electron 环境变量，已在隔离 T3 实例热重载实测可用）；
  3. T3 自身的 Electron 程序（优先 `T3 Code.exe`，其次 `T3 Code (Beta).exe`）+ 环境变量 `ELECTRON_RUN_AS_NODE=1`（与 T3 里 DeepSeek Harness、WorkBuddy 及 `t3.cmd` 相同，当前内嵌 Node 24.22.1）；
  4. PATH 上的 node。
- **登录**：
  - cloud-acp 的 CLI 登录白名单（`kiro-cloud`、`antigravity-cloud`、`codex-cloud`）：启动 `node dist\src\cli.js setup --vendor <id>` 并追踪子进程生命周期（重开、卸载或关闭窗口时自动回收），由 cloud-acp 登录中心调用各后端官方 CLI 的浏览器授权；界面提供“检测登录状态”按钮实时调用 `doctor`。令牌由这些 CLI 自己保存。
  - 通用 OAuth（`github`、`google`）：系统浏览器 + `127.0.0.1` 随机端口回调（优雅关闭确保浏览器完整收到成功页），state 常量时间比较 + PKCE S256，令牌用 DPAPI（当前用户）加密后写入 `<CLOUD_ACP_HOME 或 ~/.cloud-acp>\secrets\oauth-<id>-*.bin`。需设置 `CLOUD_ACP_OAUTH_<ID>_CLIENT_ID`（可选 `_CLIENT_SECRET`、`_AUTH_URL`、`_TOKEN_URL`）后才可用。cloud-acp 的 Node 运行时目前还读不了这些 DPAPI 文件。
- **更新**：查 `https://api.github.com/repos/weugit/cloud-acp/releases/latest`，比较版本，下载 `cloud-acp-windows-x86_64.zip` 并用同名 `.sha256` 校验后替换安装目录；无正式发布版本或缺少 Windows 便携包时给出友好中文提示并提供 Releases 链接。离线时可把该 zip 放在 exe 旁边（或通过 `CLOUD_ACP_LOCAL_ZIP` 指定，若同目录存在 `.sha256` 也会一并校验）。
