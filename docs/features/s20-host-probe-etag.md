# 主机状态批量探测与列表 ETag（S20）

此前首页逐个调用 `GET /api/hosts/:id/status` 刷新在线状态：固定 30 秒 `setInterval` 全量轮询，页面隐藏时仍继续，且不探测当前可见行以外的主机也会被后台请求；主机数量较多时每轮产生 N 次请求（每次都经过 Worker 认证、D1 读取与限流）。同时 `GET /api/hosts` 每次返回完整 JSON，前端反复拉取没有条件请求。

S20 将状态探测改为**可见性驱动的批量探测**，并为 `GET /api/hosts` 增加 **ETag / 304** 条件请求。

## 后端

### `GET /api/hosts` 条件请求

- 响应 `200` 返回强 `ETag`（带引号的 SHA-256 十六进制）与 `Cache-Control: private, no-cache`；ETag 输入包含账户 ID、主机数量与按 `id` 排序的完整响应主机列表，因此：
  - 同一账户同一主机集合稳定复现；
  - 新增、删除、修改、CSV 导入、批量修改/删除以及位置/系统信息等任意响应字段变化都会改变 ETag；
  - 跨账户即使主机内容相同也不会命中（ETag 不跨账户共享）。
- 请求带 `If-None-Match` 时按 RFC 9110 做弱比较，支持 `*`、逗号分隔多值、`W/` 弱标签与可选空白；命中返回 `304 Not Modified`、空 body、相同 `ETag` 与 `Cache-Control: private, no-cache`。未命中或无条件请求返回 `200` + ETag。
- 304 之前仍执行既有列表读取路径（解密一次账户级加密元数据索引、有界位置回填）；仅省略 JSON 正文传输与客户端解析。CLI 与其他 API 客户端可忽略 ETag，行为不变。
- 计算与匹配辅助位于 `src/accounts/host-etag.ts`（`computeHostListEtag` / `ifNoneMatchMatches`）。

### `POST /api/hosts/status` 批量状态探测

- 请求：`{ "ids": ["<uuid>", "..."] }`，请求体仅允许 `ids`；UUID 不区分大小写并自动去重，单次最多 50 个（超限 400，非法 ID/字段 400）；空数组返回 `{ "results": {} }` 且不发起探测。
- 响应：`{ "results": { "<id>": HostStatusResult } }`，与 `GET /api/hosts/:id/status` 的单主机结构相同；`Cache-Control: no-store`。
- 权限：与单主机端点相同的认证与 CLI 令牌 `read` 动作（`manage` 覆盖 `read`）；CLI 令牌配置 `hostIds` 时只探测范围内主机。
- 不泄露存在性：不存在、跨账户、令牌范围外、解密失败或单台探测异常的主机在 `results` 中省略；部分失败不影响其余主机结果。
- 探测复用 `src/backend/host-status.ts` 的 `hostProbeTarget`/`probeHostTarget` 与既有 4 秒单台超时；Worker 内部并行探测并发上限 8（`HOST_STATUS_BATCH_CONCURRENCY`），不读取/发送凭据，不写 D1。
- 限流：`RATE_LIMIT_RULES.hostStatusBatch`（`host-status-batch`，IP + 账号双维度，60 次/分钟），在鉴权/解密/探测前检查；与 `host-write` 独立，避免批量入口变成放大攻击面。定时任务异常汇总按 `RATE_LIMIT_RULES` 全量规则统计计数。

## 前端

- `HostStatusController`（`frontend/src/features/hosts/status.ts`）只探测当前 `#host-list` 视口（含 80px 预取边距）内的行；同一轮可见主机合并为一次批量请求，超过 50 台按 50 分批。
- 单一 ±20% 抖动定时器（基础 30 秒）+ TTL 60 秒复用可见主机结果；批量探测失败时指数退避（上限 5 分钟），成功后恢复基础周期。
- `document.hidden`、离开首页或未认证时暂停轮询并清除定时器；`visibilitychange` 恢复可见时立即刷新一次。在途请求期间的重复刷新被合并，不并发发请求。
- 旧服务端不支持批量端点（404/405）时自动回退单主机探测（串行）；单台失败按缺失结果标记为未知，不影响其他主机。
- `shared/cloud-api.ts` 的 `apiRequest` 支持自定义请求头并识别 304；`listHosts` 在内存缓存列表与 ETag，后续请求携带 `If-None-Match`，304 时复用旧数组不闪屏，200 时更新缓存。
- 批量探测实现位于按需加载的 `frontend/src/shared/host-status-batch.ts` chunk，避免把批处理校验代码带入入口/首页包；`shared/demo-hosts.ts` 在 demo 模式下同样支持批量状态请求。

## 测试

- `tests/host-status-batch-etag.test.ts`：ETag 稳定性、304 匹配/不匹配/多值/`W/`/`*`、增删改/批量/导入后变化、跨账户隔离；批量端点鉴权、CLI `read` 动作与主机范围、上限/空数组/非法输入、跨账户省略、部分失败、并发上限。
- `tests/rate-limit.test.ts`：批量端点映射到独立规则、账号 + IP 限流 429/Retry-After/窗口重置，且不占用 `host-write` 额度。
- `tests/cloud-api-conditional.test.ts`：`listHosts` ETag 与 304 复用、`apiRequest` 自定义头/304、`probeHostStatusBatch` 去重与结果校验。
- `tests/host-status-controller.test.ts`：批量聚合与 >50 分批、可见性暂停/恢复、单一抖动定时器、失败退避、旧服务端回退、缺失结果与清理。
