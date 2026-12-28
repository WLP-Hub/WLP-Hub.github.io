import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://wlp-hub.github.io',
  // 用户站挂根路径：不配置 base。
  // 若未来迁移到 <用户名>.github.io/<仓库名>，需要加 base: '/仓库名'。
  integrations: [sitemap()],
  trailingSlash: 'ignore',
  build: {
    inlineStylesheets: 'auto'
  }
});
