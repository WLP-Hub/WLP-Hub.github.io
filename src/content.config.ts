import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const blog = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    tags: z.array(z.string()).default([]),
    draft: z.boolean().default(false),
    featured: z.boolean().default(false),
  }),
});

const projects = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/projects' }),
  schema: z.object({
    name: z.string(),
    description: z.string(),
    tech: z.array(z.string()).default([]),
    url: z.string().url().optional(),
    repo: z.string().url().optional(),
    status: z.enum(['active', 'maintenance', 'archived']).default('active'),
    order: z.number().default(99),
    featured: z.boolean().default(false),
  }),
});

const links = defineCollection({
  loader: glob({ pattern: 'links.json', base: './src/content' }),
  schema: z.array(
    z.object({
      name: z.string(),
      url: z.string().url(),
      desc: z.string().optional(),
      category: z.string().default('未分组'),
    })
  ),
});

const now = defineCollection({
  loader: glob({ pattern: 'now.md', base: './src/content' }),
  schema: z.object({
    updated: z.coerce.date(),
  }),
});

export const collections = { blog, projects, links, now };
