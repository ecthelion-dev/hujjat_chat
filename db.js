const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'portal.db');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':');
  if (!salt || !key) return false;
  const hashBuffer = crypto.scryptSync(password, salt, 64);
  const keyBuffer = Buffer.from(key, 'hex');
  if (hashBuffer.length !== keyBuffer.length) return false;
  return crypto.timingSafeEqual(hashBuffer, keyBuffer);
}

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT 'Xodim',
      role TEXT NOT NULL DEFAULT 'employee',
      avatar_color TEXT NOT NULL DEFAULT '#2563eb',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      file_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      file_size INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL DEFAULT 'new',
      uploaded_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS document_access (
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (document_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS document_reads (
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      viewed_at TEXT,
      downloaded_at TEXT,
      PRIMARY KEY (document_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
  `);

  // Safe schema migrations for reply & forward columns
  const cols = new Set(db.prepare('PRAGMA table_info(documents)').all().map((c) => c.name));
  if (!cols.has('reply_to_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN reply_to_id INTEGER REFERENCES documents(id) ON DELETE SET NULL');
  }
  if (!cols.has('forwarded_from')) {
    db.exec("ALTER TABLE documents ADD COLUMN forwarded_from TEXT NOT NULL DEFAULT ''");
  }

  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount === 0) {
    seedInitialData();
  }
}

function seedInitialData() {
  const defaultPass = hashPassword('123456');
  const insertUser = db.prepare(`
    INSERT INTO users (username, password_hash, full_name, position, role, avatar_color)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const seedUsers = [
    ['boshliq', defaultPass, 'Alisher Karimov', 'Direktor (Rahbar)', 'admin', '#1d4ed8'],
    ['aziz', defaultPass, 'Azizbek Tursunov', 'Bosh buxgalter', 'employee', '#0f766e'],
    ['malika', defaultPass, 'Malika Rahimova', 'HR menejer', 'employee', '#9333ea'],
    ['jasur', defaultPass, 'Jasur Alimov', 'Sotuv menejeri', 'employee', '#d97706'],
    ['dilnoza', defaultPass, 'Dilnoza Umarova', 'Yurist', 'employee', '#e11d48'],
    ['sardor', defaultPass, 'Sardor Sobirov', 'Loyiha menejeri', 'employee', '#0284c7'],
  ];

  for (const u of seedUsers) {
    insertUser.run(...u);
  }

  const admin = db.prepare('SELECT id FROM users WHERE username = ?').get('boshliq');
  const aziz = db.prepare('SELECT id FROM users WHERE username = ?').get('aziz');
  const dilnoza = db.prepare('SELECT id FROM users WHERE username = ?').get('dilnoza');

  const insertFolder = db.prepare('INSERT INTO folders (name, created_by) VALUES (?, ?)');
  const folderNames = ['Shartnomalar', 'Buyruqlar', 'Hisobotlar', 'Kadrlar', 'Umumiy'];
  const folderIds = {};
  for (const name of folderNames) {
    const res = insertFolder.run(name, admin.id);
    folderIds[name] = Number(res.lastInsertRowid);
  }

  // Create two sample files so the portal is ready to explore immediately
  const sample1Name = 'sample-ish-rejasi.txt';
  const sample1Content = [
    '2026-YIL 4-CHORAK ISH REJASI',
    '============================',
    '',
    '1. Barcha bo‘limlar oylik hisobotlarni har oyning 5-sanasigacha portalga yuklashi shart.',
    '2. Yangi mijozlar bilan shartnomalar yurist (Dilnoza) va buxgalter (Azizbek) tomonidan tekshiriladi.',
    '3. Muhim buyruqlar faqat Hujjatlar Portalida e’lon qilinadi.',
    '',
    'Rahbar: Alisher Karimov',
  ].join('\n');
  fs.writeFileSync(path.join(UPLOADS_DIR, sample1Name), sample1Content, 'utf8');

  const sample2Name = 'sample-shartnoma-shabloni.txt';
  const sample2Content = [
    'XIZMAT KO‘RSATISH SHARTNOMASI (SHABLON)',
    '========================================',
    '',
    '1. Tomonlar: Buyurtmachi va Ijrochi.',
    '2. To‘lov shartlari: 50% oldindan, 50% ish topshirilgandan keyin.',
    '3. Muddat: 30 kalendar kun.',
    '',
    'Eslatma: Ushbu shablon faqat Buxgalteriya va Yurist uchun mo‘ljallangan.',
  ].join('\n');
  fs.writeFileSync(path.join(UPLOADS_DIR, sample2Name), sample2Content, 'utf8');

  const insertDoc = db.prepare(`
    INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const doc1 = insertDoc.run(
    '2026-yil 4-chorak ish rejasi',
    'Barcha xodimlar tanishib chiqishi shart. Savollar bo‘lsa izohda yozing.',
    folderIds['Buyruqlar'],
    '4-chorak-ish-rejasi.txt',
    sample1Name,
    'text/plain; charset=utf-8',
    Buffer.byteLength(sample1Content, 'utf8'),
    'all',
    'approved',
    admin.id
  );

  const doc2 = insertDoc.run(
    'Yangi hamkor shartnoma shabloni',
    'Faqat yurist va buxgalter tekshirib, izoh qoldirishi uchun.',
    folderIds['Shartnomalar'],
    'shartnoma-shabloni-2026.txt',
    sample2Name,
    'text/plain; charset=utf-8',
    Buffer.byteLength(sample2Content, 'utf8'),
    'selected',
    'new',
    admin.id
  );

  const doc2Id = Number(doc2.lastInsertRowid);
  const insertAccess = db.prepare('INSERT INTO document_access (document_id, user_id) VALUES (?, ?)');
  insertAccess.run(doc2Id, aziz.id);
  insertAccess.run(doc2Id, dilnoza.id);

  // Add a sample read & comment on doc1
  const doc1Id = Number(doc1.lastInsertRowid);
  db.prepare(`
    INSERT INTO document_reads (document_id, user_id, viewed_at, downloaded_at)
    VALUES (?, ?, datetime('now', 'localtime', '-20 minutes'), datetime('now', 'localtime', '-18 minutes'))
  `).run(doc1Id, aziz.id);

  db.prepare(`
    INSERT INTO comments (document_id, user_id, body)
    VALUES (?, ?, ?)
  `).run(doc1Id, aziz.id, 'Tanishib chiqdim, hisobotlar jadvalini tayyorlayapman.');
}

initDb();

module.exports = {
  db,
  UPLOADS_DIR,
  hashPassword,
  verifyPassword,
};
