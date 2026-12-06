# cloud-acp 五项修复需求

- 基线：`main` @ `11dc57f`（v0.1.1），仓库 `github.com/weugit/cloud-acp`
- 工作分支：`fix/five-issues`（不提交到 main，不打 tag，不发布）
- 验收：`npm test`（`npm run build && node --test dist/tests/*.test.js`）全部通过；每项修复需有对应的测试覆盖。

## 1. Windows 上提示词被 shell 拆开

**问题**：Windows 上提示词被 shell 拆开，含 `&` 或竖线 `|` 的内容被当成命令执行（`src/core/subprocess.ts` 约 232-238 行，使用 `shell: true` 且未转义）。

**要求**：
- 改用标准输入（stdin）或临时文件传递提示词，不再把提示词作为命令行参数经 shell 解析。
- 使用临时文件时，任务结束后（含异常路径）删除临时文件。
- 测试：含 `&`、`|`、`^`、`"`、换行、中文的提示词原样到达子进程，且不会执行任何额外命令。

## 2. Antigravity 适配器的 agy 参数

**问题**：适配器使用 `agy --remote-agent` 与 `-p` 组合，实测报错 `--remote-agent does not support --print yet`；续接会话用了 `--resume`；项目参数用了仓库名（且默认是字面量 "default"）。

**要求**：
- 去掉 `agy --remote-agent` 与 `-p` 的组合。
- 改用 `agy acp` 原生子命令，或 `agy --remote-agent --project <项目ID> -i`。
- `--resume` 改为 `--conversation`。
- 项目参数改用项目 ID，而不是仓库名；未配置项目 ID 时明确报错，不再默认 "default"。
- 测试：断言生成的命令行参数不再同时包含 `--remote-agent` 与 `-p`，续接使用 `--conversation`，项目参数为配置的项目 ID。

## 3. Codex 适配器

**问题**：`codex cloud exec` 的 `--env` 是必填参数，代码却当作可选；提交任务后未等待完成就取 diff / apply。

**要求**：
- 添加 `--env` 必填校验：未配置环境 ID 时在提交前直接报错，给出明确提示。
- 提交任务后轮询任务状态（`codex cloud status <任务ID>`），等待任务完成后再执行 `codex cloud diff` 和 `codex cloud apply`；任务失败或超时要返回明确错误。
- 测试：缺少 `--env` 时报错；任务未完成时不会调用 diff/apply。

## 4. 智能路由（smart-router）

**问题**：任务 ID 串台；失败重试时重复提交任务、重复扣额度。

**要求**：
- 每个任务的 ID 与其所属后端/会话严格绑定，不同后端或并发任务之间的 ID 不得混用或覆盖。
- 失败重试不得重复提交已成功提交的任务：已拿到远端任务 ID 的，重试时只查询/续接该任务，不再新建；仅在确认未提交成功时才重新提交。
- 测试：并发两个任务时 ID 不串台；模拟失败重试时提交只发生一次。

## 5. 回调（webhook）

**问题**：
- 回调地址监听 `127.0.0.1`，云端无法访问；
- 默认未启用（端口 0），与 README 宣传不符；
- 未配置密钥时签名校验直接放行。

**要求**（修复或下线，二选一，并在 PR 说明中写明选择）：
- 修复：允许配置对外可达的监听地址/公网回调 URL；README 与实际默认行为一致；未配置密钥时拒绝所有回调请求（或拒绝启动回调服务），不再放行未签名请求。
- 下线：移除回调功能及相关配置，并同步修改 README，不再宣传该功能。
- 测试：无密钥或签名错误的请求被拒绝；README 描述与默认配置一致。