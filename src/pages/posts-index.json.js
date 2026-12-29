// 构建期生成只读文章索引，供后台在纯静态模式展示真实文章数（无需 PAT）
import { getCollection } from 'astro:content';

export async function GET() {
  const posts = (await getCollection('blog'))
    .filter((p) => !p.data.draft && p.data.pubDate <= new Date())
    .sort((a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf());
  return new Response(
    JSON.stringify(posts.map((p) => ({
      name: p.id + '.md',
      title: p.data.title,
      description: p.data.description,
      pubDate: p.data.pubDate.toISOString().slice(0, 10),
      tags: p.data.tags,
      url: '/blog/' + p.id + '/',
    }))),
    { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' } }
  );
}
