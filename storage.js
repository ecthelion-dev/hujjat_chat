const fs = require('fs');
const path = require('path');

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = process.env.SUPABASE_BUCKET || 'uploads';

const useSupabaseStorage = Boolean(SUPABASE_URL && SUPABASE_KEY);

if (!useSupabaseStorage && !fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function supabaseHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${SUPABASE_KEY}`,
    apikey: SUPABASE_KEY,
    ...extra,
  };
}

async function ensureStorageReady() {
  if (!useSupabaseStorage) return;
  try {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket/${BUCKET}`, {
      headers: supabaseHeaders(),
    });
    if (res.ok) return;
    await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
    });
  } catch (err) {
    console.error('Supabase Storage bucket check warning:', err.message);
  }
}

async function saveFile(buffer, storedName, mimeType = 'application/octet-stream') {
  if (!useSupabaseStorage) {
    fs.writeFileSync(path.join(UPLOADS_DIR, storedName), buffer);
    return;
  }
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(storedName)}`,
    {
      method: 'POST',
      headers: supabaseHeaders({
        'Content-Type': mimeType || 'application/octet-stream',
        'x-upsert': 'true',
      }),
      body: buffer,
    }
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase fayl yuklashda xatolik (${res.status}): ${text}`);
  }
}

async function getFileBuffer(storedName) {
  if (!useSupabaseStorage) {
    const p = path.join(UPLOADS_DIR, storedName);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p);
  }
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/authenticated/${BUCKET}/${encodeURIComponent(storedName)}`,
    { headers: supabaseHeaders() }
  );
  if (!res.ok) return null;
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

async function copyFile(srcStoredName, destStoredName, mimeType = 'application/octet-stream') {
  const buf = await getFileBuffer(srcStoredName);
  if (!buf) return false;
  await saveFile(buf, destStoredName, mimeType);
  return true;
}

async function deleteFile(storedName) {
  if (!storedName) return;
  if (!useSupabaseStorage) {
    fs.unlink(path.join(UPLOADS_DIR, storedName), () => {});
    return;
  }
  try {
    await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
      method: 'DELETE',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: [storedName] }),
    });
  } catch {
    // ignore storage delete error
  }
}

module.exports = {
  useSupabaseStorage,
  ensureStorageReady,
  saveFile,
  getFileBuffer,
  copyFile,
  deleteFile,
};
