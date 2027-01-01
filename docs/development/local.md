# 本地开发

本地开发需要 Node.js 22.12.0 或更高版本，以及 npm。

## 安装依赖

```bash
git clone https://github.com/lunnlew/EdgeSSH.git
cd EdgeSSH
npm ci
```

## 准备本地变量

```bash
cp .env.example .dev.vars
```

在 `.dev.vars` 中按所选模式填写参数：设置 `AUTH_PROVIDER`、`APP_ORIGIN` 与 `ENCRYPTION_KEY`（32 字节 Base64）；Cloudflare 模式填写 `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`，GitHub 模式填写 `GH_CLIENT_ID`、`GH_CLIENT_SECRET`、`GH_ADMIN`（已有 D1 工作区状态时也可用 `GH_ADMIN_ID`）。工作区资料归属保存在 D1 `workspace_state`，不再手填 `ADMIN_ACCOUNT_ID`。可选配置包括 `CONNECT_TIMEOUT_MS`、多密钥/轮换用的 `ENCRYPTION_KEYS`（第一项为写密钥）、本地 Mesh 自动创建所需的 `MESH_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。使用真实认证，不提供匿名绕过；GitHub 回调与 Cookie 调试建议使用可信 HTTPS 开发入口。

初始化本地 D1：

```bash
npx wrangler d1 migrations apply DB --local
```

## 启动 Worker

```bash
npm run dev
```

Wrangler 会按 `wrangler.toml` 构建前端并启动本地 Worker。

需要前端热更新时，在另一个终端运行：

```bash
npm run dev:web
```

Vite 默认位于 `http://localhost:5173`，并把 `/api`（含 WebSocket）、`/auth` 与 `/_forward` 代理到本地 Worker 的 `8787` 端口。

## 启动文档站

```bash
npm run docs:dev
```

文档源码与构建依赖均位于 `main`，推送后由 GitHub Actions 自动发布到 GitHub Pages。文档站不需要 D1、Access 或 SSH 目标。

## 检查命令

| 命令 | 用途 |
| --- | --- |
| `npm run typecheck` | 检查 Worker 与前端类型 |
| `npm run check:migrations` | 校验迁移文件名格式与编号唯一（已包含在 `npm run lint` 中） |
| `npm test` | 运行 Node 测试 |
| `npm run build:web` | 构建 EdgeSSH 前端 |
| `npm run docs:build` | 构建 VitePress 文档 |
| `npm run test:docs` | 构建文档并校验静态 HTML、站点地图与分享信息 |
| `npm run test:cli` | 运行 CLI 单元测试（需先 `npm --prefix cli ci`） |
| `npm run bench:crypto` | 运行纯 TS / WebCrypto 加密 CPU 基准（见[加密 CPU 实测与优化](/development/crypto-cpu)） |
| `npm run test:cli:ssh` | 使用已授权真实 SSH 主机运行 CLI 集成测试 |
| `npm run test:proxy:jump` | 使用已授权跳板机/目标运行 ProxyJump 集成测试 |
| `npm run deploy:validate` | 校验部署配置 |
| `npm run check` | 应用类型、单测与 Wrangler dry-run（不含文档构建） |

涉及连接、SFTP 或进程面板的改动，最终仍要使用真实且已授权的 SSH 目标验收。
