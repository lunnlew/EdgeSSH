# 认识 EdgeSSH

EdgeSSH 是运行在 Cloudflare Workers 上的个人 SSH 工作台。部署完成后，你可以从浏览器管理主机、打开交互终端、使用 SFTP 管理文件，并查看远端进程与系统资源。

## 它解决什么问题

传统 WebSSH 通常还要维护一台中转服务器。EdgeSSH 把前端静态资源、身份校验、主机资料和 SSH 客户端放在 Cloudflare 边缘运行：

```text
浏览器
  ├─ 主机总览与地球视图
  ├─ xterm.js 交互终端
  ├─ SFTP 文件管理
  └─ 进程与系统信息
        │ HTTPS / WebSocket
        ▼
所选登录方式 → Worker → Durable Object → TCP Socket → SSH 服务器
                         │
                         └─ D1：单管理员的加密主机资料
```

浏览器不会直接连接 SSH 服务器。每个连接会话由 Durable Object 隔离，Worker 通过 Cloudflare TCP Sockets 连接目标的公网 SSH 端口。已保存主机的会话可按主机位置或手动选择的「会话机房」在首次创建 Durable Object 时传入 `locationHint`，让执行 SSH TCP 连接的实例尽量靠近目标主机。

## 主要能力

| 能力 | 说明 |
| --- | --- |
| 主机管理 | 保存地址、端口、用户名、分组和认证信息；支持搜索、编辑与删除；在新标签页打开独立会话；浏览器本地收藏、最近连接与 `Ctrl/Cmd+K` 命令面板；浏览器本地解析 `~/.ssh/config` 预填新增主机；网页端与 CLI 均支持本地加密备份/恢复 |
| 备份恢复 | 网页端「备份 / 恢复」与 CLI `export/import` 格式互通，全量导出主机/凭据/跳板凭据/密钥链私钥并本地 scrypt+AES-256-GCM 加密；恢复时重映射密钥链引用，网页端「仅校验」与 CLI `--dry-run` 可先校验 |
| 安全与审计 | 可选 TOTP 二次验证保护敏感操作（5 分钟内存令牌、5 次错误锁定 5 分钟）；每账号最近 200 条审计日志仅记录操作/目标/时间，不含凭据或命令 |
| SSH 认证 | 密码、keyboard-interactive MFA、OpenSSH/PEM/PKCS#8 私钥、用户证书与主机 CA 证书；CLI `--agent` 可使用本机 SSH agent 公钥认证 |
| 地球视图 | 根据公网 IP 显示主机位置；位置不代表在线状态，圆点颜色跟随端口探测状态 |
| 在线状态 | 主机列表与地球对已保存主机做短时 TCP 端口探测；ProxyJump 仅显示第一跳入口是否可达，Mesh 经 VPC 绑定探测；可选浏览器本地离线/恢复通知，复用现有按需探测，无后台定时任务 |
| 浏览器终端 | 交互式 Shell、窗口尺寸同步、全屏、会话日志、多种终端编码、本地搜索与可调字号（浏览器本地偏好） |
| SFTP | 浏览、筛选与本地排序目录（名称/大小/类型/修改时间，偏好仅存浏览器）、上传/下载（连接中断后自动续传与重试）、网页递归上传/下载目录（上传目录/下载为 ZIP）、新建目录（网页支持多级路径）、重命名、删除空目录与递归删除、网页文件管理器修改权限 |
| 进程面板 | 查看 CPU、负载、内存、Swap 与进程列表 |
| 端口转发 | 网页提供 HTTP 端口转发的 Trusted / Isolated 预览 |
| 系统识别 | 通过 SSH 探测操作系统、版本与架构 |
| PWA 离线外壳 | 可安装到桌面 / 主屏；Service Worker 仅缓存同源静态界面外壳，离线时显示离线提示，不缓存 API、认证、SSH/SFTP 或云端数据，新版本由用户点击后切换 |

## 凭据怎样保存

主机资料通过 AES-256-GCM 加密后写入 D1。密文绑定固定管理员 ID 与记录 ID，切换 Access/GitHub 不改变归属；列表接口不会返回密码或私钥，建立连接时才解密。

::: warning 这不是端到端加密
Worker 是实际的 SSH 客户端，会在会话内处理明文凭据。只把 EdgeSSH 部署到你信任的 Cloudflare 账户，并为 SSH 使用最小权限账号或密钥。
:::

## 推荐阅读顺序

1. 阅读[部署前准备](/guide/requirements)，确认账户、域名和目标服务器都满足条件。
2. 按[GitHub Actions 完整部署流程](/deploy/actions)完成首次发布。
3. 按[部署后验收](/deploy/verification)检查 Access、主机 API 和真实 SSH 连接。
4. 使用前阅读[支持范围与限制](/reference/limits)，避免把未支持的认证方式当作配置问题。
