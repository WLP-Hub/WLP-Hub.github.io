export const SITE = {
  title: 'wlp-hub',
  tagline: '用代码构建优雅的产品，用文字记录思考的过程',
  description: 'wlp sre 的个人门户：博客、项目与近况。用代码构建优雅的产品，用文字记录思考的过程。',
  author: 'wlp sre',
  // 社交入口：显示名 + URL，顺序即展示顺序
  socials: [
    { label: 'GitHub', url: 'https://github.com/wlp-hub' },
    { label: 'RSS', url: 'https://wlp-hub.github.io/rss.xml' },
    { label: 'Email', url: 'mailto:1468946837@qq.com' },
  ],
  // 顶部导航：文字 + 路径。首页固定包含，不必在此列出
  nav: [
    { label: '博客', path: '/blog/' },
    { label: '项目', path: '/projects/' },
    { label: '近况', path: '/now/' },
    { label: '友链', path: '/links/' },
    { label: '关于', path: '/about/' },
  ],
  footer: {
    note: '托管于 GitHub Pages · 构建于 Astro · 零 JavaScript',
    startYear: 2026,
  },
};
