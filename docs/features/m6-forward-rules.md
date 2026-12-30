# 端口转发规则统一与自检（M-6）

云端转发规则（网页保存，加密存 D1，按账户隔离，上限 200 条）与 CLI 本地 forward profile 此前互不相通：网页只能打开 `http://127.0.0.1:端口` 预览，CLI `forward` 仅把 profile 存在本机配置文件里，自检结果也不回传。本能力把两侧拉通，并补上端口可达性自检与活跃隧道状态展示。

## 云端规则 ⇄ CLI 交换文件

新增一个版本化的交换格式 `edgessh-forward-rules`（v1），供 CLI 导入/导出云端规则：

- **`edgessh forward export <file>`**：从云端拉取规则（`GET /api/forward-rules`），逐条校验后写入交换文件；`<file>` 为 `-` 时写到标准输出。每条规则附带可读的 `host`（主机名，回退到 hostId）与 `updatedAt`，保留 `name`、`hostId`、`port`、`mode` 字段。
- **`edgessh forward import <file>`**：读取并严格校验交换文件（`format`/`version` 必须匹配、规则数 1..200、名称/端口/主机/方式合法），调用 `POST /api/forward-rules/import` 批量创建；按条目回执结果，任一条失败时退出码 4。

校验在 CLI 侧与服务端各做一遍：CLI 先校验文件，服务端 `POST /api/forward-rules/import` 再逐条校验主机归属与总量上限，任何非法条目都不会写入（单条失败不影响其它条目）。导入只写云端规则，不触碰本机 `config.forwards`。

## 批量导入接口

`POST /api/forward-rules/import` 接收 `{ rules: [{ name, hostId, port, mode }] }`：

- 逐条复用既有 `validateForwardRule`（名称 ≤80、hostId 必须 UUID、端口 1..65535 整数、方式 trusted/isolated），任一条非法整体返回 400。
- 逐条校验主机属于当前账户；不存在的引用记为该条失败，不写数据。
- 遵守 200 条上限：只写入剩余配额内的条目，超出部分单独回执 `最多保存 200 条转发规则。`。
- 每条仍用 `encryptHost` 加密落库（AAD 绑定账户与 `forward-rule:<id>`），响应 `{ imported, results }`。

SSRF 边界不变：导入只写加密规则，服务端不发起任何网络请求；`hostId` 必须是已保存主机，不接收任意目标地址。

## 网页自检与活跃隧道

- 每条规则卡片新增「自检」按钮：复用既有 forward 模式 SSH 会话，通过 `forward_open` 打开 `127.0.0.1:端口` 的 direct-tcpip 通道（与真实预览完全同一条路径），收到 `forward_open_ok` 即可达，`forward_open_error`/`forward_error`/超时/断连即失败并显示原因。**不**做服务器端探测，也不扫描任何内网地址。
- 首次连接需核对主机指纹：未受信任时自检提示先正常连接一次。
- 自检结果记录在规则卡片上（自检通过 / 自检失败 + 原因），规则编辑、删除或重新加载会清掉旧结果。
- 列表顶部显示当前活跃隧道（`127.0.0.1:端口 · 方式 · 到期时间`），对应规则卡片标「活跃隧道」徽标。

## 实现位置

- 云端规则与批量导入：`src/accounts/forward-rules.ts`
- CLI 导入/导出与校验：`cli/lib/forward.mjs`、`cli/bin.mjs`
- 前端自检与状态：`frontend/src/features/forward/rules-state.ts`、`rules-controller.ts`、`page.ts`、`view.ts`
- 测试：`tests/forward-rules.test.ts`、`tests/forward-rules-state.test.ts`、`cli/test/forward-rules-sync.test.mjs`
