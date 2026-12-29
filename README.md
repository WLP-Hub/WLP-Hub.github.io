# AURA NODE · 光环节点

> wlp sre 的个人门户：博客、项目、SRE 工具箱与近况。全端响应式静态站 + 无服务器管理后台 + 零依赖本地运维服务。**当前版本：V2.5**

- **线上地址**：<https://wlp-hub.github.io>
- **管理后台**：<https://wlp-hub.github.io/admin/>
- **SRE 工具箱**：<https://wlp-hub.github.io/tools/>

---

## 核心特性（V2.5）

- [Astro 7](https://astro.build) · 原生组件化 · 公共页面零框架运行时 JS（仅少量原生脚本与第三方统计）
- **统一线性 SVG 图标系统**（`src/components/Icon.astro`）：33 枚 24×24 圆角线性图标，全面替换零散字符与系统 Emoji，重绘双层光环渐变 `favicon.svg` / `logo.svg`
- **深浅色三态主题切换**：`Auto / Light / Dark` 手动切换 + `<head>` 内联防闪烁脚本 + `localStorage` 记忆
- **全站 `Ctrl+K` / `⌘+K` 命令面板**：构建期序列化页面、文章、项目、标签与工具箱入口，零网络请求秒级检索跳转
- **首页 Bento 个人仪表盘**：文章数、项目数、标签数、距最近更新天数一眼总览
- **增强阅读体验**：代码块语言角标 + 一键复制（含 `execCommand` 降级）、项目站内详情页 `/projects/[...slug]/`、博客上一篇/下一篇卡片与标签相关推荐
- **SRE 运维工具箱 `/tools/`**：纯前端零数据上传，内置 CIDR 子网计算器（兼容 `/31`、`/32`）、Cron 5 段表达式解析器、JSON 格式化/压缩/校验、UTF-8 安全 Base64 编解码
- **Content Collections + Zod**：构建期数据校验，全站统一过滤草稿与未来定时发布文章
- **三段式流水线**：`check`（真实类型检查，失败即阻断）→ `build` → `deploy-pages`
- **管理后台 `/admin`**：11 个模块、全端响应式、草稿箱、AI 运维助手、免格式 Markdown 导入、先渲染后静默恢复防白屏
- **本地服务 `server.mjs`**（零第三方依赖）：静态托管 + 标准 10 字段访问日志 + 详细运行日志 + 内容/日志 API

---

## 目录结构

```text
├── .github/workflows/deploy.yml   # GitHub Actions 三段式自动部署
├── docs/                          # 技术文档、运维文档、改动文档
├── public/                        # favicon、logo、manifest、sql-wasm
├── server.mjs                     # 零依赖本地服务（静态托管 + 日志 + API）
└── src/
    ├── components/                # Icon / ThemeToggle / CommandPalette / Nav / Hero / GeoWeather ...
    ├── content/                   # blog / projects / now.md / links.json（内容即文件）
    ├── layouts/Base.astro         # 全站骨架、防闪烁主题脚本、Toast、回到顶部
    ├── lib/db.ts                  # 客户端 SQLite（sql.js + IndexedDB + PBKDF2）
    ├── pages/                     # 首页、博客、项目、/tools/、/admin/、RSS、404
    └── styles/global.css          # V2.2 设计系统令牌与响应式样式
```

---

## 快速开始

> **环境要求**：Astro 7.5.3 构建与 `npm run check` 要求 **Node.js `>= 22.23.4`**（仅运行 `server.mjs` 需 Node `>= 20`）。

```bash
npm ci
npm run check    # 类型 + 模板检查（与 CI 一致，失败即阻断）
npm run build    # 生成 dist/
npm run preview  # 本地预览构建产物
npm run serve    # 启动双模式服务：http://127.0.0.1:4321（后台 /admin/）
```

公网部署示例（务必配合 HTTPS 反向代理）：

```bash
PORT=8080 HOST=127.0.0.1 ADMIN_TOKEN='请替换为32位以上随机令牌' TZ=Asia/Shanghai npm run serve
```

---

## 管理后台 `/admin/` 使用指南

### 1. 两种登录方式

| 登录方式 | 适用场景 | 操作步骤 |
|---|---|---|
| **管理员账户** | 离线写草稿、本地预览与日志查看 | 首次打开输入任意用户名 + 8 位以上密码 → 点击「初始化并进入」。账户与草稿存储在当前浏览器 IndexedDB（`sql.js` + PBKDF2 加盐加密），**无需连接 GitHub** |
| **GitHub PAT** | 线上静态模式发布文章、删除内容、编辑 `now.md` / `links.json` | 切换到 **「GitHub PAT」** 标签页 → 粘贴 Fine-grained PAT（需授权 `WLP-Hub/WLP-Hub.github.io` 仓库并开启 `Contents: Read and write`）→ 点击「进入后台」 |

> 安全提示：PAT 仅保存在当前浏览器 `localStorage`，退出登录会自动清除 PAT 与 AI API Key。请勿在公共设备上保存凭证。

### 2. 两种运行模式对比

| 维度 | 线上静态模式（GitHub Pages + PAT） | 本地服务模式（`npm run serve`，推荐） |
|---|---|---|
| 访问地址 | `https://wlp-hub.github.io/admin/` | `http://127.0.0.1:4321/admin/` |
| 发布原理 | 直连 GitHub API 写仓库 → 触发 Actions | 直接写 `src/content/` → 自动执行 `npm run build` |
| 生效耗时 | 约 1–2 分钟 | 约 1 秒 |
| 访问日志 | 浏览器 `localStorage` 同格式降级缓冲 | 服务端写入 `logs/access-YYYY-MM-DD.jsonl`（标准 10 字段） |
| 运行日志 | 仅本机 SQLite | 本机 SQLite + 服务端 `logs/runtime-YYYY-MM-DD.jsonl` |

### 3. 日常操作流程

1. **发布新文章**：进入「写作」→ 填写标题、摘要、标签、发布日期与正文（支持「编辑 / 分屏 / 预览」三态及 `Ctrl/Cmd+S` 存草稿、`Ctrl/Cmd+Enter` 快捷操作）→ 点击「发布到博客」。
2. **免格式批量导入 Markdown**：进入「导入 MD」→ 直接拖入任意 `.md` 文件/文件夹或粘贴正文（**无需手写 frontmatter**，自动推断标题、摘要、标签与日期）→ 检查队列预览 → 点击「一键导入并打开网页」。
3. **管理已有文章**：进入「内容管理」查看全部已发布文章；未绑定 PAT 时为只读浏览模式，绑定 PAT 或启动本地服务后可编辑/删除。
4. **维护近况与友链**：进入「资料编辑」修改 `now.md` 与 `links.json`（保存 `links.json` 前自动校验 JSON 合法性）；静态未绑定 PAT 时自动呈只读禁用态。
5. **数据备份与恢复**：定期进入「数据备份」下载 `.sqlite` 文件；更换浏览器或清理缓存后，可通过「从备份恢复」一键还原账户、草稿、KV 配置与本机日志。
6. **内置巡检命令（免 AI Key）**：进入「AI 助手」，直接发送 `状态`、`文章`、`流水线`、`日志`、`访客` 或 `帮助` 即可获取站点状态；填写 OpenAI 兼容 API 地址与 Key 后可进行自由问答与日志归因分析。

---

## 内容更新（三种路径）

| 路径 | 适用 |
|---|---|
| `/admin` →「导入 MD」 | 拖入任意 `.md` 文件或文件夹 / 粘贴正文，自动补全 frontmatter 并即时重建 |
| `/admin` →「写作 / 内容管理」 | 在线写作、草稿自动保存、编辑资料与 KV |
| 文件直改 | 编辑 `src/content/` 下文件 → `git push origin main`，推送即自动发布 |

---

## 常见问题排查

| 现象 | 原因 | 解决方法 |
|---|---|---|
| PAT 登录报 `NET::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED` | Chrome/Edge 版本或内置 CT（证书透明度）列表过旧，误拦 `api.github.com` 新签发证书，或代理开启了 HTTPS 拦截 | 先直访 `https://api.github.com` 确认颁发者；若为正规公网 CA，升级浏览器或在 `chrome://components` 更新 **`PKI Metadata`** 后重启，也可临时换用 Firefox 或本地 `npm run serve` |
| 打开 `/admin/` 一片空白 | 浏览器残留 PAT 自动恢复超时或 IndexedDB 异常 | V2.5 已改为**先渲染登录框、后台 5 秒超时静默恢复**并捕获异常；请按 `Ctrl+F5` 强制刷新 |
| 「内容管理 / 资料编辑」按钮灰色禁用 | 静态托管模式下尚未绑定 GitHub PAT，也未启动本地服务 | 切换到「GitHub PAT」模式登录，或在本地运行 `npm run serve` |
| `npm run check` 提示 Node 版本不支持 | 本机 Node 低于 Astro 7.5.3 要求 | 升级本机 Node.js 至 `>= 22.23.4`（或推送到 `main` 由 GitHub Actions 自动构建） |

---

## 日志、部署与文档

- 访问日志：`logs/access-YYYY-MM-DD.jsonl`；运行日志：`logs/runtime-YYYY-MM-DD.jsonl`（`logs/` 已被 `.gitignore` 排除，不入库）。
- 部署：推送 `main` 分支即自动触发 [.github/workflows/deploy.yml](.github/workflows/deploy.yml) 三段式流水线（`check → build → deploy`），`concurrency` 自动取消过期构建。
- 详细资料：

| 文档 | 内容 |
|---|---|
| [docs/技术文档.md](docs/技术文档.md) | 架构分层、双模式设计、日志规范、HTTP API、V2.5 主题/命令面板/工具箱实现 |
| [docs/运维文档.md](docs/运维文档.md) | 环境要求、systemd + Nginx 部署、日志轮转、备份恢复、回归清单与故障排查 |
| [docs/改动文档.md](docs/改动文档.md) | 各版本提交清单、Bug 修复记录与实测结果 |
