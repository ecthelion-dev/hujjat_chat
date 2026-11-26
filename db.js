const path = require('path');
const crypto = require('crypto');
const { saveFile } = require('./storage');

const isPostgres = Boolean(process.env.DATABASE_URL);
let pgPool = null;
let sqliteDb = null;

if (isPostgres) {
  const { Pool } = require('pg');
  pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
} else {
  const { DatabaseSync } = require('node:sqlite');
  sqliteDb = new DatabaseSync(path.join(__dirname, 'portal.db'));
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
}

function nowLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

async function query(sql, params = []) {
  if (isPostgres) {
    const res = await pgPool.query(toPgSql(sql), params);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

async function get(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

async function run(sql, params = []) {
  if (isPostgres) {
    await pgPool.query(toPgSql(sql), params);
    return;
  }
  sqliteDb.prepare(sql).run(...params);
}

async function insertAndGetId(sql, params = []) {
  if (isPostgres) {
    const res = await pgPool.query(`${toPgSql(sql)} RETURNING id`, params);
    return Number(res.rows[0].id);
  }
  const res = sqliteDb.prepare(sql).run(...params);
  return Number(res.lastInsertRowid);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored || '').split(':');
  if (!salt || !key) return false;
  const hashBuffer = crypto.scryptSync(password, salt, 64);
  const keyBuffer = Buffer.from(key, 'hex');
  if (hashBuffer.length !== keyBuffer.length) return false;
  return crypto.timingSafeEqual(hashBuffer, keyBuffer);
}

async function initDb() {
  const pk = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';

  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      id ${pk},
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT 'Xodim',
      role TEXT NOT NULL DEFAULT 'employee',
      avatar_color TEXT NOT NULL DEFAULT '#2563eb',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS folders (
      id ${pk},
      name TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS documents (
      id ${pk},
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      file_name TEXT NOT NULL DEFAULT '',
      stored_name TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      file_size INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL DEFAULT 'new',
      uploaded_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reply_to_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      forwarded_from TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS document_access (
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (document_id, user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS document_reads (
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      viewed_at TEXT,
      downloaded_at TEXT,
      PRIMARY KEY (document_id, user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS comments (
      id ${pk},
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  ];

  for (const stmt of statements) {
    await run(stmt);
  }

  // Safe migration for existing local SQLite DBs
  if (!isPostgres) {
    const cols = new Set((await query('PRAGMA table_info(documents)')).map((c) => c.name));
    if (!cols.has('reply_to_id')) {
      await run('ALTER TABLE documents ADD COLUMN reply_to_id INTEGER REFERENCES documents(id) ON DELETE SET NULL');
    }
    if (!cols.has('forwarded_from')) {
      await run("ALTER TABLE documents ADD COLUMN forwarded_from TEXT NOT NULL DEFAULT ''");
    }
  }

  const row = await get('SELECT COUNT(*) AS count FROM users');
  if (Number(row.count) === 0) {
    await seedInitialData();
  }
}

async function seedInitialData() {
  const now = nowLocal();
  const defaultPass = hashPassword('123456');

  const seedUsers = [
    ['boshliq', defaultPass, 'Alisher Karimov', 'Direktor (Rahbar)', 'admin', '#1d4ed8'],
    ['aziz', defaultPass, 'Azizbek Tursunov', 'Bosh buxgalter', 'employee', '#0f766e'],
    ['malika', defaultPass, 'Malika Rahimova', 'HR menejer', 'employee', '#9333ea'],
    ['jasur', defaultPass, 'Jasur Alimov', 'Sotuv menejeri', 'employee', '#d97706'],
    ['dilnoza', defaultPass, 'Dilnoza Umarova', 'Yurist', 'employee', '#e11d48'],
    ['sardor', defaultPass, 'Sardor Sobirov', 'Loyiha menejeri', 'employee', '#0284c7'],
  ];

  for (const u of seedUsers) {
    await run(
      `INSERT INTO users (username, password_hash, full_name, position, role, avatar_color, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [...u, now]
    );
  }

  const admin = await get('SELECT id FROM users WHERE username = ?', ['boshliq']);
  const folderNames = ['Shartnomalar', 'Buyruqlar', 'Hisobotlar', 'Kadrlar', 'Umumiy'];
  const folderIds = {};
  for (const name of folderNames) {
    folderIds[name] = await insertAndGetId(
      'INSERT INTO folders (name, created_by, created_at) VALUES (?, ?, ?)',
      [name, admin.id, now]
    );
  }

  const sampleContent = 'Xush kelibsiz! Bu HujjatChat umumiy kanali. Istalgan fayl yoki xabarni shu yerga tashlang.';
  const sampleStored = 'sample-welcome.txt';
  await saveFile(Buffer.from(sampleContent, 'utf8'), sampleStored, 'text/plain; charset=utf-8');

  await insertAndGetId(
    `INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by, created_at, updated_at)
     VALUES (?, '', ?, ?, ?, ?, ?, 'all', 'new', ?, ?, ?)`,
    [
      'HujjatChat ishga tushdi!',
      folderIds['Umumiy'],
      'xush-kelibsiz.txt',
      sampleStored,
      'text/plain; charset=utf-8',
      Buffer.byteLength(sampleContent, 'utf8'),
      admin.id,
      now,
      now,
    ]
  );
}

module.exports = {
  isPostgres,
  nowLocal,
  query,
  get,
  run,
  insertAndGetId,
  hashPassword,
  verifyPassword,
  initDb,
};
