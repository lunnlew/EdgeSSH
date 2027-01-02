# 网页批量执行与 Runbook 控制台（M-1）

首页侧边栏「批量执行」进入 `/batch`。该页面按需动态加载（不加入首页空闲预加载列表），因此不会增加首屏入口包体积。后端复用既有批量能力 `POST /api/batch/exec` 与 `GET /api/runbooks`。

## 选择目标与执行来源

- **目标主机**：从已保存主机中勾选 1–20 台，支持按名称、地址、分组或用户名搜索；「全选」只作用于当前筛选结果并最多选到 20 台。
- **内联命令**：填写命令，支持 `{{param}}` 占位符；命令上限 4096 字节。
- **已保存 Runbook**：从 `/api/runbooks` 选择，页面解析 YAML/JSON 中的 `params` 定义与未声明的 `{{param}}` 占位符，自动生成参数输入框（`default` 预填，`required` 必填）。执行时只提交 `runbookId` 与参数，不把模板内容发给 Worker。

## 执行选项

| 选项 | 范围 | 默认值 |
| --- | --- | --- |
| 并发数 | 1–5 台 | 4 |
| 总超时 | 1–600 秒 | 120 秒 |
| 单命令超时 | 1–300 秒 | 30 秒 |
| 输出上限 | 1–256 KiB（按单主机） | 64 KiB |

表单关闭浏览器原生校验，统一由 `buildBatchPayload` 校验并给出中文错误提示；非法主机数、并发数、超时、必填参数或空命令都会在提交前被拦截，不发出请求。

## 危险命令安全边界

危险命令检测复用 Worker 的 `detectDangerousCommand`（`rm -rf`、`dd`、`shutdown`/`reboot`/`poweroff`/`halt`、`mkfs`、`wipefs`/`shred`、文件输出重定向等），输入时即显示警告；提交时前端先做预检，**在调用 API 之前**完成二次确认：

- **已启用 TOTP / Passkey**：先弹出 step-up 二次验证对话框（动态验证码、Passkey 或恢复码）。取消则显示「已取消二次验证（step-up 中断）」，不发出批量请求；通过后携带 `X-Step-Up-Token` 仅提交一次。
- **未启用任何 MFA（TOTP 且未注册 Passkey）**：先弹出「危险命令确认」对话框，必须勾选确认后才会以 `confirmDangerous: true` 提交；取消不执行。
- **后端兜底**：即使模板参数展开后才命中危险命令模式，Worker 仍会拒绝并要求 step-up 或显式确认，前端在收到 403 时继续走同一套确认流程。

## 结果与告警

- 按主机展示状态（成功 / 失败 / 超时）、退出码、耗时、stdout/stderr、错误信息，以及可展开的步骤详情（含并行步骤）与按条件跳过的步骤。
- 批次级告警明确提示：批次总超时、部分主机失败、输出达到上限被截断（并标出截断主机数）、条件跳过步骤数。单主机卡片同时显示「输出已截断」徽标与超时说明。
- 「导出 CSV」输出带 BOM 的 UTF-8 CSV（含 jobId、主机、状态、退出码、耗时、超时/截断标记、跳过数、stdout、stderr、error）；「导出 JSON」包含导出时间、请求摘要与完整结果树。截断后的输出导出时仅为保留部分。

## 审计

每次批量执行会关联展示本次 `jobId` 及各主机对应的审计记录：`batch.exec`（批次）、`batch.exec.host_ok` / `batch.exec.host_failed`（每台主机）与 `dangerous_command`（危险命令确认）。审计面板默认收起，可展开查看动作、目标与时间。批量审计条目与单条审计共用同一账号防篡改哈希链（`seq`/`prev_hash`/`hash`），经 `AUDIT_CHAIN` DO 原子批量追加并可由 `edgessh audit verify` 或 `GET /api/audit/verify` 校验；迁移前的 legacy 审计行无法回填，校验会明确报告 `legacy_rows:<n>` 并失败/告警。超出保留窗口的审计行按 `AUDIT_LIMIT` 窗口裁剪（R2 自动归档已停用；详见 [审计日志自动归档与跨归档哈希链（已停用）](/features/c2-audit-archive)）。
