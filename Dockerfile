# syntax=docker/dockerfile:1
#
# 运行镜像（不在镜像里编译）：只装常用工具，放入**预编译好的 Linux 单二进制**。
# 二进制由 CI 的 binaries job 交叉编译（纯 Go、无 QEMU），按目标架构放在
# 构建上下文的 dist/<TARGETARCH>/artex。这样多架构构建时 arm64 只需模拟 apt 层，
# 不再模拟 Next/Go 编译，速度快得多。
#
# 本地手动构建镜像时，先自行准备二进制：
#   cd web && npm run build:static && cd ..
#   cp -r web/out server/webui/dist
#   CGO_ENABLED=0 GOARCH=amd64 go build -tags embedui -o dist/amd64/artex ./cmd/artex
#   docker build -t artex:local .
FROM python:3.12-slim-bookworm
ARG TARGETARCH
# 常用工具：ripgrep / curl / vim，加一批 recon 常备件（按需增删）。
# Node 从 NodeSource 装 20.x：bookworm 自带的 apt nodejs 是 18，Playwright 要求 >=20。
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates ripgrep curl wget vim git jq unzip \
      dnsutils iputils-ping netcat-openbsd inetutils-telnet whois nmap \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*
# 预装 Playwright MCP 与 CLI（全局），运行时不再 npx 联网下载。
# @playwright/mcp：browser MCP 直接 `npx @playwright/mcp`（已全局装好，无需 -y/@latest）。
# @playwright/cli：提供 playwright-cli，装完顺带 --help 验证可执行。
# 再装 playwright（提供浏览器管理），装完用 --with-deps 预置 chromium 及其系统依赖，
# 这样容器内 MCP/CLI 首次启动即可用，不再联网下载浏览器。
RUN npm install -g @playwright/mcp@latest @playwright/cli@latest playwright@latest \
    && playwright-cli --help \
    && playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*
# 预装实战常用侦察/漏洞扫描工具、数据库客户端与 Python 数据解析库（含 .xlsx 工作簿读取支持）
RUN set -eux; \
    apt-get update && apt-get install -y --no-install-recommends \
      procps openssh-client file openssl sqlite3 postgresql-client redis-tools \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir \
      sqlmap openpyxl requests pyyaml beautifulsoup4 lxml \
    && ARCH="${TARGETARCH:-amd64}" \
    && case "${ARCH}" in \
         amd64) DALFOX_ARCH="x86_64" ;; \
         arm64) DALFOX_ARCH="aarch64" ;; \
         *) echo "Unsupported TARGETARCH: ${ARCH}" >&2; exit 1 ;; \
       esac \
    && tmp="$(mktemp -d)" \
    && install_zip_bin() { \
         name="$1"; url="$2"; \
         curl -fsSL --retry 3 -o "${tmp}/${name}.zip" "${url}"; \
         mkdir -p "${tmp}/${name}"; \
         unzip -q "${tmp}/${name}.zip" -d "${tmp}/${name}"; \
         install -m 0755 "${tmp}/${name}/${name}" "/usr/local/bin/${name}"; \
       } \
    && install_zip_bin nuclei "https://github.com/projectdiscovery/nuclei/releases/download/v3.11.1/nuclei_3.11.1_linux_${ARCH}.zip" \
    && install_zip_bin httpx "https://github.com/projectdiscovery/httpx/releases/download/v1.13.0/httpx_1.13.0_linux_${ARCH}.zip" \
    && install_zip_bin subfinder "https://github.com/projectdiscovery/subfinder/releases/download/v2.17.0/subfinder_2.17.0_linux_${ARCH}.zip" \
    && install_zip_bin katana "https://github.com/projectdiscovery/katana/releases/download/v1.9.0/katana_1.9.0_linux_${ARCH}.zip" \
    && curl -fsSL --retry 3 -o "${tmp}/ffuf.tar.gz" "https://github.com/ffuf/ffuf/releases/download/v2.3.0/ffuf_2.3.0_linux_${ARCH}.tar.gz" \
    && mkdir -p "${tmp}/ffuf" && tar -xzf "${tmp}/ffuf.tar.gz" -C "${tmp}/ffuf" \
    && install -m 0755 "${tmp}/ffuf/ffuf" /usr/local/bin/ffuf \
    && curl -fsSL --retry 3 -o "${tmp}/dalfox.tar.gz" "https://github.com/hahwul/dalfox/releases/download/v3.3.0/dalfox-v3.3.0-linux-${DALFOX_ARCH}-musl.tar.gz" \
    && mkdir -p "${tmp}/dalfox" && tar -xzf "${tmp}/dalfox.tar.gz" -C "${tmp}/dalfox" \
    && dalfox_bin="$(find "${tmp}/dalfox" -type f -name 'dalfox*' | head -n 1)" \
    && install -m 0755 "${dalfox_bin}" /usr/local/bin/dalfox \
    && rm -rf "${tmp}" \
    && nuclei -version \
    && httpx -version \
    && subfinder -version \
    && katana -version \
    && ffuf -V \
    && dalfox --version \
    && sqlmap --version \
    && python3 -c "import openpyxl, requests, yaml, bs4, lxml"
WORKDIR /app
# 预编译好的对应架构二进制（dist/amd64/artex 或 dist/arm64/artex）
COPY dist/${TARGETARCH}/artex /app/artex
# 守护启动脚本：进程退出后按退出码决定是否重新拉起，页面一键更新靠它完成换装。
# 它同时负责把 SIGTERM 转发给 artex —— docker stop 只把信号发给 PID 1，
# 不转发的话 artex 收不到、做不了优雅关闭，10 秒后被 SIGKILL 硬杀。
COPY start.sh /app/start.sh
RUN chmod +x /app/artex /app/start.sh
COPY skills/ /app/skills/
# data/（SQLite + jwt.key）持久化点
VOLUME ["/app/data"]
EXPOSE 8787 8788
ENTRYPOINT ["/app/start.sh"]
CMD ["-addr", ":8787", "-proxy", ":8788"]
