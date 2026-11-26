const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { db, UPLOADS_DIR, hashPassword, verifyPassword } = require('./db');

const app = express();
const PORT = process.env.PORT || 3456;

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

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
  // Send initial connected event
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

function getCurrentUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.sid;
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.username, u.full_name, u.position, u.role, u.avatar_color
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);
  return row || null;
}

function requireAuth(req, res, next) {
  const user = getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Avval tizimga kiring.' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Bu amal faqat rahbar (admin) uchun.' });
  }
  next();
}

function canUserAccessDoc(user, doc) {
  // Private 1-on-1 DMs (folder_id IS NULL and visibility === 'selected') are strictly between sender & recipient(s)
  if (!doc.folder_id && doc.visibility === 'selected') {
    if (doc.uploaded_by === user.id) return true;
    const access = db.prepare(
      'SELECT 1 FROM document_access WHERE document_id = ? AND user_id = ?'
    ).get(doc.id, user.id);
    return Boolean(access);
  }
  if (user.role === 'admin') return true;
  if (doc.uploaded_by === user.id) return true;
  if (doc.visibility === 'all') return true;
  const access = db.prepare(
    'SELECT 1 FROM document_access WHERE document_id = ? AND user_id = ?'
  ).get(doc.id, user.id);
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

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(fixFilenameEncoding(file.originalname)).slice(0, 16);
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
});

// ---------------- AUTH ----------------

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Login va parolni kiriting.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase());
  if (!user || !verifyPassword(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Login yoki parol noto‘g‘ri.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, user.id);

  res.setHeader(
    'Set-Cookie',
    `sid=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 30}`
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
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.sid) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(cookies.sid);
  }
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Tizimga kirilmagan.' });
  res.json({ user });
});

app.patch('/api/auth/profile', requireAuth, (req, res) => {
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
    const dbUser = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!current_password || !verifyPassword(String(current_password), dbUser.password_hash)) {
      return res.status(400).json({ error: 'Hozirgi parol noto‘g‘ri.' });
    }
    db.prepare(`
      UPDATE users SET full_name = ?, position = ?, avatar_color = ?, password_hash = ?
      WHERE id = ?
    `).run(cleanName, cleanPos || 'Xodim', nextColor, hashPassword(String(new_password)), req.user.id);
  } else {
    db.prepare(`
      UPDATE users SET full_name = ?, position = ?, avatar_color = ?
      WHERE id = ?
    `).run(cleanName, cleanPos || 'Xodim', nextColor, req.user.id);
  }

  const updated = db.prepare(
    'SELECT id, username, full_name, position, role, avatar_color FROM users WHERE id = ?'
  ).get(req.user.id);

  broadcastUpdate('users');
  res.json({ user: updated });
});

// ---------------- USERS ----------------

app.get('/api/users', requireAuth, (_req, res) => {
  const users = db.prepare(`
    SELECT id, username, full_name, position, role, avatar_color, created_at
    FROM users
    ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id ASC
  `).all();
  res.json({ users });
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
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
    const result = db.prepare(`
      INSERT INTO users (username, password_hash, full_name, position, role, avatar_color)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      cleanUsername,
      hashPassword(String(password)),
      String(full_name).trim(),
      String(position || 'Xodim').trim(),
      userRole,
      avatarColor
    );

    const created = db.prepare(
      'SELECT id, username, full_name, position, role, avatar_color, created_at FROM users WHERE id = ?'
    ).get(Number(result.lastInsertRowid));
    res.status(201).json({ user: created });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Bu login allaqachon band.' });
    }
    res.status(500).json({ error: 'Xodim qo‘shishda xatolik.' });
  }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    return res.status(400).json({ error: 'O‘zingizning akkauntingizni o‘chira olmaysiz.' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ---------------- CHANNELS (FOLDERS) ----------------

function buildAccessMap() {
  const rows = db.prepare('SELECT document_id, user_id FROM document_access').all();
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

app.get('/api/folders', requireAuth, (req, res) => {
  const folders = db.prepare('SELECT id, name, created_by, created_at FROM folders ORDER BY id ASC').all();
  const docs = db.prepare(`
    SELECT d.id, d.folder_id, d.visibility, d.uploaded_by, d.title, d.file_name, d.created_at
    FROM documents d
    ORDER BY d.created_at DESC, d.id DESC
  `).all();

  const accessMap = buildAccessMap();
  const myReads = new Set(
    db.prepare('SELECT document_id FROM document_reads WHERE user_id = ? AND viewed_at IS NOT NULL')
      .all(req.user.id)
      .map((r) => r.document_id)
  );

  const visibleDocs = docs.filter((d) => canUserAccessFast(req.user, d, accessMap));

  const unreadByFolder = {};
  const lastMsgByFolder = {};
  let totalUnread = 0;

  for (const d of visibleDocs) {
    if (!d.folder_id) continue; // DMs are tracked separately from channel counts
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
});

app.post('/api/folders', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Kanal nomini kiriting.' });
  try {
    const result = db.prepare('INSERT INTO folders (name, created_by) VALUES (?, ?)').run(name, req.user.id);
    const folder = db.prepare('SELECT id, name, created_at, created_by FROM folders WHERE id = ?').get(Number(result.lastInsertRowid));
    broadcastUpdate('folders');
    res.status(201).json({ folder: { ...folder, unread_count: 0, last_preview: 'Hali xabar yo‘q', can_delete: true } });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Bunday nomli kanal allaqachon mavjud.' });
    }
    res.status(500).json({ error: 'Kanal yaratishda xatolik.' });
  }
});

app.delete('/api/folders/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const folder = db.prepare('SELECT id, name, created_by FROM folders WHERE id = ?').get(id);
  if (!folder) return res.status(404).json({ error: 'Kanal topilmadi.' });
  if (req.user.role !== 'admin' && folder.created_by !== req.user.id) {
    return res.status(403).json({ error: 'Faqat rahbar yoki kanalni yaratgan xodim o‘chira oladi.' });
  }
  db.prepare('DELETE FROM folders WHERE id = ?').run(id);
  broadcastUpdate('folders');
  res.json({ ok: true });
});

// ---------------- MESSAGES / DOCUMENTS ----------------

function getTargetUsersForDoc(doc) {
  if (doc.visibility === 'all') {
    return db.prepare(`
      SELECT id, username, full_name, position, role, avatar_color
      FROM users
      WHERE id != ?
      ORDER BY id ASC
    `).all(doc.uploaded_by);
  }
  return db.prepare(`
    SELECT u.id, u.username, u.full_name, u.position, u.role, u.avatar_color
    FROM document_access da
    JOIN users u ON u.id = da.user_id
    WHERE da.document_id = ?
    ORDER BY u.id ASC
  `).all(doc.id);
}

app.get('/api/documents', requireAuth, (req, res) => {
  const { folder_id, q, only_files, mark_seen } = req.query;

  const rows = db.prepare(`
    SELECT d.*,
           u.full_name AS uploader_name,
           u.position AS uploader_position,
           u.avatar_color AS uploader_color,
           f.name AS folder_name
    FROM documents d
    JOIN users u ON u.id = d.uploaded_by
    LEFT JOIN folders f ON f.id = d.folder_id
    ORDER BY d.created_at ASC, d.id ASC
  `).all();

  const allUsers = db.prepare('SELECT id, full_name FROM users ORDER BY id ASC').all();
  const userNameById = new Map(allUsers.map((u) => [u.id, u.full_name.split(' ')[0]]));
  const accessMap = buildAccessMap();

  const readRows = db.prepare('SELECT document_id, user_id, viewed_at FROM document_reads WHERE viewed_at IS NOT NULL').all();
  const readsByDoc = new Map();
  for (const r of readRows) {
    let set = readsByDoc.get(r.document_id);
    if (!set) {
      set = new Set();
      readsByDoc.set(r.document_id, set);
    }
    set.add(r.user_id);
  }

  const commentCounts = new Map(
    db.prepare('SELECT document_id, COUNT(*) AS c FROM comments GROUP BY document_id').all().map((r) => [r.document_id, r.c])
  );

  const search = String(q || '').trim().toLowerCase();
  const toMarkSeen = [];
  const filtered = [];

  for (const doc of rows) {
    if (!canUserAccessFast(req.user, doc, accessMap)) continue;
    if (folder_id && String(doc.folder_id) !== String(folder_id)) continue;
    if (only_files === '1' && !doc.file_name) continue;

    if (search) {
      const hay = `${doc.title} ${doc.description} ${doc.file_name} ${doc.uploader_name} ${doc.folder_name || ''}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }

    if (mark_seen === '1' && doc.uploaded_by !== req.user.id) {
      const seenSet = readsByDoc.get(doc.id);
      if (!seenSet || !seenSet.has(req.user.id)) {
        toMarkSeen.push(doc.id);
        if (!seenSet) readsByDoc.set(doc.id, new Set([req.user.id]));
        else seenSet.add(req.user.id);
      }
    }

    filtered.push(doc);
  }

  // Batch mark_seen in a single fast SQLite transaction
  if (toMarkSeen.length > 0) {
    const markStmt = db.prepare(`
      INSERT INTO document_reads (document_id, user_id, viewed_at)
      VALUES (?, ?, datetime('now', 'localtime'))
      ON CONFLICT(document_id, user_id) DO UPDATE SET
        viewed_at = COALESCE(document_reads.viewed_at, datetime('now', 'localtime'))
    `);
    db.exec('BEGIN');
    try {
      for (const docId of toMarkSeen) {
        markStmt.run(docId, req.user.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
    }
  }

  const docById = new Map(rows.map((r) => [r.id, r]));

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
});

app.post('/api/documents', requireAuth, upload.single('file'), (req, res) => {
  const text = String(req.body.text || req.body.title || '').trim();
  const hasFile = Boolean(req.file);

  if (!hasFile && !text) {
    return res.status(400).json({ error: 'Xabar yozing yoki fayl biriktiring.' });
  }

  const originalName = hasFile ? fixFilenameEncoding(req.file.originalname) : '';
  const storedName = hasFile ? req.file.filename : '';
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
      if (hasFile) fs.unlink(req.file.path, () => { });
      return res.status(400).json({ error: 'Kamida bitta xodimni tanlang.' });
    }
  }

  const result = db.prepare(`
    INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by, reply_to_id)
    VALUES (?, '', ?, ?, ?, ?, ?, ?, 'new', ?, ?)
  `).run(
    title,
    folderId,
    originalName,
    storedName,
    mimeType,
    fileSize,
    visibility,
    req.user.id,
    replyToId
  );

  const docId = Number(result.lastInsertRowid);

  if (visibility === 'selected') {
    const insertAccess = db.prepare('INSERT OR IGNORE INTO document_access (document_id, user_id) VALUES (?, ?)');
    for (const uid of recipientIds) {
      insertAccess.run(docId, uid);
    }
  }

  broadcastUpdate('messages');
  res.status(201).json({ id: docId });
});

app.post('/api/documents/:id/forward', requireAuth, (req, res) => {
  const sourceId = Number(req.params.id);
  const src = db.prepare(`
    SELECT d.*, u.full_name AS uploader_name
    FROM documents d
    JOIN users u ON u.id = d.uploaded_by
    WHERE d.id = ?
  `).get(sourceId);

  if (!src) return res.status(404).json({ error: 'Xabar topilmadi.' });
  if (!canUserAccessDoc(req.user, src)) {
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
    const srcPath = path.join(UPLOADS_DIR, src.stored_name);
    if (fs.existsSync(srcPath)) {
      const ext = path.extname(src.file_name || src.stored_name).slice(0, 16);
      newStoredName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      fs.copyFileSync(srcPath, path.join(UPLOADS_DIR, newStoredName));
    }
  }

  const forwardedFrom = src.forwarded_from || src.uploader_name;

  const result = db.prepare(`
    INSERT INTO documents (title, description, folder_id, file_name, stored_name, mime_type, file_size, visibility, status, uploaded_by, forwarded_from)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
  `).run(
    src.title,
    src.description || '',
    folderId,
    src.file_name,
    newStoredName,
    src.mime_type,
    src.file_size,
    visibility,
    req.user.id,
    forwardedFrom
  );

  const newDocId = Number(result.lastInsertRowid);

  if (visibility === 'selected') {
    const insertAccess = db.prepare('INSERT OR IGNORE INTO document_access (document_id, user_id) VALUES (?, ?)');
    for (const uid of recipientIds) {
      insertAccess.run(newDocId, uid);
    }
  }

  broadcastUpdate('messages');
  res.status(201).json({ id: newDocId });
});

app.get('/api/documents/:id', requireAuth, (req, res) => {
  const docId = Number(req.params.id);
  const doc = db.prepare(`
    SELECT d.*,
           u.full_name AS uploader_name,
           u.position AS uploader_position,
           u.avatar_color AS uploader_color,
           f.name AS folder_name
    FROM documents d
    JOIN users u ON u.id = d.uploaded_by
    LEFT JOIN folders f ON f.id = d.folder_id
    WHERE d.id = ?
  `).get(docId);

  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });
  if (!canUserAccessDoc(req.user, doc)) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const targets = getTargetUsersForDoc(doc);
  const reads = db.prepare('SELECT user_id, viewed_at, downloaded_at FROM document_reads WHERE document_id = ?').all(docId);
  const readMap = new Map(reads.map((r) => [r.user_id, r]));

  const readReceipts = targets.map((u) => {
    const rec = readMap.get(u.id);
    return {
      ...u,
      viewed_at: rec?.viewed_at || null,
      downloaded_at: rec?.downloaded_at || null,
    };
  });

  const comments = db.prepare(`
    SELECT c.id, c.body, c.created_at,
           u.id AS user_id, u.full_name, u.position, u.role, u.avatar_color
    FROM comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.document_id = ?
    ORDER BY c.created_at ASC, c.id ASC
  `).all(docId);

  res.json({
    document: doc,
    read_receipts: readReceipts,
    comments,
  });
});

app.delete('/api/documents/:id', requireAuth, (req, res) => {
  const docId = Number(req.params.id);
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });

  if (req.user.role !== 'admin' && doc.uploaded_by !== req.user.id) {
    return res.status(403).json({ error: 'O‘chirish huquqi yo‘q.' });
  }

  db.prepare('DELETE FROM documents WHERE id = ?').run(docId);
  if (doc.stored_name) {
    fs.unlink(path.join(UPLOADS_DIR, doc.stored_name), () => { });
  }
  broadcastUpdate('messages');
  res.json({ ok: true });
});

app.get('/api/documents/:id/download', requireAuth, (req, res) => {
  const docId = Number(req.params.id);
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
  if (!doc || !doc.stored_name) return res.status(404).json({ error: 'Fayl topilmadi.' });
  if (!canUserAccessDoc(req.user, doc)) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const filePath = path.join(UPLOADS_DIR, doc.stored_name);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Fayl diskdan topilmadi.' });
  }

  const inline = req.query.inline === '1';

  if (inline) {
    db.prepare(`
      INSERT INTO document_reads (document_id, user_id, viewed_at)
      VALUES (?, ?, datetime('now', 'localtime'))
      ON CONFLICT(document_id, user_id) DO UPDATE SET
        viewed_at = COALESCE(document_reads.viewed_at, datetime('now', 'localtime'))
    `).run(docId, req.user.id);
  } else {
    db.prepare(`
      INSERT INTO document_reads (document_id, user_id, viewed_at, downloaded_at)
      VALUES (?, ?, datetime('now', 'localtime'), datetime('now', 'localtime'))
      ON CONFLICT(document_id, user_id) DO UPDATE SET
        viewed_at = COALESCE(document_reads.viewed_at, datetime('now', 'localtime')),
        downloaded_at = datetime('now', 'localtime')
    `).run(docId, req.user.id);
  }

  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  const disposition = inline ? 'inline' : 'attachment';
  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`
  );
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/documents/:id/comments', requireAuth, (req, res) => {
  const docId = Number(req.params.id);
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
  if (!doc) return res.status(404).json({ error: 'Topilmadi.' });
  if (!canUserAccessDoc(req.user, doc)) {
    return res.status(403).json({ error: 'Ruxsat yo‘q.' });
  }

  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Izoh matnini yozing.' });

  const result = db.prepare(
    'INSERT INTO comments (document_id, user_id, body) VALUES (?, ?, ?)'
  ).run(docId, req.user.id, body);

  const comment = db.prepare(`
    SELECT c.id, c.body, c.created_at,
           u.id AS user_id, u.full_name, u.position, u.role, u.avatar_color
    FROM comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.id = ?
  `).get(Number(result.lastInsertRowid));

  broadcastUpdate('comments');
  res.status(201).json({ comment });
});

// Single fast mark-seen endpoint for a channel
app.post('/api/channels/mark-seen', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (ids.length === 0) return res.json({ ok: true });
  const markStmt = db.prepare(`
      INSERT INTO document_reads (document_id, user_id, viewed_at)
      VALUES (?, ?, datetime('now', 'localtime'))
      ON CONFLICT(document_id, user_id) DO UPDATE SET
        viewed_at = COALESCE(document_reads.viewed_at, datetime('now', 'localtime'))
    `);
  db.exec('BEGIN');
  try {
    for (const id of ids) markStmt.run(id, req.user.id);
    db.exec('COMMIT');
  } catch {
    db.exec('ROLLBACK');
  }
  res.json({ ok: true });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`HujjatChat ishga tushdi: http://localhost:${PORT}`);
});
