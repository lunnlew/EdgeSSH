# 会话录制导出 asciicast v2（B4）

N-4 会话录制此前只能在线回放，无法存档或离线回放。本能力补充把已脱敏录制导出为标准 **asciicast v2（`.cast`）** 文件，可交给 asciinema player 等离线工具回放，同时沿用回放接口的账户隔离、CLI 令牌主机范围、MFA step-up 与审计口径。

## 行为

- **接口**：`GET /api/recording/<id>/export`（注册于既有录制路由，`src/worker.ts` 透传）。
  - 鉴权与 `GET /api/recording/<id>` 一致：浏览器会话或 CLI 令牌 `read` 操作；按账户隔离，跨账户、过期、非法 ID 返回 404；CLI 令牌限定主机范围时按录制 `hostId` 过滤，越权返回 403。
  - 启用 TOTP / Passkey（MFA）时要求 step-up，与导出私钥同级；未携带或重复使用 `X-Step-Up-Token` 返回 403（`step_up_required` / `step_up_reused`）。
  - 每次成功导出写 `recording.export` 审计（`target_type = recording`，`target_id = <录制 ID>`，来源 `web` / `access` / `cli:<令牌名>`），不记录导出内容或任何秘密。
- **格式**（`src/accounts/recording-asciicast.ts`）：
  - Header 行：`{"version":2,"width":80,"height":24,"timestamp":<开始时间秒>,"title":"EdgeSSH session recording"}`；不写主机、账号、会话 ID 或环境变量，避免泄露部署与连接信息。录制器不保存 PTY 行列，固定使用 80×24 默认尺寸。
  - 事件行：`[time, "o", data]`，`time` 为相对录制开始的秒（毫秒精度、非负且保证非递减），终端输出（`t`）、stdout（`o`）与 stderr（`e`）统一映射为 `"o"`。N-4 录制不采集输入，因此不产生 `"i"`；asciicast v2 无单独结束或 resize 事件，文件结束即会话结束。
  - 数据使用 `JSON.stringify` 转义引号、反斜杠、控制字符与任意 UTF-8 文本；每条事件为单行合法 JSON，不会因终端转义序列或换行破坏文件结构。
- **流式与边界**：逐分片读取 D1 加密分片（R2 存储路径已停用，录制统一走 D1）、解密并转换事件，单次仅在内存保留一个分片与约 16 KiB 输出批次，不整体展开全部事件；空事件录制输出仅含 header 的合法文件；截断录制导出已保存部分。响应带 `Cache-Control: no-store`、`Content-Type: application/x-asciicast; charset=utf-8`、`Content-Disposition: attachment; filename="edgessh-recording-<id>.cast"`；文件名字符经白名单校验，防头注入与路径穿越。
- **无新增依赖/资源**：不新增 Cron、Durable Object 或 npm 依赖，不改变既有录制写入/加密/保留期逻辑。

## 网页入口

「录制回放」页（`/recordings`）播放器控制栏新增「导出 .cast」按钮：按当前选中录制调用导出接口，浏览器下载 `edgessh-recording-<id>.cast`；状态区沿用现有提示风格显示进度/成功/错误。启用 MFA 时遇到 `step_up_required` 自动弹出既有二次验证对话框，验证后携带单次令牌重试，取消则提示「已取消二次验证」。

## CLI

```sh
edgessh record export RECORDING_ID -o session.cast
edgessh record export RECORDING_ID --output - > session.cast
```

`-o/--output` 必填；写文件时 stdout 输出 `{ ok, file, bytes, filename, contentType }`，`-o -` 输出原始 `.cast`（与 `--json` 互斥）。越权/缺少权限 403 归 `auth`（3），不存在/过期 404 归 `remote`（4）；MFA 下通过 `EDGESSH_STEP_UP_CODE` 自动完成 step-up 并重试一次。详见 `cli/README.md` 与 `docs/usage/agent-cli.md`。

## 权限与安全边界

- 导出内容与在线回放看到的内容相同：只包含 N-4 已尽力脱敏的输出流，不含输入、凭据或 exec stdin/环境变量；脱敏并非安全边界，导出文件离开服务端后请按敏感运维资料保管。
- 导出接口只读，不改变录制状态或过期时间；过期清理仍由现有惰性清理逻辑负责，过期录制返回 404。
- 文件下载响应不缓存（`no-store`），`secureResponse` 附加 `X-Content-Type-Options: nosniff` 等安全头。

## 实现位置

- asciicast v2 序列化：`src/accounts/recording-asciicast.ts`
- 导出路由与有界流：`src/accounts/recording.ts`（`createRecordingAsciicastStream`、`recordingRoute`）
- 审计白名单：`src/shared/audit-actions.ts`、`frontend/src/features/security/audit-format.ts`（`recording.export`）
- 网页：`frontend/src/features/recordings/page.ts`、`frontend/src/features/recordings/export.ts`
- CLI：`cli/lib/record.mjs`、`cli/lib/client.mjs`、`cli/bin.mjs`、`cli/lib/completions.mjs`
- 测试：`tests/recording.test.ts`、`cli/test/record-export.test.mjs`
