# 文档站与自动部署

VitePress 文档源码与 EdgeSSH 应用同仓库，位于 `docs/`，发布到 **GitHub Pages**（项目站点 `https://lunnlew.github.io/EdgeSSH/`）。文档不写入 Worker 的 `dist/`，也不访问 D1 或运行时 Secret。

## 自动部署

`.github/workflows/docs.yml` 在推送到 `main` 且以下路径变更时自动构建并发布：

- `docs/**`
- `package.json`、`package-lock.json`
- `.github/workflows/docs.yml`

也可在 Actions 页面手动触发 `Deploy docs` 工作流（`workflow_dispatch`）。工作流使用 GitHub 官方的 `configure-pages` / `upload-pages-artifact` / `deploy-pages` 动作，无需 Cloudflare API Token，也不需要额外仓库变量；同一并发组内新提交会取消尚未完成的旧文档发布（`cancel-in-progress: true`），并运行 `npm run test:docs` 校验静态产物。

首次启用由 Actions 自动完成：仓库 **Settings → Pages → Build and deployment** 选择 **GitHub Actions** 后，工作流会以 `github-pages` 环境发布。

## 绑定自定义域名（可选）

如需使用 `docs.example.com` 等自定义域名：

1. 在 `docs/CNAME` 写入域名，并在 `docs/.vitepress/config.ts` 把 `base` 与 `siteUrl` 改为根路径与新域名。
2. 在 DNS 添加 `CNAME` 记录指向 `lunnlew.github.io`。
3. 在仓库 **Settings → Pages → Custom domain** 填写同一域名并启用 HTTPS。

不要把文档站域名误填成 SSH 应用的 `CUSTOM_DOMAIN`。

## 维护约定

应用代码与文档均推送 `main`，各自通过对应的 Actions 工作流验证与发布；`Deploy` 工作流忽略 `docs/**`、`**/*.md` 与 `.github/workflows/docs.yml` 的纯文档推送，不会重复部署 Worker。不把 Pages 构建产物或部署凭据提交到仓库。

### 首页与搜索信息

首页 `docs/index.md` 介绍产品用途与功能，部署步骤保留在部署指南中。页面标题与摘要由 frontmatter 设置；`docs/.vitepress/config.ts` 统一生成规范链接、Open Graph / Twitter 分享信息、首页软件结构化数据及站点地图，`docs/public/robots.txt` 声明站点地图入口。

正式域名变更时，同步更新配置中的 `base`、`siteUrl`、`robots.txt` 和 `tests/docs-seo.test.mjs`，避免规范链接仍指向旧站。不要为 Pages 临时预览地址生成另一套规范链接。`npm run test:docs` 会构建并检查实际静态 HTML、站点地图、分享信息及首页站内链接。

## 本地预览

```bash
npm run docs:dev
```

生产构建检查：

```bash
npm run docs:build
npm run docs:preview
```
