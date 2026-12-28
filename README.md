# AURA NODE · 光环节点

> wlp sre 的个人门户：博客、项目与近况。从零构建，托管于 GitHub Pages。

## 技术栈

- [Astro 7](https://astro.build) · 原生组件化 · 公共页面零 JS 静态交付
- Content Collections + Zod：构建期数据校验，脏数据无法上线
- 三段式流水线：检查（check）→ 构建（build）→ 发布（deploy-pages）
- 管理后台 `/admin`：PAT 鉴权 + GitHub Contents API + AI 运维助手（OpenAI 兼容）
- 访客统计：当地时间 / 不蒜子 PV·UV / 访客 IP（页脚）

## 快速开始

```bash
npm install
npm run dev      # http://localhost:4321
npm run build    # dist/
npm run preview  # 预览构建产物
```

## 内容更新（两种路径）

| 路径 | 适用 |
|---|---|
| 网页后台 `/admin`（推荐） | 登录 PAT 后在线写文章、编辑友链/近况、AI 运维问答 |
| 文件直改 | 改 `src/content/` 下文件 → `git push`，推送即发布 |

## 部署

仓库 `WLP-Hub/WLP-Hub.github.io`，push `main` 触发 Actions：concurrency 取消过期构建，check 通过才进入 build，最终原子发布。

详细见 `docs/运维手册.md` 与 `docs/技术手册.md`。
