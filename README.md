# AURA NODE · 光环节点

> wlp sre 的个人门户：博客、项目、SRE 工具箱与近况。全端响应式静态站 + 无服务器管理后台 + 零依赖本地运维服务。**当前版本：V2.5**

## 核心特性（V2.5）

- [Astro 7](https://astro.build) · 原生组件化 · 公共页面零框架运行时 JS（含少量原生脚本与第三方统计）
- **统一线性 SVG 图标系统**（`Icon.astro`）：33 个 24×24 圆角线性图标，全面替换零散字符与系统 Emoji，重绘光环双层渐变 `favicon.svg` / `logo.svg`
- **深浅色三态主题切换**：`Auto / Light / Dark` 手动切换 + `<head>` 内联防闪烁脚本 + `localStorage` 记忆
- **全站 `Ctrl+K` / `⌘+K` 命令面板**：构建期序列化页面、文章、项目、标签与工具箱入口，零网络请求秒级检索跳转
- **首页 Bento 个人仪表盘**：文章数、项目数、标签数、距最近更新天数一眼总览
- **增强阅读体验**：代码块语言角标 + 一键复制（含降级兜底）、项目站内详情页 `/projects/[...slug]/`、博客上一篇/下一篇卡片与标签相关推荐
- **SRE 运维工具箱 `/tools/`**：纯前端零数据上传，内置 CIDR 子网计算器（兼容 `/31`、`/32`）、Cron 5 段表达式解析器、JSON 格式化/压缩/校验、UTF-8 安全 Base64 编解码
- **Content Collections + Zod**：构建期数据校验，全站统一过滤草稿与未来定时文章
- **三段式流水线**：`check`（真实类型检查，失败即阻断）→ `build` → `deploy-pages`
- **管理后台 `/admin`**：11 个模块、全端响应式、草稿箱、AI 运维助手、免格式 Markdown 导入
- **本地服务 `server.mjs`**（零第三方依赖）：静态托管 + 标准 10 字段访问日志 + 详细运行日志 + 内容/日志 API

## 快速开始

```bash
npm ci
npm run check    # 类型 + 模板检查（需 Node.js >= 22.23.4）
npm run build    # 生成 dist/
npm run serve    # 启动服务：http://127.0.0.1:4321（后台 /admin/）
```

公网部署示例：`PORT=8080 HOST=127.0.0.1 ADMIN_TOKEN='强随机令牌' TZ=Asia/Shanghai npm run serve`（配 HTTPS 反代）。

## 内容更新（三种路径）

| 路径 | 适用 |
|---|---|
| `/admin` →「导入 MD」 | 拖入任意 `.md` 文件或文件夹 / 粘贴正文，**无需按模板格式**；自动补全标题、摘要、标签与日期，导入后立即重建并打开网页 |
| `/admin` →「写作 / 内容管理」 | 在线写作、草稿自动保存、编辑资料与 KV；本地服务模式直接写文件并重建，PAT 模式写 GitHub 触发 CI |
| 文件直改 | 改 `src/content/` 下文件 → `git push`，推送即发布 |

## 日志与文档

- 访问日志：`logs/access-YYYY-MM-DD.jsonl`；运行日志（操作、成功/失败、失败原因）：`logs/runtime-YYYY-MM-DD.jsonl`。
- 后台「访问日志」「操作日志」支持筛选、导出与 AI 归因分析；`logs/` 已被 `.gitignore` 排除。

详细资料见 [技术文档](docs/技术文档.md)、[运维文档](docs/运维文档.md) 与 [改动文档](docs/改动文档.md)。

## 部署

仓库 `WLP-Hub/WLP-Hub.github.io`，push `main` 触发 Actions：concurrency 取消过期构建，check 通过后 build 并原子发布至 GitHub Pages。若需服务端标准访问日志与即时重建，按[运维文档](docs/运维文档.md)部署 `server.mjs`。

日常巡检可使用 `/admin` 内置运维命令（状态 / 文章 / 流水线 / 日志 / 访客 / 帮助），其余问题可转发给已配置的 AI 助手。
