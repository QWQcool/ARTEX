# ArtexFleet — ARTEX 分布式批量部署与集群管理控制台

`ArtexFleet` 是独立于 ARTEX 主代码的控制面 Web GUI（位于 `fleet/` 目录，零侵入上游文件，方便后续 `git merge upstream/main`）。

## 核心能力

- **安全资产与加密凭据库**：使用 Node 24 内置 `node:sqlite` + 本地 `AES-256-GCM` 加密存储服务器 SSH 账密/私钥、sudo 密码、PostgreSQL 密码、Runner Token 与 ARTEX 管理员密码。
- **批量导入 & 环境预检**：支持 `host:port:user:pass[:name[:tags]]` 和 CSV 批量粘贴解析，一键并发探测 OS、架构、磁盘、SELinux、Docker / Compose v2 / Buildx。
- **双模式批量部署**：
  - **预构建镜像模式（推荐）**：直接拉取 4 个镜像（`artex`、`artex-runner`、`artex-worker`、`artex-egress-proxy`）+ PostgreSQL，自动生成严格 LF 换行的 `.env`，等待 `/api/health` 并自动抓取 `Setup token` 完成 `/api/auth/init` 密码初始化。
  - **GitHub 源码构建模式**：远程克隆或更新你的 Fork 仓库并现场编译 4 个镜像。
- **内置 SSH 隧道（零公网暴露）**：目标服务器保持 `127.0.0.1:8787` 绑定，点击「打开控制台」自动建立本地随机端口 SSH 转发。
- **批量运维 & 完整备份**：批量启停/重启/滚动升级/卸载、LLM 模板集中下发、SFTP 批量同步 `skills/`、完整备份（含 `pg_dump`、`data/` 及 `keys/secret.key`）。
- **分布式渗透指挥中心（Phase 3）**：
  - **批量任务分发**：支持域名/URL/IP/CIDR 清单导入，按负载均衡、轮询、标签路由或全量广播分配到多台节点并发开扫，并自动设置合法 Task Scope；支持全集群任务批量暂停与恢复。
  - **跨节点审批统一收件箱**：自动汇聚所有节点的待人工审批拦截请求（`/api/intercept/pending`），支持单条或跨节点批量批准/拒绝，并可配置新拦截 Webhook 推送。
  - **Token 消耗与 LLM 熔断监控**：聚合各节点 30 日 Token 与费用统计、查看 Failover 熔断器状态，支持一键全集群重置熔断器。
  - **后台定时自动同步 & 去重报告**：可配置的后台轮询采集器，跨节点去重漏洞汇总、在线查看完整请求/响应证据，并支持导出 Markdown / HTML / JSON / CSV 报告。

---

## 1. 个人电脑本地运行（Windows / macOS / Linux）

前置要求：**Node.js >= 24**（内置 `node:sqlite`，无需任何 C++ 编译环境）。

```bash
cd fleet
npm install
npm --prefix web install
npm run build
npm start
```

启动后浏览器打开：**http://127.0.0.1:9090**。

---

## 2. 部署到主控服务器（Docker）

如果你想把管理面板部署在一台常驻中控服务器上（建议设置 `FLEET_ADMIN_PASSWORD` 开启面板密码保护）：

```bash
cd fleet
FLEET_BIND_ADDR=127.0.0.1 FLEET_ADMIN_PASSWORD="你的强管理密码" \
  docker compose -f docker-compose.fleet.yml up -d --build
```

> 如需从本地浏览器访问中控服务器，推荐通过 SSH 隧道映射 9090 端口：`ssh -L 9090:127.0.0.1:9090 user@master-server`。

---

## 3. 使用 GitHub Actions 构建你的 Fork 预编译镜像

本仓库已新增独立工作流 `.github/workflows/fleet-images.yml`：

1. 将当前代码推送到你的 Fork（`git push origin main`）。
2. 在 GitHub 仓库 → **Actions** → 选择 **Build & Publish Fleet GHCR Images** → 点击 **Run workflow**。
3. 构建完成后会在你的 GHCR 下生成 4 个镜像：
   - `ghcr.io/qwqcool/artex`
   - `ghcr.io/qwqcool/artex-runner`
   - `ghcr.io/qwqcool/artex-worker`
   - `ghcr.io/qwqcool/artex-egress-proxy`
4. 如需目标服务器免登录拉取，在 GitHub Packages 中将这 4 个 Package 的 Visibility 设为 **Public**（或在批量部署页面填写 GHCR 用户名与 PAT Token）。

---

## 4. 本地 3 节点模拟集群实验（无需买云主机）

启动 Docker Desktop 后，可在本地启动 3 个带完整 `sshd + Docker Engine` 的模拟 Linux 服务器（端口 `127.0.0.1:2221~2223`，密码均为 `artexsim123`）：

```bash
# 1. 启动 3 台模拟服务器
cd fleet
npm run sim:up

# 2. 另开终端启动 ArtexFleet，然后一键导入 3 台模拟节点
npm start
# 在另一个终端执行：
npm run sim:seed
```

测试完成后销毁模拟节点：`npm run sim:down`。
