#!/usr/bin/env node
/**
 * AURA NODE 本地运行服务（零第三方依赖，Node.js >= 20）
 *
 * 职责：
 *   1. 托管 Astro 静态产物 dist/
 *   2. 采集标准格式访问日志 logs/access-YYYY-MM-DD.jsonl
 *      字段：ip, user, time, method, url, protocol, status, bytes, referer, ua
 *   3. 记录详细运行日志 logs/runtime-YYYY-MM-DD.jsonl
 *      字段：time, level, module, action, status, reason, detail, duration_ms, ip, operator
 *   4. 提供日志查询/导出、免格式 Markdown 导入、内容读写 API
 *
 * 环境变量：
 *   PORT (默认 4321)、HOST (默认 127.0.0.1)、LOG_DIR (默认 ./logs)、
 *   ADMIN_TOKEN (可选，写操作鉴权)、TRUST_PROXY (1 时信任 X-Forwarded-For)、
 *   MAX_BODY_MB (默认 12)、BUILD_ENABLED (0 时跳过自动重建)
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, 'dist');
const BLOG_DIR = path.join(ROOT, 'src', 'content', 'blog');
const LOG_DIR = path.resolve(ROOT, process.env.LOG_DIR || 'logs');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4321);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MAX_BODY = Number(process.env.MAX_BODY_MB || 12) * 1024 * 1024;
const BUILD_ENABLED = process.env.BUILD_ENABLED !== '0';
const VERSION = '2.1.0';
const STARTED_AT = Date.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

// ────────────────────────── 时间与工具 ──────────────────────────

/** 返回带本地时区偏移的 ISO 时间，如 2026-12-29T10:20:30+08:00 */
function localISO(date = new Date()) {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
  const mm = String(Math.abs(off) % 60).padStart(2, '0');
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString().replace('Z', sign + hh + ':' + mm);
}

/** 本地日历日期 YYYY-MM-DD（与 localISO 同一时区） */
function localDate(date = new Date()) {
  return localISO(date).slice(0, 10);
}

function clientIP(req) {
  let ip = '';
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) ip = xff.split(',')[0].trim();
  }
  if (!ip) ip = req.socket.remoteAddress || '-';
  // IPv4-mapped IPv6 归一化，便于统计与阅读
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || '-';
}

function basicUser(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Basic\s+/i.test(auth)) {
    try {
      const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
      return decoded.split(':')[0] || '-';
    } catch { return '-'; }
  }
  return '-';
}

function sendJSON(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
  return body.length;
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
  return body.length;
}

/** 防路径穿越：所有外部传入的相对路径都先归一化再检查根目录前缀 */
function safeResolve(baseDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.'))) return null;
  const full = path.resolve(baseDir, cleaned);
  const base = path.resolve(baseDir);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

// ────────────────────────── 日志系统 ──────────────────────────

function appendLine(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

/** 标准访问日志：字段与顺序严格对齐 Nginx/Apache combined 风格 */
function writeAccessLog(req, res, bytes) {
  const entry = {
    ip: clientIP(req),
    user: basicUser(req),
    time: localISO(),
    method: req.method || 'GET',
    url: req.url || '/',
    protocol: 'HTTP/' + (req.httpVersion || '1.1'),
    status: res.statusCode,
    bytes: Number(bytes) || 0,
    referer: typeof req.headers.referer === 'string' ? req.headers.referer : '-',
    ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '-',
  };
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    appendLine(path.join(LOG_DIR, 'access-' + localDate() + '.jsonl'), entry);
  } catch (err) {
    console.error('[access-log] 写入失败：' + err.message);
  }
  return entry;
}

/**
 * 运行日志：记录「进行了什么操作、成功还是失败、失败原因」
 * status: success | failure | info
 */
function writeRuntimeLog({ level, module, action, status = 'info', reason = '', detail = null, duration_ms = null, ip = '-', operator = '-' }) {
  const entry = {
    time: localISO(),
    level: level || (status === 'failure' ? 'error' : 'info'),
    module: module || 'system',
    action: action || '',
    status,
    reason: reason || '',
    detail,
    duration_ms,
    ip,
    operator,
  };
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    appendLine(path.join(LOG_DIR, 'runtime-' + localDate() + '.jsonl'), entry);
  } catch (err) {
    console.error('[runtime-log] 写入失败：' + err.message);
  }
  if (status === 'failure' || level === 'error') console.error('[runtime] ' + action + ' 失败：' + reason);
  return entry;
}

function readJSONLLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function listLogDates(type) {
  const prefix = type + '-';
  if (!fs.existsSync(LOG_DIR)) return [];
  return fs.readdirSync(LOG_DIR)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
    .map((f) => f.slice(prefix.length, -6))
    .sort().reverse();
}

function collectLogs(type, query = {}) {
  const dates = query.date ? [query.date] : listLogDates(type);
  let rows = [];
  for (const d of dates) {
    const file = path.join(LOG_DIR, type + '-' + d + '.jsonl');
    rows = rows.concat(readJSONLLines(file));
  }
  const kw = String(query.kw || '').toLowerCase();
  if (kw) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(kw));
  if (query.status) rows = rows.filter((r) => String(r.status) === String(query.status));
  if (query.level) rows = rows.filter((r) => r.level === query.level);
  if (query.module) rows = rows.filter((r) => r.module === query.module);
  rows.reverse(); // 最新在前
  const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 2000);
  return { total: rows.length, rows: rows.slice(0, limit), dates: listLogDates(type) };
}

function logSummary(date) {
  const access = collectLogs('access', { date, limit: 2000 });
  const runtime = collectLogs('runtime', { date, limit: 2000 });
  const statusDist = {};
  const pathDist = {};
  const ipSet = new Set();
  let bytes = 0;
  for (const r of access.rows) {
    statusDist[r.status] = (statusDist[r.status] || 0) + 1;
    const cleanPath = String(r.url || '').split('?')[0];
    pathDist[cleanPath] = (pathDist[cleanPath] || 0) + 1;
    bytes += Number(r.bytes) || 0;
    if (r.ip && r.ip !== '-') ipSet.add(r.ip);
  }
  return {
    date: date || '全部',
    pv: access.total,
    uv: ipSet.size,
    bytes,
    statusDist,
    topPaths: Object.entries(pathDist).sort((a, b) => b[1] - a[1]).slice(0, 10),
    runtimeTotal: runtime.total,
    failures: runtime.rows.filter((r) => r.status === 'failure').length,
    recentFailures: runtime.rows.filter((r) => r.status === 'failure').slice(0, 10),
  };
}

// ────────────────────────── Markdown 免格式导入 ──────────────────────────

const TECH_KEYWORDS = [
  'Linux', 'Docker', 'Ansible', 'GitLab', 'Git', 'Shell', 'Nginx', 'Kubernetes', 'K8s',
  'Python', 'MySQL', 'Redis', 'TCP-IP', 'HTTP', 'systemd', 'LVM', 'vim', 'Vim',
  '虚拟机', '网络', '运维', '自动化', '权限', '文件系统', '备份', '安全', '监控',
];

function parseSimpleFM(text) {
  const m = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: text };
  const fm = {};
  let currentListKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    const listItem = line.match(/^\s+-\s+(.+)$/);
    if (listItem && currentListKey) {
      if (!Array.isArray(fm[currentListKey])) fm[currentListKey] = [];
      fm[currentListKey].push(unquote(listItem[1]));
      continue;
    }
    currentListKey = null;
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val === '') { fm[key] = []; currentListKey = key; continue; }
    if (val.startsWith('[') && val.endsWith(']')) {
      fm[key] = val.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
    } else {
      fm[key] = unquote(val);
    }
  }
  return { fm, body: m[2] };
}

function unquote(v) {
  v = String(v ?? '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  return v;
}

function slugify(s) {
  return String(s || '').toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'post';
}

/** 标签中不能含 / 等路由分隔符，避免破坏 /tags/[tag] 动态路由 */
function cleanTags(tags) {
  const out = [];
  for (const t of tags) {
    const clean = String(t || '').trim().replace(/[\/#?%&]/g, '-').replace(/\s+/g, '-').slice(0, 24);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 6);
}

function extractTitleFromName(filename) {
  return String(filename || '')
    .replace(/\.(md|markdown|txt)$/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}[-_\s]*/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
}

function firstParagraph(body) {
  const lines = body.split(/\r?\n/);
  const buf = [];
  let inCode = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const t = line.trim();
    if (!t || /^#{1,6}\s/.test(t) || /^[-*+]\s/.test(t) || /^\d+\.\s/.test(t) || /^[>|<]/.test(t)) {
      if (buf.length) break;
      continue;
    }
    buf.push(t.replace(/[*`_~[\]()]/g, ''));
    if (buf.join('').length > 140) break;
  }
  return buf.join(' ').replace(/\s+/g, ' ').slice(0, 120);
}

function normalizeMarkdown(filename, raw, mtime) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const { fm, body } = parseSimpleFM(text);
  const h1 = body.match(/^#\s+(.+)$/m);
  const title = unquote(fm.title) || (h1 ? h1[1].trim() : '') || extractTitleFromName(filename) || '未命名文章';
  const descRaw = unquote(fm.description || fm.desc || fm.summary || '') || firstParagraph(body);
  const description = descRaw ? descRaw.slice(0, 150) : title;
  const fmTags = Array.isArray(fm.tags) ? fm.tags
    : typeof fm.tags === 'string' ? fm.tags.split(/[,，\s]+/).filter(Boolean) : [];
  let tags = cleanTags(fmTags);
  if (!tags.length) {
    const hay = title + ' ' + body.slice(0, 1200);
    tags = cleanTags(TECH_KEYWORDS.filter((k) => hay.toLowerCase().includes(k.toLowerCase())).slice(0, 3));
    if (!tags.length) tags = ['笔记'];
  }
  const nameDate = String(filename || '').match(/(\d{4}-\d{2}-\d{2})/);
  const fmDate = String(fm.pubdate || fm.date || '').match(/(\d{4}-\d{2}-\d{2})/);
  const pubDate = fmDate ? fmDate[1]
    : nameDate ? nameDate[1]
    : mtime ? localDate(new Date(mtime))
    : localDate();
  const warnings = [];
  if (!fm.title) warnings.push('缺少 frontmatter.title，已从标题/文件名推断');
  if (!fm.description) warnings.push('缺少 description，已从正文首段推断');
  if (!fmTags.length) warnings.push('缺少 tags，已按正文关键词自动补全');
  if (!fm.pubdate) warnings.push('缺少 pubDate，已从文件名/修改时间推断');
  return {
    title: String(title).slice(0, 120),
    description: String(description).slice(0, 150),
    pubDate,
    tags,
    body: body.replace(/^\s*\n/, ''),
    warnings,
  };
}

function buildFrontmatter({ title, description, pubDate, tags }) {
  return [
    '---',
    'title: ' + JSON.stringify(title),
    'description: ' + JSON.stringify(description),
    'pubDate: ' + pubDate,
    'tags: ' + JSON.stringify(tags),
    '---',
    '',
    '',
  ].join('\n');
}

function uniqueBlogFilename(baseName) {
  const stem = baseName.endsWith('.md') ? baseName.slice(0, -3) : baseName;
  let candidate = stem + '.md';
  let i = 2;
  while (fs.existsSync(path.join(BLOG_DIR, candidate))) {
    candidate = stem + '-' + i++ + '.md';
  }
  return candidate;
}

/** 触发 Astro 生产构建，返回成功/失败与日志尾部 */
async function runBuild(module, action) {
  if (!BUILD_ENABLED) {
    writeRuntimeLog({ module, action: action + '（跳过重建）', status: 'info', reason: 'BUILD_ENABLED=0' });
    return { skipped: true, ok: true };
  }
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync('npm', ['run', 'build'], {
      cwd: ROOT,
      timeout: 120000,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const output = (stdout + '\n' + stderr).trim().split('\n').slice(-8).join('\n');
    writeRuntimeLog({ module: 'build', action: '重建静态站点', status: 'success', duration_ms: Date.now() - t0, detail: output });
    return { ok: true, output };
  } catch (err) {
    const reason = (err.stderr || err.stdout || err.message || '构建失败').toString().trim().split('\n').slice(-12).join('\n');
    writeRuntimeLog({ module: 'build', action: '重建静态站点', status: 'failure', reason, duration_ms: Date.now() - t0 });
    return { ok: false, reason };
  }
}

function requireToken(req) {
  if (!ADMIN_TOKEN) return true;
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '') || req.headers['x-admin-token'] || '';
  return token === ADMIN_TOKEN;
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error('请求体超过 ' + Math.round(MAX_BODY / 1048576) + 'MB 限制');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(text); } catch { throw new Error('请求体不是合法 JSON'); }
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ────────────────────────── API 路由 ──────────────────────────

async function handleAPI(req, res, url, ip) {
  const pathname = url.pathname;
  const q = Object.fromEntries(url.searchParams.entries());
  const t0 = Date.now();
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

  if (isWrite && !requireToken(req)) {
    const reason = '缺少或错误的 ADMIN_TOKEN';
    req.__runtimeFailureLogged = true;
    writeRuntimeLog({ module: 'auth', action: 'API 写操作鉴权', status: 'failure', reason, ip });
    return sendJSON(res, 401, { ok: false, error: reason });
  }

  try {
    // 健康检查
    if (pathname === '/api/health' && req.method === 'GET') {
      const summary = logSummary(localDate());
      const articles = fs.existsSync(BLOG_DIR) ? fs.readdirSync(BLOG_DIR).filter((f) => f.endsWith('.md')).length : 0;
      writeRuntimeLog({ module: 'system', action: '健康检查', status: 'success', duration_ms: Date.now() - t0, ip,
        detail: { articles, pv: summary.pv } });
      return sendJSON(res, 200, {
        ok: true, service: 'aura-node-server', version: VERSION,
        uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
        time: localISO(), articles, distReady: fs.existsSync(path.join(DIST, 'index.html')),
        logDir: LOG_DIR, todayPV: summary.pv, todayFailures: summary.failures,
        authRequired: !!ADMIN_TOKEN, buildEnabled: BUILD_ENABLED,
      });
    }

    // 访问日志 / 运行日志查询
    if (pathname === '/api/logs/access' && req.method === 'GET') {
      const data = collectLogs('access', q);
      return sendJSON(res, 200, { ok: true, ...data });
    }
    if (pathname === '/api/logs/runtime' && req.method === 'GET') {
      const data = collectLogs('runtime', q);
      return sendJSON(res, 200, { ok: true, ...data });
    }
    if (pathname === '/api/logs/summary' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, ...logSummary(q.date || localDate()) });
    }
    if (pathname === '/api/logs/export' && req.method === 'GET') {
      const type = q.type === 'runtime' ? 'runtime' : 'access';
      const { rows } = collectLogs(type, { ...q, limit: 2000 });
      const date = q.date || localDate();
      writeRuntimeLog({ module: 'logs', action: '导出' + (type === 'access' ? '访问' : '运行') + '日志', status: 'success',
        reason: '格式 ' + (q.format || 'json'), detail: { rows: rows.length, date }, ip });
      if (q.format === 'csv') {
        const keys = ['ip', 'user', 'time', 'method', 'url', 'protocol', 'status', 'bytes', 'referer', 'ua'];
        const headers = type === 'runtime'
          ? ['time', 'level', 'module', 'action', 'status', 'reason', 'duration_ms', 'ip', 'operator']
          : keys;
        const lines = [headers.join(',')].concat(rows.map((r) => headers.map((h) => csvEscape(r[h])).join(',')));
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="' + type + '-' + date + '.csv"',
        });
        return res.end('\uFEFF' + lines.join('\n'));
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + type + '-' + date + '.json"',
      });
      return res.end(JSON.stringify(rows, null, 2));
    }
    if (pathname === '/api/logs' && req.method === 'DELETE') {
      const type = q.type === 'runtime' ? 'runtime' : 'access';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(q.date || '') ? q.date : localDate();
      const file = path.join(LOG_DIR, type + '-' + date + '.jsonl');
      const existed = fs.existsSync(file);
      if (existed) await fsp.unlink(file);
      writeRuntimeLog({ module: 'logs', action: '清空日志', status: 'success',
        detail: { type, date, existed }, ip });
      return sendJSON(res, 200, { ok: true, deleted: existed, type, date });
    }

    // 客户端上报后台操作（用于集中留存服务端运行日志）
    if (pathname === '/api/log/runtime' && req.method === 'POST') {
      const body = await readBody(req);
      const level = ['info', 'warn', 'error'].includes(body.level) ? body.level : undefined;
      const status = ['success', 'failure', 'info'].includes(body.status) ? body.status : 'info';
      const entry = writeRuntimeLog({
        level,
        module: 'admin-' + String(body.module || 'client').slice(0, 24),
        action: String(body.action || '后台操作').slice(0, 160),
        status,
        reason: String(body.reason || '').slice(0, 1000),
        detail: body.detail ?? null,
        duration_ms: body.duration_ms ?? null,
        ip,
        operator: String(body.operator || '-').slice(0, 60),
      });
      return sendJSON(res, 200, { ok: true, entry });
    }

    // 站点资料（白名单：now.md / links.json），写入后自动重建
    if (pathname === '/api/content/meta' && req.method === 'GET') {
      const name = q.file === 'links.json' ? 'links.json' : 'now.md';
      const file = path.join(ROOT, 'src', 'content', name);
      if (!fs.existsSync(file)) return sendJSON(res, 404, { ok: false, error: name + ' 不存在' });
      return sendJSON(res, 200, { ok: true, file: name, content: fs.readFileSync(file, 'utf8') });
    }
    if (pathname === '/api/content/meta' && req.method === 'PUT') {
      const body = await readBody(req);
      const name = body.file === 'links.json' ? 'links.json' : body.file === 'now.md' ? 'now.md' : '';
      if (!name || typeof body.content !== 'string') {
        writeRuntimeLog({ module: 'content', action: '更新站点资料', status: 'failure', reason: '非法文件名或内容为空', ip });
        return sendJSON(res, 400, { ok: false, error: '仅支持 now.md 与 links.json，且内容不能为空' });
      }
      if (name === 'links.json') {
        try { JSON.parse(body.content); } catch (e) {
          writeRuntimeLog({ module: 'content', action: '更新友链', status: 'failure', reason: 'JSON 解析失败：' + e.message, ip });
          return sendJSON(res, 400, { ok: false, error: 'links.json 不是合法 JSON：' + e.message });
        }
      }
      const file = path.join(ROOT, 'src', 'content', name);
      const backup = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      await fsp.writeFile(file, body.content, 'utf8');
      const build = await runBuild('content', '更新站点资料 ' + name);
      if (!build.ok) {
        if (backup === null) await fsp.unlink(file).catch(() => {});
        else await fsp.writeFile(file, backup, 'utf8');
        writeRuntimeLog({ module: 'content', action: '更新站点资料 ' + name, status: 'failure', reason: '构建失败已回滚：' + build.reason, ip });
        return sendJSON(res, 500, { ok: false, error: '构建失败，已回滚', reason: build.reason });
      }
      writeRuntimeLog({ module: 'content', action: '更新站点资料 ' + name, status: 'success', duration_ms: Date.now() - t0, ip });
      return sendJSON(res, 200, { ok: true, file: name, build });
    }

    // 文章列表
    if (pathname === '/api/content/posts' && req.method === 'GET') {
      const files = fs.existsSync(BLOG_DIR) ? fs.readdirSync(BLOG_DIR).filter((f) => f.endsWith('.md')).sort() : [];
      const posts = files.map((f) => {
        const raw = fs.readFileSync(path.join(BLOG_DIR, f), 'utf8');
        const { fm } = parseSimpleFM(raw);
        return { name: f, title: unquote(fm.title) || extractTitleFromName(f), pubDate: fm.pubdate || '', tags: fm.tags || [] };
      });
      return sendJSON(res, 200, { ok: true, posts });
    }

    // 读取任意博客源文件
    if (pathname === '/api/content/read' && req.method === 'GET') {
      const target = safeResolve(BLOG_DIR, q.path || '');
      if (!target) return sendJSON(res, 400, { ok: false, error: '非法文件路径' });
      if (!fs.existsSync(target)) return sendJSON(res, 404, { ok: false, error: '文件不存在' });
      return sendJSON(res, 200, { ok: true, path: q.path, content: fs.readFileSync(target, 'utf8') });
    }

    // 免格式 Markdown 直接导入并立即重建、返回可直接访问的网页地址
    if (pathname === '/api/import/markdown' && req.method === 'POST') {
      const body = await readBody(req);
      const filename = String(body.filename || '未命名.md');
      if (!body.content || typeof body.content !== 'string' || !body.content.trim()) {
        req.__runtimeFailureLogged = true;
        writeRuntimeLog({ module: 'import', action: '导入 Markdown', status: 'failure', reason: '文件内容为空', ip });
        return sendJSON(res, 400, { ok: false, error: '文件内容为空' });
      }
      const normalized = normalizeMarkdown(filename, body.content, body.mtime);
      const targetName = uniqueBlogFilename(normalized.pubDate + '-' + slugify(normalized.title));
      const targetPath = path.join(BLOG_DIR, targetName);
      const finalContent = buildFrontmatter(normalized) + normalized.body.trim() + '\n';
      await fsp.mkdir(BLOG_DIR, { recursive: true });
      await fsp.writeFile(targetPath, finalContent, 'utf8');
      const build = await runBuild('import', '导入《' + normalized.title + '》');
      if (!build.ok) {
        await fsp.unlink(targetPath).catch(() => {});
        req.__runtimeFailureLogged = true;
        writeRuntimeLog({ module: 'import', action: '导入《' + normalized.title + '》', status: 'failure',
          reason: '构建失败已回滚：' + build.reason, detail: { filename: targetName }, ip, duration_ms: Date.now() - t0 });
        return sendJSON(res, 500, { ok: false, error: '构建失败，已回滚导入文件', reason: build.reason });
      }
      const urlPath = '/blog/' + targetName.replace(/\.md$/, '') + '/';
      writeRuntimeLog({ module: 'import', action: '导入《' + normalized.title + '》', status: 'success',
        detail: { filename: targetName, url: urlPath, tags: normalized.tags, warnings: normalized.warnings },
        duration_ms: Date.now() - t0, ip });
      return sendJSON(res, 200, {
        ok: true, filename: targetName, url: urlPath,
        title: normalized.title, description: normalized.description,
        pubDate: normalized.pubDate, tags: normalized.tags,
        warnings: normalized.warnings, build,
      });
    }

    // 写入/更新博客源文件（写作页发布到博客）
    if (pathname === '/api/content/write' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!body.content || !body.path) {
        writeRuntimeLog({ module: 'content', action: '写入文章', status: 'failure', reason: '缺少 path 或 content', ip });
        return sendJSON(res, 400, { ok: false, error: '缺少 path 或 content' });
      }
      const target = safeResolve(BLOG_DIR, body.path);
      if (!target) return sendJSON(res, 400, { ok: false, error: '非法文件路径' });
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, body.content, 'utf8');
      const build = await runBuild('content', '写入《' + path.basename(target) + '》');
      if (!build.ok) {
        await fsp.unlink(target).catch(() => {});
        return sendJSON(res, 500, { ok: false, error: '构建失败已回滚', reason: build.reason });
      }
      const urlPath = '/blog/' + path.basename(target).replace(/\.md$/, '') + '/';
      writeRuntimeLog({ module: 'content', action: '写入文章', status: 'success', detail: { path: body.path, url: urlPath },
        duration_ms: Date.now() - t0, ip });
      return sendJSON(res, 200, { ok: true, url: urlPath, path: body.path, build });
    }

    // 删除博客源文件
    if (pathname === '/api/content' && req.method === 'DELETE') {
      const target = safeResolve(BLOG_DIR, q.path || '');
      if (!target || !fs.existsSync(target)) {
        writeRuntimeLog({ module: 'content', action: '删除文章', status: 'failure', reason: '文件不存在或路径非法', detail: { path: q.path }, ip });
        return sendJSON(res, 404, { ok: false, error: '文件不存在或路径非法' });
      }
      const backup = await fsp.readFile(target, 'utf8');
      await fsp.unlink(target);
      const build = await runBuild('content', '删除《' + path.basename(target) + '》');
      if (!build.ok) {
        await fsp.writeFile(target, backup, 'utf8');
        return sendJSON(res, 500, { ok: false, error: '构建失败已恢复文件', reason: build.reason });
      }
      writeRuntimeLog({ module: 'content', action: '删除文章', status: 'success', detail: { path: q.path },
        duration_ms: Date.now() - t0, ip });
      return sendJSON(res, 200, { ok: true, deleted: q.path, build });
    }

    return sendJSON(res, 404, { ok: false, error: '未知 API：' + pathname });
  } catch (err) {
    const reason = err?.message || String(err);
    req.__runtimeFailureLogged = true;
    writeRuntimeLog({ module: 'api', action: pathname, status: 'failure', reason, duration_ms: Date.now() - t0, ip });
    return sendJSON(res, 400, { ok: false, error: reason });
  }
}

// ────────────────────────── 静态资源服务 ──────────────────────────

async function serveStatic(req, res, url) {
  let decoded;
  try { decoded = decodeURIComponent(url.pathname); } catch {
    return sendText(res, 400, 'Bad Request');
  }
  let rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  // 目录请求映射到 index.html
  let full = safeResolve(DIST, rel);
  if (!full) return sendText(res, 403, 'Forbidden');
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
    full = path.join(full, 'index.html');
    rel = path.posix.join(rel, 'index.html');
  } else if (!path.extname(full)) {
    // /blog/slug 无尾斜杠时尝试 /blog/slug/index.html
    const alt = path.join(full, 'index.html');
    if (fs.existsSync(alt)) full = alt;
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    const notFound = path.join(DIST, '404.html');
    if (fs.existsSync(notFound)) {
      const body = fs.readFileSync(notFound);
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
      return res.end(body);
    }
    return sendText(res, 404, '404 Not Found');
  }
  const data = fs.readFileSync(full);
  const ext = path.extname(full).toLowerCase();
  const isHashed = /_[A-Za-z0-9_-]{8,}\./.test(path.basename(full)) || full.includes('/_astro/');
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': isHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });
  if (req.method === 'HEAD') { res.end(); return data.length; }
  res.end(data);
  return data.length;
}

// ────────────────────────── 主服务 ──────────────────────────

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost')); }
  catch { return sendText(res, 400, 'Bad Request'); }
  const ip = clientIP(req);
  let bytes = 0;
  try {
    if (url.pathname.startsWith('/api/')) {
      bytes = await handleAPI(req, res, url, ip);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      bytes = await serveStatic(req, res, url);
    } else {
      bytes = sendText(res, 405, 'Method Not Allowed');
    }
  } catch (err) {
    const reason = err?.message || String(err);
    writeRuntimeLog({ module: 'http', action: req.method + ' ' + url.pathname, status: 'failure', reason, ip });
    bytes = sendJSON(res, 500, { ok: false, error: reason });
  }
  // 所有响应统一写访问日志；非 2xx 同步记一条 warn/error 运行日志
  writeAccessLog(req, res, bytes);
  if (url.pathname.startsWith('/api/') && res.statusCode >= 400 && !req.__runtimeFailureLogged) {
    writeRuntimeLog({ module: 'api', action: req.method + ' ' + url.pathname, status: 'failure',
      reason: 'HTTP ' + res.statusCode + (res.statusCode === 404 ? '（资源或接口不存在）' : '（请求被拒绝）'), ip });
  } else if (res.statusCode >= 500) {
    writeRuntimeLog({ module: 'http', action: req.method + ' ' + url.pathname, status: 'failure',
      reason: 'HTTP ' + res.statusCode, ip });
  } else if (res.statusCode >= 400) {
    writeRuntimeLog({ module: 'http', action: req.method + ' ' + url.pathname, level: 'warn', status: 'info',
      reason: 'HTTP ' + res.statusCode, ip });
  }
});

fs.mkdirSync(LOG_DIR, { recursive: true });
writeRuntimeLog({ module: 'system', action: '服务启动', status: 'success',
  detail: { version: VERSION, host: HOST, port: PORT, logDir: LOG_DIR, distReady: fs.existsSync(path.join(DIST, 'index.html')) } });

server.listen(PORT, HOST, () => {
  console.log('AURA NODE 服务已启动：http://' + HOST + ':' + PORT);
  console.log('访问日志目录：' + LOG_DIR);
  console.log('健康检查：http://' + HOST + ':' + PORT + '/api/health');
});

function shutdown(signal) {
  writeRuntimeLog({ module: 'system', action: '服务停止', status: 'success', reason: 'signal=' + signal,
    duration_ms: Date.now() - STARTED_AT });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
