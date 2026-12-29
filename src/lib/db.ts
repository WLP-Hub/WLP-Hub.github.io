// AURA NODE 客户端 SQLite 层（sql.js + IndexedDB 持久化）
// 表：users（管理员账号）、drafts（草稿）、logs（操作日志）、kv（配置键值对）
// @ts-ignore - sql.js 无类型声明，Vite 打包其 CJS 入口
import initSqlJs from 'sql.js';

const DB_NAME = 'aura-node-db';
const STORE = 'sqlite';
let db = null;
let SQL = null;

async function loadSQL() {
  if (SQL) return SQL;
  // Vite 打包 sql.js 时可能请求 sql-wasm-browser.wasm；统一指向实际部署的 wasm 文件
  SQL = await initSqlJs({
    locateFile: () => '/sql-wasm/sql-wasm.wasm',
  });
  return SQL;
}

function openIDB() {
  return new Promise<any>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function initDB() {
  if (db) return db;
  const SQLLib = await loadSQL();
  const idb = await openIDB();
  const saved = await new Promise<any>((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get('db');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db = saved instanceof Uint8Array ? new SQLLib.Database(saved) : new SQLLib.Database();
  // 新库建表与旧库增量迁移统一走 migrate（幂等）
  migrate(db);
  await persist();
  return db;
}

function migrate(d) {
  d.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT DEFAULT '',
      content TEXT DEFAULT '',
      tags TEXT DEFAULT '[]',
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT DEFAULT (datetime('now')),
      level TEXT DEFAULT 'info',
      module TEXT DEFAULT 'system',
      action TEXT NOT NULL,
      detail TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    INSERT OR IGNORE INTO kv (key, value) VALUES
      ('site.tagline', '在节点之间构建系统，在字里行间沉淀思考'),
      ('ai.config', '{}');
  `);
  // 旧库兼容：为已存在的 users 表补 algo 列（sha256 = 历史哈希，pbkdf2 = 新哈希）
  try {
    d.run("ALTER TABLE users ADD COLUMN algo TEXT NOT NULL DEFAULT 'sha256'");
  } catch {
    // 列已存在，忽略
  }
}

export async function persist() {
  if (!db) return;
  const data = db.export();
  const idb = await openIDB();
  await new Promise<void>((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(new Uint8Array(data), 'db');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ── 查询便捷方法 ──
// 写操作必须等待持久化完成，避免「已保存」提示后刷新页面丢数据
export async function run(sql, params = []) {
  db.run(sql, params);
  await persist();
}

export function all(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

export function get(sql, params = []) {
  return all(sql, params)[0];
}

// ── 用户：PBKDF2-HMAC-SHA256 加盐（Web Crypto，21 万次迭代） ──
const PBKDF2_ITERATIONS = 210000;

function toHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return toHex(bits);
}

// 仅用于校验 V2.0 及更早版本遗留的 SHA-256 哈希
async function legacyHashPassword(password, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + password));
  return toHex(buf);
}

export async function initAdmin(username, password) {
  const existing = get('SELECT id FROM users LIMIT 1');
  if (existing) throw new Error('管理员已初始化');
  const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPassword(password, salt);
  await run('INSERT INTO users (username, pass_hash, salt, algo) VALUES (?, ?, ?, ?)',
    [username, hash, salt, 'pbkdf2']);
  await addLog('auth', '初始化管理员账户', '用户 ' + username);
  return true;
}

export async function verifyLogin(username, password) {
  const user = get('SELECT * FROM users WHERE username = ?', [username]);
  if (!user) return null;
  const isLegacy = user.algo !== 'pbkdf2';
  const hash = isLegacy
    ? await legacyHashPassword(password, user.salt)
    : await hashPassword(password, user.salt);
  if (hash !== user.pass_hash) return null;
  if (isLegacy) {
    // 旧账号登录成功后自动升级为 PBKDF2
    const upgraded = await hashPassword(password, user.salt);
    await run('UPDATE users SET pass_hash = ?, algo = ? WHERE id = ?', [upgraded, 'pbkdf2', user.id]);
    return { ...user, pass_hash: upgraded, algo: 'pbkdf2' };
  }
  return user;
}

export function hasAdmin() {
  return !!get('SELECT id FROM users LIMIT 1');
}

// ── 草稿（title 字段存 JSON：{title, desc, tagsStr}，content 存正文） ──
// 传入 id 时更新既有草稿，否则新增；返回 id 便于发布后精确删除
export async function saveDraft(meta, content, id = null) {
  const metaStr = JSON.stringify(meta);
  const tagsStr = JSON.stringify(meta.tagsStr || []);
  if (id != null) {
    await run("UPDATE drafts SET title = ?, content = ?, tags = ?, updated_at = datetime('now') WHERE id = ?",
      [metaStr, content, tagsStr, id]);
    return id;
  }
  await run('INSERT INTO drafts (title, content, tags) VALUES (?, ?, ?)',
    [metaStr, content, tagsStr]);
  return get('SELECT last_insert_rowid() AS id').id;
}

export function listDrafts() {
  return all('SELECT * FROM drafts ORDER BY updated_at DESC').map((d) => {
    try {
      const meta = JSON.parse(d.title);
      return { ...d, meta, title: meta.title || '', desc: meta.desc || '', tagsStr: meta.tagsStr || '' };
    } catch {
      return { ...d, meta: {}, title: d.title, desc: '', tagsStr: '' };
    }
  });
}

export async function deleteDraft(id) {
  await run('DELETE FROM drafts WHERE id=?', [id]);
}

// ── 日志 ──
export async function addLog(module, action, detail = '', level = 'info') {
  await run('INSERT INTO logs (module, action, detail, level) VALUES (?, ?, ?, ?)',
    [module, action, detail, level]);
}

export function queryLogs({ kw = '', module = '', level = '', limit = 100 } = {}) {
  let sql = 'SELECT * FROM logs WHERE 1=1';
  const params = [];
  if (kw) { sql += ' AND (action LIKE ? OR detail LIKE ?)'; params.push('%' + kw + '%', '%' + kw + '%'); }
  if (module) { sql += ' AND module = ?'; params.push(module); }
  if (level) { sql += ' AND level = ?'; params.push(level); }
  sql += ' ORDER BY id DESC LIMIT ?';
  params.push(limit);
  return all(sql, params);
}

// ── KV 配置 ──
export function kvGet(key) {
  const row = get('SELECT value FROM kv WHERE key=?', [key]);
  return row ? row.value : null;
}

export async function kvSet(key, value) {
  await run(`INSERT INTO kv (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`, [key, value]);
}

export function kvAll() {
  return all('SELECT key, value, updated_at FROM kv ORDER BY key');
}

// ── 备份（下载 .sqlite 文件 / 从文件恢复） ──
export function exportDB() {
  const data = db.export();
  const blob = new Blob([data], { type: 'application/x-sqlite3' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'aura-node-backup-' + new Date().toISOString().slice(0, 10) + '.sqlite';
  a.click();
  URL.revokeObjectURL(url);
}

export async function importDB(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const SQLLib = await loadSQL();
  const newDb = new SQLLib.Database(buf);
  migrate(newDb);
  db = newDb;
  await persist();
  return true;
}
