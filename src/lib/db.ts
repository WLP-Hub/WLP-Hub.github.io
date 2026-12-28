// AURA NODE 客户端 SQLite 层（sql.js + IndexedDB 持久化）
// 表：users（管理员账号）、drafts（草稿）、logs（操作日志）、kv（配置键值对）
const DB_NAME = 'aura-node-db';
const STORE = 'sqlite';
let db = null;
let SQL = null;

async function loadSQL() {
  if (SQL) return SQL;
  // @ts-ignore - window.initSqlJs 由 public/sql-wasm/sql-wasm.js 提供
  await import(/* @vite-ignore */ '/sql-wasm/sql-wasm.js');
  // @ts-ignore
  SQL = await window.initSqlJs({
    locateFile: (file) => '/sql-wasm/' + file,
  });
  return SQL;
}

function openIDB() {
  return new Promise((resolve, reject) => {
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
  const saved = await new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get('db');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (saved instanceof Uint8Array) {
    db = new SQLLib.Database(saved);
  } else {
    db = new SQLLib.Database();
    migrate(db);
    await persist();
  }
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
}

export async function persist() {
  if (!db) return;
  const data = db.export();
  const idb = await openIDB();
  await new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(new Uint8Array(data), 'db');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ── 查询便捷方法 ──
export function run(sql, params = []) {
  db.run(sql, params);
  return persist();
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

// ── 用户：SHA-256 加盐（Web Crypto，无后端环境下的合理选择） ──
export async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(salt + password));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function initAdmin(username, password) {
  const existing = get('SELECT id FROM users LIMIT 1');
  if (existing) throw new Error('管理员已初始化');
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const hash = await hashPassword(password, salt);
  run('INSERT INTO users (username, pass_hash, salt) VALUES (?, ?, ?)', [username, hash, salt]);
  await addLog('auth', '初始化管理员账户', '用户 ' + username);
  return true;
}

export async function verifyLogin(username, password) {
  const user = get('SELECT * FROM users WHERE username = ?', [username]);
  if (!user) return null;
  const hash = await hashPassword(password, user.salt);
  return hash === user.pass_hash ? user : null;
}

export function hasAdmin() {
  return !!get('SELECT id FROM users LIMIT 1');
}

// ── 草稿（title 字段存 JSON：{title, desc, tagsStr}，content 存正文） ──
export function saveDraft(meta, content) {
  const metaStr = JSON.stringify(meta);
  const existing = get('SELECT id FROM drafts ORDER BY updated_at DESC LIMIT 1');
  if (existing && !existing.title) {
    run('DELETE FROM drafts WHERE id=?', [existing.id]);
  }
  run('INSERT INTO drafts (title, content, tags) VALUES (?, ?, ?)',
    [metaStr, content, JSON.stringify(meta.tagsStr || [])]);
  return true;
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

export function deleteDraft(id) {
  run('DELETE FROM drafts WHERE id=?', [id]);
}

// ── 日志 ──
export async function addLog(module, action, detail = '', level = 'info') {
  run('INSERT INTO logs (module, action, detail, level) VALUES (?, ?, ?, ?)',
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
  run(`INSERT INTO kv (key, value, updated_at) VALUES (?, ?, datetime('now'))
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
