# T3 Code (Windows) 最简接入指南

## 方式 A：一条 GitHub 链接免下载直接添加（推荐）

打开 **T3 Code → Settings → Providers → Add provider → Show more → Local ACP command**：

| Display Name | Executable | Arguments（每行填一条） | 登录方式 |
| :--- | :--- | :--- | :--- |
| **Smart Cloud Router** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`smart-router` | 点提供方卡片 **Sign in** → 浏览器自动打开登录页 |
| **Gemini Web** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`gemini-web` | 点 **Sign in** 填 Gmail 与 16 位应用专用密码（一次保存全局通用） |
| **Cursor Cloud** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`cursor-cloud` | 点 **Sign in** 跳转 Cursor 后台粘贴 Key |
| **Codex Cloud** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`codex-cloud` | 点 **Sign in** → 一键跳转浏览器 OAuth 登录 |
| **Kiro Cloud** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`kiro-cloud` | 点 **Sign in** → 一键跳转浏览器 OAuth 登录 |
| **Antigravity Remote** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`antigravity-cloud` | 点 **Sign in** → 一键跳转浏览器 OAuth 登录 |
| **OpenHands Cloud** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`openhands-cloud` | 点 **Sign in** 跳转 `app.all-hands.dev` 粘贴 Key |
| **Grok Bot** | `npx` | `-y`<br>`https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz`<br>`--vendor`<br>`grok-bot` | 点 **Sign in** 填 Grok Bot Webhook URL，需要接收回调时参照 [README 的回调配置](../README.md#可选的-webhook-回调) |

## 方式 B：一行命令全局安装（启动秒开）

PowerShell 运行：
```powershell
irm https://raw.githubusercontent.com/weugit/cloud-acp/main/install.ps1 | iex
```
然后上面表格里把 `Executable` 改成 `cloud-acp`，`Arguments` 只需要两行：`--vendor` 和对应厂商名（如 `smart-router`）。以后升级只需在终端运行 `cloud-acp upgrade`。
