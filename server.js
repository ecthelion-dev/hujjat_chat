const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const storage = require('./storage');

const app = express();
const PORT = process.env.PORT || 3456;

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------- HEALTH CHECK ----------------
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    db: db.isPostgres ? 'postgres' : 'sqlite',
    storage: storage.useSupabaseStorage ? 'supabase' : 'local',
  });
});

// ---------------- REAL-TIME SSE + VERSION BROADCAST ----------------
const sseClients = new Set();
let stateVersion = 1;

function broadcastUpdate(type = 'update', extra = {}) {
  stateVersion++;
  const payload = `data: ${JSON.stringify({ type, v: stateVersion, ts: Date.now(), ...extra })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[key] = val;
  }
  return cookies;
}

async function getCurrentUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.sid;
  if (!token) return null;
  return await db.get(
    `SELECT u.id, u.username, u.full_name, u.position, u.role, u.avatar_color
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ?`,
    [token]
  );
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Avval tizimga kiring.' });
  req.user = user;
  next();
});

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Bu amal faqat rahbar (admin) uchun.' });
  }
  next();
}

async function canUserAccessDoc(user, doc) {
  if (!doc.folder_id && doc.visibility === 'selected') {
    if (doc.uploaded_by === user.id) return true;
    const access = await db.get(
      'SELECT 1 FROM document_access WHERE document_id = ? AND user_id = ?',
      [doc.id, user.id]
    );
    return Boolean(access);
  }
  if (user.role === 'admin') return true;
  if (doc.uploaded_by === user.id) return true;
  if (doc.visibility === 'all') return true;
  const access = await db.get(
    'SELECT 1 FROM document_access WHERE document_id = ? AND user_id = ?',
    [doc.id, user.id]
  );
  return Boolean(access);
}

function fixFilenameEncoding(name) {
  try {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (decoded.includes('\ufffd')) return name;
    return decoded;
  } catch {
    return name;
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.get('/api/version', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ v: stateVersion });
});

app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'connected', v: stateVersion })}\n\n`);

  sseClients.add(res);
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// ---------------- AUTH ----------------

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Login va parolni kiriting.' });
  }
  const user = await db.get('SELECT * FROM users WHERE username = ?', [username.trim().toLowerCase()]);
  if (!user || !db.verifyPassword(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Login yoki parol noto‘g‘ri.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)', [token, user.id, db.nowLocal()]);

  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `sid=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 30}${isHttps ? '; Secure' : ''}`
  );
  res.json({
    user: {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      position: user.position,
      role: user.role,
      avatar_color: user.avatar_color,
    },
  });
}));

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.sid) {
    await db.run('DELETE FROM sessions WHERE token = ?', [cookies.sid]);
  }
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

app.get('/api/auth/me', asyncHandler(async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Tizimga kirilmagan.' });
  res.json({ user });
}));

app.patch('/api/auth/profile', requireAuth, asyncHandler(async (req, res) => {
  const { full_name, position, avatar_color, current_password, new_password } = req.body || {};
  const cleanName = String(full_name || '').trim();
  const cleanPos = String(position || '').trim();
  if (!cleanName) {
    return res.status(400).json({ error: 'Ism-familiya bo‘sh bo‘lmasligi kerak.' });
  }

  const allowedColors = ['#1d4ed8', '#0f766e', '#9333ea', '#d97706', '#e11d48', '#0284c7', '#4f46e5', '#059669'];
  const nextColor = allowedColors.includes(avatar_color) ? avatar_color : req.user.avatar_color;

  if (new_password && String(new_password).trim().length > 0) {
    if (String(new_password).length < 4) {
      return res.status(400).json({ error: 'Yangi parol kamida 4 ta belgidan iborat bo‘lsin.' });
    }
    const dbUser = await db.get('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!current_password || !db.verifyPassword(String(current_password), dbUser.password_hash)) {
      return res.status(400).json({ error: 'Hozirgi parol noto‘g‘ri.' });
    }
    await db.run(
      'UPDATE users SET full_name = ?, position = ?, avatar_color = ?, password_hash = ? WHERE id = ?',
      [cleanName, cleanPos || 'Xodim', nextColor, db.hashPassword(String(new_password)), req.user.id]
    );
  } else {
    await db.run(
      'UPDATE users SET full_name = ?, position = ?, avatar_color = ? WHERE id = ?',
      [cleanName, cleanPos || 'Xodim', nextColor, req.user.id]
    );
  }

  const updated = await db.get(
    'SELECT id, username, full_name, position, role, avatar_color FROM users WHERE id = ?',
    [req.user.id]
  );

  broadcastUpdate('users');
  res.json({ user: updated });
}));

// ---------------- USERS ----------------

app.get('/api/users', requireAuth, asyncHandler(async (_req, res) => {
  const users = await db.query(`
    SELECT id, username, full_name, position, role, avatar_color, created_at
    FROM users
    ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id ASC
  `);
  res.json({ users });
}));

app.post('/api/users', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const { username, password, full_name, position, role } = req.body || {};
  if (!username || !password || !full_name) {
    return res.status(400).json({ error: 'Ism, login va parol majburiy.' });
  }
  const cleanUsername = String(username).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (cleanUsername.length < 2) {
    return res.status(400).json({ error: 'Login kamida 2 ta lotin harf yoki raqamdan iborat bo‘lsin.' });
  }
  if (String(password).length < 4) {
    return res.status(400).json({ error: 'Parol kamida 4 ta belgidan iborat bo‘lsin.' });
  }

  const colors = ['#1d4ed8', '#0f766e', '#9333ea', '#d97706', '#e11d48', '#0284c7', '#4f46e5', '#059669'];
  const avatarColor = colors[Math.floor(Math.random() * colors.length)];
  const userRole = role === 'admin' ? 'admin' : 'employee';

  try {
    const newId = await db.insertAndGetId(
      `INSERT INTO users (username, password_hash, full_name, position, role, avatar_color, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [cleanUsername, db.hashPassword(String(password)), String(full_name).trim(), String(position || 'Xodim').trim(), userRole, avatarColor, db.nowLocal()]
    );

    const created = await db.get(
      'SELECT id, username, full_name, position, role, avatar_color, created_at FROM users WHERE id = ?',
      [newId]
    );
    broadcastUpdate('users');
    res.status(201).json({ user: created });
  } catch (err) {
    if (String(err.message).toLowerCase().includes('unique') || err.code === '23505') {
      return res.status(409).json({ error: 'Bu login allaqachon band.' });
    }
    throw err;
  }
}));

app.delete('/api/users/:id', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    return res.status(400).json({ error: 'O‘zingizning akkauntingizni o‘chira olmaysiz.' });
  }
  await db.run('DELETE FROM users WHERE id = ?', [id]);
  broadcastUpdate('users');
  res.json({ ok: true });
}));

// ---------------- CHANNELS (FOLDERS) ----------------

async function buildAccessMap() {
  const rows = await db.query('SELECT document_id, user_id FROM document_access');
  const map = new Map();
  for (const r of rows) {
    let set = map.get(r.document_id);
    if (!set) {
      set = new Set();
      map.set(r.document_id, set);
    }
    set.add(r.user_id);
  }
  return map;
}

function canUserAccessFast(user, doc, accessMap) {
  if (!doc.folder_id && doc.visibility === 'selected') {
    if (doc.uploaded_by === user.id) return true;
    return Boolean(accessMap.get(doc.id)?.has(user.id));
  }
  if (user.role === 'admin') return true;
  if (doc.uploaded_by === user.id) return true;
  if (doc.visibility === 'all') return true;
  return Boolean(accessMap.get(doc.id)?.has(user.id));
}

app.get('/api/folders', requireAuth, asyncHandler(async (req, res) => {
  const [folders, docs, accessMap, readRows] = await Promise.all([
    db.query('SELECT id, name, created_by, created_at FROM folders ORDER BY id ASC'),
    db.query(`
      SELECT d.id, d.folder_id, d.visibility, d.uploaded_by, d.title, d.file_name, d.created_at
      FROM documents d
      ORDER BY d.created_at DESC, d.id DESC
    `),
    buildAccessMap(),
    db.query('SELECT document_id FROM document_reads WHERE user_id = ? AND viewed_at IS NOT NULL', [req.user.id]),
  ]);

  const myReads = new Set(readRows.map((r) => r.document_id));
  const visibleDocs = docs.filter((d) => canUserAccessFast(req.user, d, accessMap));

  const unreadByFolder = {};
  const lastMsgByFolder = {};
  let totalUnread = 0;

  for (const d of visibleDocs) {
    if (!d.folder_id) continue;
    const isUnread = d.uploaded_by !== req.user.id && !myReads.has(d.id);
    if (isUnread) {
      totalUnread++;
      unreadByFolder[d.folder_id] = (unreadByFolder[d.folder_id] || 0) + 1;
    }
    if (!lastMsgByFolder[d.folder_id]) {
      lastMsgByFolder[d.folder_id] = {
        preview: d.file_name ? `📎 ${d.file_name}` : d.title,
        time: d.created_at,
      };
    }
  }

  res.json({
    total_count: visibleDocs.length,
    total_unread: totalUnread,
    folders: folders.map((f) => ({
      ...f,
      unread_count: unreadByFolder[f.id] || 0,
      last_preview: lastMsgByFolder[f.id]?.preview || 'Hali xabar yo‘q',
      last_time: lastMsgByFolder[f.id]?.time || null,
      can_delete: req.user.role === 'admin' || f.created_by === req.user.id,
    })),
  });
}));

app.post('/api/folders', requireAuth, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Kanal nomini kiriting.' });
  try {
    const id = await db.insertAndGetId(
      'INSERT INTO folders (name, created_by, created_at) VALUES (?, ?, ?)',
      [name, req.user.id, db.nowLocal()]
    );
    const folder = await db.get('SELECT id, name, created_at, created_by FROM folders WHERE id = ?', [id]);
    broadcastUpdate('folders');
    res.status(201).json({ folder: { ...folder, unread_count: 0, last_preview: 'Hali xabar yo‘q', can_delete: true } });
  } catch (err) {
    if (String(err.message).toLowerCase().includes('unique') || err.code === '23505') {
      return res.status(409).json({ error: 'Bunday nomli kanal allaqachon mavjud.' });
    }
    throw err;
  }
}));

app.delete('/api/folders/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const folder = await db.get('SELECT id, name, created_by FROM folders WHERE id = ?', [id]);
  if (!folder) return res.status(404).json({ error: 'Kanal topilmadi.' });
  if (req.user.role !== 'admin' && folder.created_by !== req.user.id) {
    return res.status(403).json({ error: 'Faqat rahbar yoki kanalni yaratgan xodim o‘chira oladi.' });
  }
  await db.run('DELETE FROM folders WHERE id = ?', [id]);
  broadcastUpdate('folders');
  res.json({ ok: true });
}));

// ---------------- MESSAGES / DOCUMENTS ----------------

async function getTargetUsersForDoc(doc) {
  if (doc.visibility === 'all') {
    return await db.query(
      `SELECT id, username, full_name, position, role, avatar_color
       FROM users
       WHERE id != ?
       ORDER BY id ASC`,
      [doc.uploaded_by]
    );
  }
  return await db.query(
    `SELECT u.id, u.username, u.full_name, u.position, u.role, u.avatar_color
     FROM document_access da
     JOIN users u ON u.id = da.user_id
     WHERE da.document_id = ?
     ORDER BY u.id ASC`,
    [doc.id]
  );
}

app.get('/api/documents', requireAuth, asyncHandler(async (req, res) => {
  const { folder_id, q, only_files } = req.query;

  const [rows, allUsers, accessMap, readRows, commentCountRows] = await Promise.all([
    db.query(`
      SELECT d.*,
             u.full_name AS uploader_name,
             u.position AS uploader_position,
             u.avatar_color AS uploader_color,
             f.name AS folder_name
      FROM documents d
      JOIN users u ON u.id = d.uploaded_by
      LEFT JOIN folders f ON f.id = d.folder_id
      ORDER BY d.created_at ASC, d.id ASC
    `),
    db.query('SELECT id, full_name FROM users ORDER BY id ASC'),
    buildAccessMap(),
    db.query('SELECT document_id, user_id FROM document_reads WHERE viewed_at IS NOT NULL'),
    db.query('SELECT document_id, COUNT(*) AS c FROM comments GROUP BY document_id'),
  ]);

  const userNameById = new Map(allUsers.map((u) => [u.id, u.full_name.split(' ')[0]]));
  const readsByDoc = new Map();
  for (const r of readRows) {
    let set = readsByDoc.get(r.document_id);
    if (!set) {
      set = new Set();
      readsByDoc.set(r.document_id, set);
    }
    set.add(r.user_id);
  }
  const commentCounts = new Map(commentCountRows.map((r) => [r.document_id, Number(r.c)]));
  const docById = new Map(rows.map((r) => [r.id, r]));

  const search = String(q || '').trim().toLowerCase();
  const filtered = [];

  for (const doc of rows) {
    if (!canUserAccessFast(req.user, doc, accessMap)) continue;
    if (folder_id && String(doc.folder_id) !== String(folder_id)) continue;
    if (only_files === '1' && !doc.file_name) continue;
    if (search) {
      const hay = `${doc.title} ${doc.description} ${doc.file_name} ${doc.uploader_name} ${doc.folder_name || ''}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }
    filtered.push(doc);
  }

  const enriched = filtered.map((doc) => {
    const targetIds =
      doc.visibility === 'all'
        ? allUsers.filter((u) => u.id !== doc.uploaded_by).map((u) => u.id)
        : Array.from(accessMap.get(doc.id) || []);

    const seenSet = readsByDoc.get(doc.id);
    let readCount = 0;
    if (seenSet) {
      for (const tid of targetIds) {
        if (seenSet.has(tid)) readCount++;
      }
    }

    let replyTo = null;
    if (doc.reply_to_id) {
      const parent = docById.get(doc.reply_to_id);
      if (parent && canUserAccessFast(req.user, parent, accessMap)) {
        replyTo = {
          id: parent.id,
          uploader_name: parent.uploader_name,
          preview: parent.file_name ? `📎 ${parent.file_name}` : parent.title,
        };
      }
    }

    return {
      ...doc,
      reply_to: replyTo,
      comment_count: commentCounts.get(doc.id) || 0,
      target_count: targetIds.length,
      read_count: readCount,
      is_unread: doc.uploaded_by !== req.user.id && !(seenSet && seenSet.has(req.user.id)),
      can_delete: req.user.role === 'admin' || doc.uploaded_by === req.user.id,
      recipient_ids: doc.visibility === 'selected' ? targetIds : [],
      recipient_names: doc.visibility === 'selected' ? targetIds.map((id) => userNameById.get(id) || '') : [],
    };
  });

  res.json({ documents: enriched });
}));

app.post('/api/documents', requireAuth, upload.single('file'), asyncHandler(async (req, res) => {
  const text = String(req.body.text || req.body.title || '').trim();
  const hasFile = Boolean(req.file);

  if (!hasFile && !text) {
    return res.status(400).json({ error: 'Xabar yozing yoki fayl biriktiring.' });
  }

  const originalName = hasFile ? fixFilenameEncoding(req.file.originalname) : '';
  const ext = hasFile ? path.extname(originalName).slice(0, 16) : '';
  const storedName = hasFile ? `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}` : '';
  const mimeType = hasFile ? (req.file.mimetype || 'application/octet-stream') : 'text/plain';
  const fileSize = hasFile ? req.file.size : 0;

  const title = text || originalName;
  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  const visibility = req.body.visibility === 'selected' ? 'selected' : 'all';
  const replyToId = req.body.reply_to_id ? Number(req.body.reply_to_id) : null;

  let recipientIds = [];
  if (visibility === 'selected') {
    try {
      const parsed = JSON.parse(req.body.recipient_ids || '[]');
      if (Array.isArray(parsed)) {
        recipientIds = parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      }
    } catch {
      recipientIds = [];
    }
    if (recipientIds.length === 0) {
      return res.status(400).json({ error: 'Kamida bitta xodimni tanlang.' });
    }
  }

  if (hasFile) {
    await storage.saveFile(req.file.buffer, storedName, mimeType);
  }

  const now = db.nowLocal();
  const docId = await db.insertAndGetId(
    `INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by, reply_to_id, created_at, updated_at)
     VALUES (?, '', ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
    [title, folderId, originalName, storedName, mimeType, fileSize, visibility, req.user.id, replyToId, now, now]
  );

  if (visibility === 'selected') {
    for (const uid of recipientIds) {
      await db.run(
        'INSERT INTO document_access (document_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
        [docId, uid]
      );
    }
  }

  broadcastUpdate('messages');
  res.status(201).json({ id: docId });
}));

app.post('/api/documents/:id/forward', requireAuth, asyncHandler(async (req, res) => {
  const sourceId = Number(req.params.id);
  const src = await db.get(
    `SELECT d.*, u.full_name AS uploader_name
     FROM documents d
     JOIN users u ON u.id = d.uploaded_by
     WHERE d.id = ?`,
    [sourceId]
  );

  if (!src) return res.status(404).json({ error: 'Xabar topilmadi.' });
  if (!(await canUserAccessDoc(req.user, src))) {
    return res.status(403).json({ error: 'Bu xabarni uzatish huquqi yo‘q.' });
  }

  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  const visibility = req.body.visibility === 'selected' ? 'selected' : 'all';
  const recipientIds = Array.isArray(req.body.recipient_ids)
    ? req.body.recipient_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  if (visibility === 'selected' && recipientIds.length === 0) {
    return res.status(400).json({ error: 'Kamida bitta xodimni tanlang.' });
  }

  let newStoredName = '';
  if (src.stored_name) {
    const ext = path.extname(src.file_name || src.stored_name).slice(0, 16);
    newStoredName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    const copied = await storage.copyFile(src.stored_name, newStoredName, src.mime_type);
    if (!copied) newStoredName = '';
  }

  const forwardedFrom = src.forwarded_from || src.uploader_name;
  const now = db.nowLocal();

  const newDocId = await db.insertAndGetId(
    `INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by, forwarded_from, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
    [src.title, src.description || '', folderId, src.file_name, newStoredName, src.mime_type, src.file_size, visibility, req.user.id, forwardedFrom, now, now]
  );

  if (visibility === 'selected') {
    for (const uid of recipientIds) {
      await db.run(
        'INSERT INTO document_access (document_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
        [newDocId, uid]
      );
    }
  }

  broadcastUpdate('messages');
  res.status(201).json({ id: newDocId });
}));

app.get('/api/documents/:id', requireAuth, asyncHandler(async (req, res) => {
  const docId = Number(req.params.id);
  const doc = await db.get(
    `SELECT d.*,
            u.full_name AS uploader_name,
            u.position AS uploader_position,
            u.avatar_color AS uploader_color,
            f.name AS folder_name
     FROM documents d
     JOIN users u ON u.id = d.uploaded_by
     LEFT JOIN folders f ON f.id = d.folder_id
     WHERE d.id = ?`,
    [docId]
  );

  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });
  if (!(await canUserAccessDoc(req.user, doc))) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const [targets, reads, comments] = await Promise.all([
    getTargetUsersForDoc(doc),
    db.query('SELECT user_id, viewed_at, downloaded_at FROM document_reads WHERE document_id = ?', [docId]),
    db.query(
      `SELECT c.id, c.body, c.created_at,
              u.id AS user_id, u.full_name, u.position, u.role, u.avatar_color
       FROM comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.document_id = ?
       ORDER BY c.created_at ASC, c.id ASC`,
      [docId]
    ),
  ]);

  const readMap = new Map(reads.map((r) => [r.user_id, r]));
  const readReceipts = targets.map((u) => {
    const rec = readMap.get(u.id);
    return {
      ...u,
      viewed_at: rec?.viewed_at || null,
      downloaded_at: rec?.downloaded_at || null,
    };
  });

  res.json({ document: doc, read_receipts: readReceipts, comments });
}));

app.delete('/api/documents/:id', requireAuth, asyncHandler(async (req, res) => {
  const docId = Number(req.params.id);
  const doc = await db.get('SELECT * FROM documents WHERE id = ?', [docId]);
  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });

  if (req.user.role !== 'admin' && doc.uploaded_by !== req.user.id) {
    return res.status(403).json({ error: 'O‘chirish huquqi yo‘q.' });
  }

  await db.run('DELETE FROM documents WHERE id = ?', [docId]);
  if (doc.stored_name) {
    await storage.deleteFile(doc.stored_name);
  }
  broadcastUpdate('messages');
  res.json({ ok: true });
}));

app.get('/api/documents/:id/download', requireAuth, asyncHandler(async (req, res) => {
  const docId = Number(req.params.id);
  const doc = await db.get('SELECT * FROM documents WHERE id = ?', [docId]);
  if (!doc || !doc.stored_name) return res.status(404).json({ error: 'Fayl topilmadi.' });
  if (!(await canUserAccessDoc(req.user, doc))) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const buffer = await storage.getFileBuffer(doc.stored_name);
  if (!buffer) return res.status(404).json({ error: 'Fayl saqlash joyidan topilmadi.' });

  const inline = req.query.inline === '1';
  const now = db.nowLocal();

  if (inline) {
    await db.run(
      `INSERT INTO document_reads (document_id, user_id, viewed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(document_id, user_id) DO UPDATE SET
         viewed_at = COALESCE(document_reads.viewed_at, EXCLUDED.viewed_at)`,
      [docId, req.user.id, now]
    );
  } else {
    await db.run(
      `INSERT INTO document_reads (document_id, user_id, viewed_at, downloaded_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(document_id, user_id) DO UPDATE SET
         viewed_at = COALESCE(document_reads.viewed_at, EXCLUDED.viewed_at),
         downloaded_at = EXCLUDED.downloaded_at`,
      [docId, req.user.id, now, now]
    );
  }

  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  const disposition = inline ? 'inline' : 'attachment';
  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`
  );
  res.send(buffer);
}));

app.post('/api/documents/:id/comments', requireAuth, asyncHandler(async (req, res) => {
  const docId = Number(req.params.id);
  const doc = await db.get('SELECT * FROM documents WHERE id = ?', [docId]);
  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });
  if (!(await canUserAccessDoc(req.user, doc))) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Izoh matnini yozing.' });

  const id = await db.insertAndGetId(
    'INSERT INTO comments (document_id, user_id, body, created_at) VALUES (?, ?, ?, ?)',
    [docId, req.user.id, body, db.nowLocal()]
  );

  const comment = await db.get(
    `SELECT c.id, c.body, c.created_at,
            u.id AS user_id, u.full_name, u.position, u.role, u.avatar_color
     FROM comments c
     JOIN users u ON u.id = c.user_id
     WHERE c.id = ?`,
    [id]
  );

  broadcastUpdate('comments');
  res.status(201).json({ comment });
}));

app.post('/api/channels/mark-seen', requireAuth, asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (ids.length === 0) return res.json({ ok: true });

  const now = db.nowLocal();
  await Promise.all(
    ids.map((id) =>
      db.run(
        `INSERT INTO document_reads (document_id, user_id, viewed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(document_id, user_id) DO UPDATE SET
           viewed_at = COALESCE(document_reads.viewed_at, EXCLUDED.viewed_at)`,
        [id, req.user.id, now]
      )
    )
  );
  res.json({ ok: true });
}));

app.use((err, _req, res, _next) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'Ichki server xatoligi yuz berdi.' });
});

async function start() {
  await storage.ensureStorageReady();
  await db.initDb();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `HujjatChat ishga tushdi: http://localhost:${PORT} (DB: ${db.isPostgres ? 'PostgreSQL' : 'SQLite'}, Storage: ${storage.useSupabaseStorage ? 'Supabase' : 'Local'})`
    );
  });
}

start().catch((err) => {
  console.error('Failed to start HujjatChat:', err);
  process.exit(1);
});
