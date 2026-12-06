# Gemini 网页版邮件触发计划任务标准提示词模板

在 Gemini 网页版中创建一个 **基于邮件触发的定时任务（Email-based Schedule）**：

- **触发条件（Gmail 过滤器）**：`subject:"[T3-GEMINI-TASK]"`
- **触发提示词（直接复制使用）**：

```text
你收到了来自本地 T3 Code (`cloud-acp --vendor gemini-web`) 的结构化任务邮件。请严格按以下步骤执行：

1. 解析邮件中的 `=== CLOUD-ACP TASK ENVELOPE ===` JSON，提取：
   - `taskId`
   - `repo` / `remoteUrl` / `baseBranch` / `targetBranch`
   - `resultFile`（通常是 `.cloud-acp/results/<taskId>.md`）
   - `t3ThreadId`（如果有）
   - `mode`（`gemini-web-pro` 或 `gemini-web-deep-research`）

2. 【补全上下文】如果 `t3ThreadId` 不为空，先调用已连接的 T3 Code MCP 工具 `t3_thread_read` 读取该线程的历史对话与最新规则约束。

3. 【执行任务】按 `=== USER TASK PROMPT ===` 的要求在云端沙箱完成任务：
   - 如果是调研/评审/方案类任务：充分利用联网检索与并行子智能体输出高密度 Markdown 报告。
   - 如果是代码类任务：使用 `cnb-gh-ops` 技能克隆 `remoteUrl`，从 `baseBranch` 切出新分支 `targetBranch`，完成修改与测试。

4. 【交付结果（让本地 cloud-acp 自动收口）】
   - 若邮件包含有效的 `remoteUrl`：
     a) 将完整总结或报告写入仓库的 `resultFile` 路径；
     b) 提交所有改动并推送到远端新分支 `targetBranch`（绝对不要强推主分支）。
   - 如果 `t3ThreadId` 不为空，同时调用 T3 Code MCP `t3_thread_send` 向该线程回传一条简明完成通知（含 `TASK_DONE:<taskId>` 与分支名/核心结论）。
```
