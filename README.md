# wlp-hub · 个人门户站

wlp sre 的个人门户：博客、项目与近况。从零构建，托管于 GitHub Pages。

## 技术栈

- [Astro 7](https://astro.build) · 原生组件化 · 默认零 JS 静态输出
- 内容管理：Content Collections + Zod（构建期校验，脏数据无法上线）
- 部署：GitHub Actions（`withastro/action@v6`）→ GitHub Pages

## 快速开始

```bash
npm install
npm run dev      # 本地开发 http://localhost:4321
npm run build    # 构建到 dist/
npm run preview  # 本地预览构建产物
```

## 内容更新

全部数据在 `src/content/`，改文件 → `git push` 即自动发布：

| 内容 | 位置 | 说明 |
|---|---|---|
| 文章 | `src/content/blog/*.md` | frontmatter 字段见 `src/content.config.ts` |
| 项目 | `src/content/projects/*.md` | `featured: true` 进首页精选 |
| 友链 | `src/content/links.json` | JSON 数组 |
| 近况 | `src/content/now.md` | 改正文 + `updated` 日期 |

## 部署

1. 仓库命名为 `wlp-hub.github.io`，推送到 `main`
2. Settings → Pages → Source 选择 **GitHub Actions**
3. push 即部署，约 2 分钟构建 + 10 分钟 CDN 生效

详细操作见 `docs/运维手册.md`，技术细节见 `docs/技术手册.md`。
