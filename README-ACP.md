# LearnGraph-ACP

> **基于上游 [SunnyBoy-y/LearnGraph](https://github.com/SunnyBoy-y/LearnGraph) 的个人增强魔改分支（`feat/acp-runtime-personal`）**  
> **Personal enhanced fork of [SunnyBoy-y/LearnGraph](https://github.com/SunnyBoy-y/LearnGraph) (`feat/acp-runtime-personal`)**

本仓库完整保留上游项目的 [MIT License](./LICENSE)（`Copyright (c) 2026 SunnyBoy-y`）与全部原始归属；`main` 分支保持为上游纯净镜像，所有增强改动集中维护在默认分支 `feat/acp-runtime-personal`。

This repository preserves the upstream [MIT License](./LICENSE) (`Copyright (c) 2026 SunnyBoy-y`) and full attribution. The `main` branch mirrors upstream cleanly, while all enhancements live on the default branch `feat/acp-runtime-personal`.

---

## 核心新增特性 / Key Enhancements

- **Antigravity ACP 运行时 / Antigravity ACP Runtime** (`backend/app/acp/`)
  - 通过 **41 个反向 MCP 工具** 完整映射覆盖 LearnGraph 全部 **209 个原生工具**，并打通 **9 路统一副作用通道**（知识图谱、笔记、子应用、文件等实时联动）。
  - 内置实时 **额度进度条 UI**、可复用的 **后台轻量化 Worker**，以及默认高强度思考与安全的 `off` 档位映射。
  - Full parity with all **209 native LearnGraph tools** via **41 reverse MCP tools** and a **9-channel side-effect bridge**, plus live quota usage UI and a reusable lightweight background worker.
- **无 Docker 沙箱免依赖资料处理 / Docker-Free ZIP & Fast PDF Review**
  - 支持无 Docker 沙箱环境下的免依赖 ZIP 压缩包解压与目录读取、按页快速 PDF 复习与图像读取，并静默屏蔽已关闭沙箱时的冗余提示。
  - Dependency-free ZIP extraction without Docker, fast on-demand page-by-page PDF review, and clean disabled-sandbox UX.
- **iPhone 独立 PWA 与安全远程 Web 模式 / iPhone Standalone PWA & Secure Remote Web Mode**
  - 针对 iOS 主屏幕独立 PWA 深度打磨原生交互质感（视口锁定、防顶部/底部回弹缝隙、输入框稳定排版、定制图标），支持 **180 天免重复登录**（兼容 WebKit 存储回收）。
  - 提供安全远程 Web 启动器 [`scripts/web_host.py`](./scripts/web_host.py) 与 [`scripts/start_learngraph_web.sh`](./scripts/start_learngraph_web.sh)：默认关闭公开注册与 Demo 登录、仅绑定本地回环端口（适合配合 Tailscale Serve HTTPS 或反向代理使用），并通过 [`scripts/set_owner_password.py`](./scripts/set_owner_password.py) 安全设置 Argon2id 账号密码。
  - Native-feel iOS standalone PWA polish, 180-day persistent auth, and a locked-down remote Web mode (`scripts/web_host.py` & `scripts/start_learngraph_web.sh`) with public registration and demo login disabled.

---

## 3 步快速开始 / 3-Step Quick Start

### 1. 克隆仓库 / Clone

```bash
git clone https://github.com/JennieCN/LearnGraph-ACP.git
cd LearnGraph-ACP
```

> 默认分支已是 `feat/acp-runtime-personal`。如需查看上游文档，可阅读 [README.md](./README.md) 或 [README_zh.md](./README_zh.md)。

### 2. 安装依赖 / Install Dependencies

环境要求：Python 3.11+（推荐 `uv`）、Node.js 20+、npm 10+；如使用 Antigravity ACP 运行时，需本机已安装并登录官方 `agy` CLI。

```bash
# 后端依赖 / Backend
cd backend
uv venv .venv && uv pip install --python .venv/bin/python -e ".[dev]"
cd ..

# 前端依赖与静态构建 / Frontend
npm --prefix frontend install
npm --prefix frontend run build
```

> 也可直接使用仓库根目录脚本一键安装并启动开发环境：`npm run dev:install`

### 3. 启动运行 / Run

- **本地开发 / 桌面模式（Local Dev / Desktop）**：
  ```bash
  # 开发联调模式（同时启动前后端）
  npm run dev

  # 或在 macOS 上打包原生桌面应用（需 Flutter 3.50+）
  ./desktop/package-macos.sh
  ```

- **安全远程 Web / iPhone PWA 模式（Secure Remote Web Mode）**：
  ```bash
  # 首次使用设置账号密码（默认账号 desktop-owner，密码不经命令行参数传递）
  backend/.venv/bin/python scripts/set_owner_password.py

  # 启动本地回环安全 Web 服务（默认 127.0.0.1:18762，可配合 Tailscale Serve / HTTPS 反代）
  ./scripts/start_learngraph_web.sh --background
  # 查看状态 / 停止：
  ./scripts/start_learngraph_web.sh --status
  ./scripts/start_learngraph_web.sh --stop
  ```

---

## 同步上游更新 / Syncing with Upstream

本仓库提供只读安全预演 + 备份合并脚本 [`scripts/sync_upstream.sh`](./scripts/sync_upstream.sh)：

```bash
# 首次添加上游远端（仅需执行一次）
git remote add upstream https://github.com/SunnyBoy-y/LearnGraph.git

# 1. 只读冲突预演（不修改任何分支或文件）
./scripts/sync_upstream.sh

# 2. 确认无误后自动创建备份分支、合并 upstream/main 并运行 ACP 回归测试
./scripts/sync_upstream.sh --apply
```

---

## 合规与安全边界 / Compliance & Security Notice

- 本仓库的 ACP 集成**仅通过官方 `agy acp` 子进程协议与标准 MCP（Model Context Protocol）接口**工作，依赖用户本机已合法授权的 CLI 环境。
- 仓库内**不包含**任何第三方反代、凭据提取、Token 窃取或绕过认证/风控的代码。
- 上游项目及本分支均处于快速迭代阶段，面向个人学习、研究与自托管场景，请在对外暴露服务时务必使用 HTTPS、强密码及可信私有网络（如 Tailscale）。
