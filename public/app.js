const state = {
  user: null,
  users: [],
  folders: [],
  allMessages: [], // full in-memory store for 0ms instant channel switching & search
  messages: [],
  lastChannelsSig: '',
  lastMessagesSig: '',
  activeFolderId: '', // '' = Barcha xabarlar (when activeDmUserId is null)
  activeDmUserId: null, // number when in 1-on-1 personal chat
  onlyFiles: false,
  searchQuery: '',
  pendingFile: null,
  replyTo: null,
  forwardDocId: null,
  visibility: 'all',
  selectedRecipients: [],
  activeInfoDocId: null,
  pollTimer: null,
  eventSource: null,
  lastVersion: 0,
  syncInFlight: false,
};

const $ = (sel) => document.querySelector(sel);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function initials(name) {
  return String(name || '?')
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');
}

function formatSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val < 10 && idx > 0 ? 1 : 0)} ${units[idx]}`;
}

function fileExt(name) {
  const parts = String(name || '').split('.');
  return parts.length > 1 ? parts.pop().slice(0, 4).toUpperCase() : 'FILE';
}

function shortTime(dt) {
  if (!dt) return '';
  return String(dt).slice(11, 16);
}

let toastTimer;
function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Xatolik yuz berdi');
  return data;
}

// ---------------- AUTH ----------------

async function init() {
  try {
    const { user } = await api('/api/auth/me');
    state.user = user;
    await enterApp();
  } catch {
    await showLogin();
  }
}

async function showLogin() {
  clearInterval(state.pollTimer);
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  $('#login-username').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = $('#login-error');
  errBox.classList.add('hidden');
  try {
    const { user } = await api('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('#login-username').value,
        password: $('#login-password').value,
      }),
    });
    state.user = user;
    await enterApp();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
});

$('#btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  state.user = null;
  await showLogin();
});

// ---------------- APP ENTRY ----------------

async function enterApp() {
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');

  $('#me-avatar').textContent = initials(state.user.full_name);
  $('#me-avatar').style.background = state.user.avatar_color;
  $('#me-name').textContent = state.user.full_name;
  $('#me-pos').textContent = state.user.position;

  $('#btn-manage-users').classList.toggle('hidden', state.user.role !== 'admin');

  state.allMessages = [];
  state.lastChannelsSig = '';
  state.lastMessagesSig = '';

  await Promise.all([loadUsers(), loadChannels(), loadMessages(true)]);

  // Real-time instant updates via SSE
  if (state.eventSource) state.eventSource.close();
  state.eventSource = new EventSource('/api/events');
  state.eventSource.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.v) state.lastVersion = msg.v;
      if (msg.type === 'connected') return;
      syncAll(false);
    } catch { }
  };

  // Light fallback version check every 4s (only fetches data if version actually changed)
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (!state.user || document.hidden || state.syncInFlight) return;
    try {
      const { v } = await api('/api/version');
      if (v !== state.lastVersion) {
        state.lastVersion = v;
        syncAll(false);
      }
    } catch { }
  }, 4000);
}

async function syncAll(scrollToBottom = false) {
  if (state.syncInFlight) return;
  state.syncInFlight = true;
  try {
    await Promise.all([loadChannels(), loadMessages(scrollToBottom)]);
  } catch {
  } finally {
    state.syncInFlight = false;
  }
}

// Instant sync when user returns to tab/phone browser
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.user) syncAll(false);
});

window.addEventListener('focus', () => {
  if (state.user) syncAll(false);
});

async function loadUsers() {
  const { users } = await api('/api/users');
  state.users = users;
  renderRecipientsPicker();
}

function renderRecipientsPicker() {
  const others = state.users.filter((u) => u.id !== state.user.id);
  $('#recipients-list').innerHTML = others
    .map(
      (u) => `
    <label>
      <input type="checkbox" value="${u.id}" ${state.selectedRecipients.includes(u.id) ? 'checked' : ''} />
      <span>${esc(u.full_name)} <span class="muted">(${esc(u.position)})</span></span>
    </label>
  `
    )
    .join('');

  $('#recipients-list').querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      state.selectedRecipients = Array.from(
        $('#recipients-list').querySelectorAll('input:checked')
      ).map((x) => Number(x.value));
      updateAudienceButton();
    });
  });
}

async function loadChannels(forceRender = false) {
  const { folders, total_unread } = await api('/api/folders');
  state.folders = folders;

  const dmSig = state.users
    .filter((u) => u.id !== state.user?.id)
    .map((u) => {
      const dmInfo = getDmSummary(u.id);
      return `${u.id}:${u.full_name}:${dmInfo.unread}:${dmInfo.preview}`;
    })
    .join('|');

  const sig =
    `${state.activeFolderId}|${state.activeDmUserId}|${total_unread}|` +
    folders.map((f) => `${f.id}:${f.unread_count}:${f.last_preview}`).join('|') +
    '||' +
    dmSig;
  if (!forceRender && sig === state.lastChannelsSig) return;
  state.lastChannelsSig = sig;

  renderChannels(total_unread);
}

function isDmBetween(m, userA, userB) {
  if (m.folder_id || m.visibility !== 'selected') return false;
  const recips = m.recipient_ids || [];
  if (m.uploaded_by === userA && recips.includes(userB)) return true;
  if (m.uploaded_by === userB && recips.includes(userA)) return true;
  return false;
}

function getDmSummary(peerId) {
  if (!state.user) return { preview: '', unread: 0 };
  const msgs = state.allMessages.filter((m) => isDmBetween(m, state.user.id, peerId));
  const last = msgs[msgs.length - 1];
  const unread = msgs.filter((m) => m.is_unread).length;
  return {
    preview: last ? (last.file_name ? `📎 ${last.file_name}` : last.title) : '',
    unread,
  };
}

function renderChannels(totalUnread = 0) {
  const list = $('#channels-list');
  const allActive = !state.activeDmUserId && state.activeFolderId === '';

  const allItem = `
    <div class="sidebar-section-label">Kanallar</div>
    <button class="channel-item ${allActive ? 'active' : ''}" data-folder="">
      <div class="channel-icon">💬</div>
      <div class="channel-info">
        <div class="channel-name-row">
          <span class="channel-name">Barcha xabarlar</span>
          ${totalUnread > 0 ? `<span class="unread-badge">${totalUnread}</span>` : ''}
        </div>
        <div class="channel-preview">Hamma kanallardagi fayllar</div>
      </div>
    </button>
  `;

  const folderItems = state.folders
    .map((f) => {
      const isActive = !state.activeDmUserId && String(state.activeFolderId) === String(f.id);
      return `
      <div class="channel-item ${isActive ? 'active' : ''}" data-folder="${f.id}" role="button" tabindex="0">
        <div class="channel-icon">#</div>
        <div class="channel-info">
          <div class="channel-name-row">
            <span class="channel-name">${esc(f.name)}</span>
            ${f.unread_count > 0 ? `<span class="unread-badge">${f.unread_count}</span>` : ''}
          </div>
          <div class="channel-preview">${esc(f.last_preview)}</div>
        </div>
        ${
          f.can_delete
            ? `<button type="button" class="channel-del-btn" data-del-folder="${f.id}" data-del-name="${esc(f.name)}" title="Kanalni o‘chirish">🗑</button>`
            : ''
        }
      </div>
    `;
    })
    .join('');

  const peers = state.users.filter((u) => u.id !== state.user?.id);
  const dmSection = peers.length
    ? `<div class="sidebar-section-label">Shaxsiy chatlar</div>` +
      peers
        .map((u) => {
          const isActive = state.activeDmUserId === u.id;
          const info = getDmSummary(u.id);
          return `
          <div class="channel-item dm-item ${isActive ? 'active' : ''}" data-dm-user="${u.id}" role="button" tabindex="0">
            <div class="avatar" style="background:${esc(u.avatar_color)}">${initials(u.full_name)}</div>
            <div class="channel-info">
              <div class="channel-name-row">
                <span class="channel-name">${esc(u.full_name)}</span>
                ${info.unread > 0 ? `<span class="unread-badge">${info.unread}</span>` : ''}
              </div>
              <div class="channel-preview">${esc(info.preview || u.position)}</div>
            </div>
          </div>
        `;
        })
        .join('')
    : '';

  list.innerHTML = allItem + folderItems + dmSection;

  list.querySelectorAll('.channel-del-btn').forEach((delBtn) => {
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(delBtn.dataset.delFolder);
      const name = delBtn.dataset.delName;
      if (!confirm(`#${name} kanalini o‘chirasizmi?\n(Ichidagi fayllar "Barcha xabarlar"da saqlanib qoladi.)`)) return;
      try {
        await api(`/api/folders/${id}`, { method: 'DELETE' });
        if (String(state.activeFolderId) === String(id)) {
          state.activeFolderId = '';
        }
        showToast(`#${name} kanali o‘chirildi`);
        await Promise.all([loadChannels(true), loadMessages(false)]);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  list.querySelectorAll('.channel-item[data-folder]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextFolder = btn.dataset.folder;
      $('#app-view').classList.add('mobile-chat-open');

      if (!state.activeDmUserId && nextFolder === state.activeFolderId) return;
      state.activeDmUserId = null;
      state.activeFolderId = nextFolder;

      list.querySelectorAll('.channel-item').forEach((el) => el.classList.remove('active'));
      btn.classList.add('active');
      const badge = btn.querySelector('.unread-badge');
      if (badge) badge.remove();

      updateChatHeader();
      state.lastMessagesSig = '';
      applyLocalFilterAndRender(true);
      markVisibleAsSeenInBackground();
    });
  });

  list.querySelectorAll('.channel-item[data-dm-user]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const peerId = Number(btn.dataset.dmUser);
      $('#app-view').classList.add('mobile-chat-open');

      if (state.activeDmUserId === peerId) return;
      state.activeDmUserId = peerId;
      state.activeFolderId = '';

      list.querySelectorAll('.channel-item').forEach((el) => el.classList.remove('active'));
      btn.classList.add('active');
      const badge = btn.querySelector('.unread-badge');
      if (badge) badge.remove();

      updateChatHeader();
      state.lastMessagesSig = '';
      applyLocalFilterAndRender(true);
      markVisibleAsSeenInBackground();
    });
  });

  updateChatHeader();
}

function updateChatHeader() {
  const audienceBtn = $('#btn-audience');
  if (state.activeDmUserId) {
    const peer = state.users.find((u) => u.id === state.activeDmUserId);
    $('#chat-title').textContent = peer ? peer.full_name : 'Shaxsiy chat';
    $('#chat-subtitle').textContent = peer ? `${peer.position} • 🔒 Shaxsiy chat` : 'Shaxsiy chat';
    audienceBtn.classList.add('hidden');
  } else {
    audienceBtn.classList.remove('hidden');
    if (!state.activeFolderId) {
      $('#chat-title').textContent = '💬 Barcha xabarlar';
    } else {
      const f = state.folders.find((x) => String(x.id) === String(state.activeFolderId));
      $('#chat-title').textContent = f ? `# ${f.name}` : 'Kanal';
    }
    $('#chat-subtitle').textContent = `${state.users.length} a'zo • Hujjatlar va yozishmalar`;
  }
}

// Mobile back button (return to channels list)
$('#btn-mobile-back').addEventListener('click', () => {
  $('#app-view').classList.remove('mobile-chat-open');
});

// New channel
$('#btn-new-channel').addEventListener('click', async () => {
  const name = prompt('Yangi kanal nomi (masalan: Buxgalteriya):');
  if (!name || !name.trim()) return;
  try {
    const { folder } = await api('/api/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() }),
    });
    state.activeFolderId = String(folder.id);
    showToast('Yangi kanal ochildi');
    await loadChannels();
    await loadMessages(true);
  } catch (err) {
    alert(err.message);
  }
});

// Instant local search & Only files (0ms — no server round-trip!)
$('#search-input').addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  state.lastMessagesSig = '';
  applyLocalFilterAndRender(false);
});

$('#btn-only-files').addEventListener('click', () => {
  state.onlyFiles = !state.onlyFiles;
  $('#btn-only-files').classList.toggle('active', state.onlyFiles);
  state.lastMessagesSig = '';
  applyLocalFilterAndRender(true);
});

// ---------------- MESSAGES FEED ----------------

function applyLocalFilterAndRender(scrollToBottom) {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.allMessages.filter((m) => {
    if (state.activeDmUserId) {
      if (!isDmBetween(m, state.user.id, state.activeDmUserId)) return false;
    } else {
      // Exclude private 1-on-1 DMs from channels & "Barcha xabarlar"
      if (!m.folder_id && m.visibility === 'selected') return false;
      if (state.activeFolderId && String(m.folder_id) !== String(state.activeFolderId)) return false;
    }
    if (state.onlyFiles && !m.file_name) return false;
    if (q) {
      const hay = `${m.title} ${m.description || ''} ${m.file_name || ''} ${m.uploader_name} ${m.folder_name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sig =
    `${state.activeFolderId}|${state.activeDmUserId}|${state.onlyFiles ? 1 : 0}|${q}|` +
    filtered.map((d) => `${d.id}:${d.read_count}:${d.comment_count}`).join(',');
  if (sig === state.lastMessagesSig) return;
  state.lastMessagesSig = sig;

  const prevCount = state.messages.length;
  state.messages = filtered;
  renderMessages();

  const feed = $('#messages-feed');
  if (scrollToBottom || filtered.length > prevCount) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function markVisibleAsSeenInBackground() {
  const ids = state.messages
    .filter((m) => m.id > 0 && m.uploaded_by !== state.user.id)
    .map((m) => m.id);
  if (ids.length === 0) return;
  api('/api/channels/mark-seen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  }).catch(() => { });
}

async function loadMessages(scrollToBottom) {
  const { documents } = await api('/api/documents');
  state.allMessages = documents;
  applyLocalFilterAndRender(scrollToBottom);
  markVisibleAsSeenInBackground();
  loadChannels(false);
}

function renderMessages() {
  const feed = $('#messages-feed');
  if (state.messages.length === 0) {
    feed.innerHTML = `
      <div class="empty-feed">
        <div style="font-size:28px;margin-bottom:6px">✈️</div>
        <div style="font-weight:600;color:#334155">Bu yerda hali xabar yo‘q</div>
        <div style="font-size:12px;margin-top:4px">Pastdan xabar yozing yoki faylni ekranga tashlang.</div>
      </div>
    `;
    return;
  }

  feed.innerHTML = state.messages
    .map((m) => {
      const mine = m.uploaded_by === state.user.id;
      const hasFile = Boolean(m.file_name);
      const isImg = hasFile && m.mime_type.startsWith('image/');
      const showText = m.title && (!hasFile || m.title !== m.file_name);

      return `
      <div class="msg-row ${mine ? 'mine' : ''}" id="msg-${m.id}">
        ${!mine
          ? `<div class="avatar xs" style="background:${esc(m.uploader_color)}" title="${esc(m.uploader_name)}">${initials(m.uploader_name)}</div>`
          : ''
        }
        <div class="msg-bubble">
          <div class="msg-head">
            <span class="msg-sender" style="color:${mine ? '#0369a1' : esc(m.uploader_color)}">
              ${mine ? 'Siz' : esc(m.uploader_name)}
            </span>
            <div class="msg-badges">
              ${!state.activeFolderId && m.folder_name ? `<span class="mini-tag">#${esc(m.folder_name)}</span>` : ''}
              ${m.visibility === 'selected'
          ? `<span class="mini-tag private" title="${esc(m.recipient_names.join(', '))}">🔒 ${m.recipient_names.join(', ')}</span>`
          : ''
        }
            </div>
          </div>

          ${m.forwarded_from ? `<div class="forwarded-tag">↪ Uzatilgan: ${esc(m.forwarded_from)}</div>` : ''}

          ${m.reply_to
          ? `
            <div class="reply-quote" data-jump="${m.reply_to.id}">
              <div class="reply-quote-author">${esc(m.reply_to.uploader_name)}</div>
              <div class="reply-quote-text">${esc(m.reply_to.preview)}</div>
            </div>
          `
          : ''
        }

          ${isImg ? `<a href="/api/documents/${m.id}/download?inline=1" target="_blank"><img class="msg-img" src="/api/documents/${m.id}/download?inline=1" alt="${esc(m.file_name)}" /></a>` : ''}

          ${hasFile
          ? `
            <div class="msg-file-card">
              <div class="file-circle">${esc(fileExt(m.file_name))}</div>
              <div class="file-meta">
                <div class="file-name" title="${esc(m.file_name)}">${esc(m.file_name)}</div>
                <div class="file-size">${formatSize(m.file_size)}</div>
              </div>
              <a class="file-dl-btn" href="/api/documents/${m.id}/download">⬇ Yuklash</a>
            </div>
          `
          : ''
        }

          ${showText ? `<div class="msg-text">${esc(m.title)}</div>` : ''}

          <div class="msg-foot">
            <button type="button" class="foot-btn btn-reply-msg" data-id="${m.id}" title="Javob berish">↩</button>
            <button type="button" class="foot-btn btn-fwd-msg" data-id="${m.id}" title="Uzatish">↪</button>
            <button type="button" class="foot-btn btn-open-info" data-id="${m.id}" title="Kim ko‘rdi va izohlar">
              ✓✓ ${m.read_count}/${m.target_count}${m.comment_count ? ` • 💬 ${m.comment_count}` : ''}
            </button>
            ${m.can_delete
          ? `<button type="button" class="foot-btn del btn-del-msg" data-id="${m.id}" title="O‘chirish">🗑</button>`
          : ''
        }
            <span>${shortTime(m.created_at)}</span>
          </div>
        </div>
      </div>
    `;
    })
    .join('');

  feed.querySelectorAll('.reply-quote').forEach((el) => {
    el.addEventListener('click', () => {
      const target = document.getElementById(`msg-${el.dataset.jump}`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('highlight-flash');
        setTimeout(() => target.classList.remove('highlight-flash'), 1200);
      }
    });
  });

  feed.querySelectorAll('.btn-reply-msg').forEach((btn) => {
    btn.addEventListener('click', () => {
      const msg = state.messages.find((x) => x.id === Number(btn.dataset.id));
      if (msg) setReplyTo(msg);
    });
  });

  feed.querySelectorAll('.btn-fwd-msg').forEach((btn) => {
    btn.addEventListener('click', () => {
      const msg = state.messages.find((x) => x.id === Number(btn.dataset.id));
      if (msg) openForwardModal(msg);
    });
  });

  feed.querySelectorAll('.btn-open-info').forEach((btn) => {
    btn.addEventListener('click', () => openInfoModal(Number(btn.dataset.id)));
  });

  feed.querySelectorAll('.btn-del-msg').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Xabarni o‘chirasizmi?')) return;
      const id = Number(btn.dataset.id);
      // 0ms optimistic delete
      state.allMessages = state.allMessages.filter((m) => m.id !== id);
      state.lastMessagesSig = '';
      applyLocalFilterAndRender(false);
      api(`/api/documents/${id}`, { method: 'DELETE' })
        .then(() => syncAll(false))
        .catch(() => syncAll(false));
    });
  });
}

// ---------------- COMPOSER (SEND MESSAGE / FILE) ----------------

$('#btn-attach').addEventListener('click', () => $('#file-input').click());

$('#file-input').addEventListener('change', () => {
  const f = $('#file-input').files[0];
  if (f) setPendingFile(f);
});

function setPendingFile(file) {
  state.pendingFile = file;
  $('#attached-file-name').textContent = `📎 ${file.name} (${formatSize(file.size)})`;
  $('#attached-file-bar').classList.remove('hidden');
  $('#msg-input').focus();
}

$('#btn-remove-file').addEventListener('click', () => {
  state.pendingFile = null;
  $('#file-input').value = '';
  $('#attached-file-bar').classList.add('hidden');
});

// Drag & Drop anywhere on chat
const dropArea = $('#chat-drop-area');
const dropOverlay = $('#drop-overlay');
let dragCounter = 0;

dropArea.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragCounter++;
  dropOverlay.classList.remove('hidden');
});

dropArea.addEventListener('dragover', (e) => e.preventDefault());

dropArea.addEventListener('dragleave', () => {
  dragCounter--;
  if (dragCounter <= 0) {
    dragCounter = 0;
    dropOverlay.classList.add('hidden');
  }
});

dropArea.addEventListener('drop', (e) => {
  e.preventDefault();
  dragCounter = 0;
  dropOverlay.classList.add('hidden');
  const f = e.dataTransfer.files[0];
  if (f) setPendingFile(f);
});

// Audience popover
$('#btn-audience').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#audience-popover').classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#audience-popover') && !e.target.closest('#btn-audience')) {
    $('#audience-popover').classList.add('hidden');
  }
});

document.querySelectorAll('input[name="visibility"]').forEach((r) => {
  r.addEventListener('change', (e) => {
    state.visibility = e.target.value;
    $('#recipients-list').classList.toggle('hidden', state.visibility !== 'selected');
    updateAudienceButton();
  });
});

function updateAudienceButton() {
  const btn = $('#btn-audience');
  if (state.visibility === 'all') {
    btn.textContent = '🌐 Hammaga';
    btn.classList.remove('restricted');
  } else {
    btn.textContent = `🔒 ${state.selectedRecipients.length} kishiga`;
    btn.classList.add('restricted');
  }
}

$('#composer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#msg-input').value.trim();
  if (!text && !state.pendingFile) return;

  if (!state.activeDmUserId && state.visibility === 'selected' && state.selectedRecipients.length === 0) {
    showToast('Kamida bitta xodimni tanlang!');
    $('#audience-popover').classList.remove('hidden');
    return;
  }

  const fd = new FormData();
  const fileToSend = state.pendingFile;
  const replySnapshot = state.replyTo;
  if (fileToSend) fd.append('file', fileToSend);
  fd.append('text', text);

  const isDm = Boolean(state.activeDmUserId);
  let targetFolder = '';
  let sendVisibility = state.visibility;
  let sendRecipients = state.selectedRecipients;

  if (isDm) {
    targetFolder = '';
    sendVisibility = 'selected';
    sendRecipients = [state.activeDmUserId];
  } else {
    targetFolder = state.activeFolderId;
    if (!targetFolder) {
      const umumiy = state.folders.find((f) => f.name.toLowerCase() === 'umumiy');
      if (umumiy) targetFolder = String(umumiy.id);
    }
  }

  if (targetFolder) fd.append('folder_id', targetFolder);
  if (replySnapshot) fd.append('reply_to_id', String(replySnapshot.id));
  fd.append('visibility', sendVisibility);
  fd.append('recipient_ids', JSON.stringify(sendRecipients));

  // 0ms Optimistic UI: clear input & show bubble immediately!
  $('#msg-input').value = '';
  state.pendingFile = null;
  $('#file-input').value = '';
  $('#attached-file-bar').classList.add('hidden');
  clearReplyTo();
  $('#audience-popover').classList.add('hidden');

  const folderObj = targetFolder ? state.folders.find((f) => String(f.id) === String(targetFolder)) : null;
  const nowStr = new Date().toTimeString().slice(0, 5);
  const tempId = -Date.now();
  const optimisticMsg = {
    id: tempId,
    title: text || fileToSend?.name || '',
    description: '',
    folder_id: targetFolder ? Number(targetFolder) : null,
    folder_name: folderObj ? folderObj.name : '',
    file_name: fileToSend ? fileToSend.name : '',
    mime_type: fileToSend ? fileToSend.type || 'application/octet-stream' : 'text/plain',
    file_size: fileToSend ? fileToSend.size : 0,
    visibility: sendVisibility,
    uploaded_by: state.user.id,
    uploader_name: state.user.full_name,
    uploader_color: state.user.avatar_color,
    created_at: `0000-00-00 ${nowStr}:00`,
    comment_count: 0,
    target_count: sendVisibility === 'selected' ? sendRecipients.length : Math.max(0, state.users.length - 1),
    read_count: 0,
    is_unread: false,
    can_delete: false,
    recipient_ids: sendVisibility === 'selected' ? sendRecipients : [],
    recipient_names: [],
    forwarded_from: '',
    reply_to: replySnapshot
      ? {
        id: replySnapshot.id,
        uploader_name: replySnapshot.uploader_name,
        preview: replySnapshot.file_name ? `📎 ${replySnapshot.file_name}` : replySnapshot.title,
      }
      : null,
  };

  state.allMessages = [...state.allMessages, optimisticMsg];
  state.lastMessagesSig = '';
  applyLocalFilterAndRender(true);

  try {
    await api('/api/documents', { method: 'POST', body: fd });
    await syncAll(true);
  } catch (err) {
    state.allMessages = state.allMessages.filter((m) => m.id !== tempId);
    state.lastMessagesSig = '';
    applyLocalFilterAndRender(false);
    showToast(err.message);
  }
});

// ---------------- REPLY & FORWARD ----------------

function setReplyTo(msg) {
  state.replyTo = msg;
  $('#reply-bar-author').textContent = `↩ ${msg.uploader_name}ga javob`;
  $('#reply-bar-text').textContent = msg.file_name ? `📎 ${msg.file_name}` : msg.title;
  $('#reply-preview-bar').classList.remove('hidden');
  $('#msg-input').focus();
}

function clearReplyTo() {
  state.replyTo = null;
  $('#reply-preview-bar').classList.add('hidden');
}

$('#btn-cancel-reply').addEventListener('click', clearReplyTo);

function openForwardModal(msg) {
  state.forwardDocId = msg.id;
  $('#forward-error').classList.add('hidden');
  $('#forward-preview').textContent = msg.file_name
    ? `📎 ${msg.file_name}${msg.title && msg.title !== msg.file_name ? ' — ' + msg.title : ''}`
    : msg.title;

  $('#forward-folder').innerHTML = state.folders
    .map((f) => `<option value="${f.id}" ${String(f.id) === String(msg.folder_id) ? 'selected' : ''}># ${esc(f.name)}</option>`)
    .join('');

  document.querySelector('input[name="fwd-visibility"][value="all"]').checked = true;
  $('#forward-recipients').classList.add('hidden');

  const others = state.users.filter((u) => u.id !== state.user.id);
  $('#forward-recipients').innerHTML = others
    .map(
      (u) => `
    <label>
      <input type="checkbox" value="${u.id}" />
      <span>${esc(u.full_name)} <span class="muted">(${esc(u.position)})</span></span>
    </label>
  `
    )
    .join('');

  $('#forward-modal').classList.remove('hidden');
}

document.querySelectorAll('input[name="fwd-visibility"]').forEach((r) => {
  r.addEventListener('change', (e) => {
    $('#forward-recipients').classList.toggle('hidden', e.target.value !== 'selected');
  });
});

$('#forward-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.forwardDocId) return;
  const errBox = $('#forward-error');
  errBox.classList.add('hidden');

  const visibility = document.querySelector('input[name="fwd-visibility"]:checked').value;
  const recipientIds = Array.from($('#forward-recipients').querySelectorAll('input:checked')).map((x) =>
    Number(x.value)
  );
  const targetFolderId = $('#forward-folder').value;

  if (visibility === 'selected' && recipientIds.length === 0) {
    errBox.textContent = 'Kamida bitta xodimni tanlang.';
    errBox.classList.remove('hidden');
    return;
  }

  try {
    await api(`/api/documents/${state.forwardDocId}/forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder_id: targetFolderId ? Number(targetFolderId) : null,
        visibility,
        recipient_ids: recipientIds,
      }),
    });
    $('#forward-modal').classList.add('hidden');
    state.forwardDocId = null;
    showToast('Xabar uzatildi!');
    await Promise.all([loadChannels(true), loadMessages(true)]);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
});

// ---------------- INFO MODAL (RECEIPTS & COMMENTS) ----------------

async function openInfoModal(docId) {
  state.activeInfoDocId = docId;
  const data = await api(`/api/documents/${docId}`);
  renderInfoModal(data);
  $('#info-modal').classList.remove('hidden');
}

function renderInfoModal({ document: doc, read_receipts, comments }) {
  $('#info-modal-title').textContent = doc.file_name || doc.title.slice(0, 40);

  $('#info-receipts').innerHTML = read_receipts.length
    ? read_receipts
      .map(
        (r) => `
      <div class="receipt-row">
        <div class="receipt-left">
          <span class="avatar xs" style="background:${esc(r.avatar_color)}">${initials(r.full_name)}</span>
          <span>${esc(r.full_name)}</span>
        </div>
        <div style="font-size:12px">
          ${r.viewed_at ? `<span style="color:#16a34a;font-weight:600">✓✓ ${shortTime(r.viewed_at)}</span>` : '<span class="muted">Ko‘rmagan</span>'}
          ${r.downloaded_at ? ' <span style="color:#0284c7;font-weight:600">• ⬇</span>' : ''}
        </div>
      </div>
    `
      )
      .join('')
    : '<div class="muted">Xodimlar yo‘q</div>';

  $('#info-comments').innerHTML = comments.length
    ? comments
      .map(
        (c) => `
      <div class="comment-item">
        <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px">
          <strong>${esc(c.full_name)}</strong>
          <span class="muted">${shortTime(c.created_at)}</span>
        </div>
        <div>${esc(c.body)}</div>
      </div>
    `
      )
      .join('')
    : '<div class="muted" style="font-size:12px">Hali izoh yo‘q</div>';
}

$('#info-comment-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeInfoDocId) return;
  const input = $('#info-comment-input');
  const body = input.value.trim();
  if (!body) return;
  await api(`/api/documents/${state.activeInfoDocId}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  input.value = '';
  const data = await api(`/api/documents/${state.activeInfoDocId}`);
  renderInfoModal(data);
  loadMessages(false);
});

// ---------------- PROFILE EDIT ----------------

const AVATAR_COLORS = ['#1d4ed8', '#0f766e', '#9333ea', '#d97706', '#e11d48', '#0284c7', '#4f46e5', '#059669'];
let selectedProfileColor = '#1d4ed8';

$('#btn-edit-profile').addEventListener('click', () => {
  if (!state.user) return;
  $('#profile-error').classList.add('hidden');
  $('#profile-fullname').value = state.user.full_name;
  $('#profile-position').value = state.user.position;
  $('#profile-cur-pass').value = '';
  $('#profile-new-pass').value = '';
  selectedProfileColor = state.user.avatar_color || AVATAR_COLORS[0];

  const box = $('#profile-colors');
  box.innerHTML = AVATAR_COLORS.map(
    (c) => `<button type="button" class="color-swatch ${c === selectedProfileColor ? 'selected' : ''}" data-color="${c}" style="background:${c}"></button>`
  ).join('');

  box.querySelectorAll('.color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedProfileColor = btn.dataset.color;
      box.querySelectorAll('.color-swatch').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
    });
  });

  $('#profile-modal').classList.remove('hidden');
});

$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = $('#profile-error');
  errBox.classList.add('hidden');
  try {
    const { user } = await api('/api/auth/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: $('#profile-fullname').value,
        position: $('#profile-position').value,
        avatar_color: selectedProfileColor,
        current_password: $('#profile-cur-pass').value,
        new_password: $('#profile-new-pass').value,
      }),
    });
    state.user = user;
    $('#me-avatar').textContent = initials(user.full_name);
    $('#me-avatar').style.background = user.avatar_color;
    $('#me-name').textContent = user.full_name;
    $('#me-pos').textContent = user.position;

    $('#profile-modal').classList.add('hidden');
    showToast('Profil saqlandi!');
    await Promise.all([loadUsers(), syncAll(false)]);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
});

// ---------------- USERS MANAGEMENT ----------------

$('#btn-manage-users').addEventListener('click', async () => {
  await loadUsers();
  renderUsersManage();
  $('#users-modal').classList.remove('hidden');
});

function renderUsersManage() {
  $('#users-manage-list').innerHTML = state.users
    .map(
      (u) => `
    <div class="user-manage-row">
      <div class="receipt-left">
        <span class="avatar xs" style="background:${esc(u.avatar_color)}">${initials(u.full_name)}</span>
        <div>
          <strong>${esc(u.full_name)}</strong> <span class="muted">@${esc(u.username)}</span>
          <div class="muted" style="font-size:11px">${esc(u.position)}</div>
        </div>
      </div>
      ${u.id !== state.user.id
          ? `<button class="btn btn-danger small-btn btn-del-u" data-id="${u.id}">O‘chirish</button>`
          : '<span class="muted">Siz</span>'
        }
    </div>
  `
    )
    .join('');

  $('#users-manage-list').querySelectorAll('.btn-del-u').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Xodimni o‘chirasizmi?')) return;
      await api(`/api/users/${btn.dataset.id}`, { method: 'DELETE' });
      await loadUsers();
      renderUsersManage();
      showToast('O‘chirildi');
    });
  });
}

$('#add-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = $('#add-user-error');
  errBox.classList.add('hidden');
  try {
    await api('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: $('#new-user-fullname').value,
        position: $('#new-user-position').value,
        username: $('#new-user-username').value,
        password: $('#new-user-password').value,
        role: $('#new-user-role').value,
      }),
    });
    $('#add-user-form').reset();
    await loadUsers();
    renderUsersManage();
    showToast('Xodim qo‘shildi!');
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
});

// Close modals
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $(`#${btn.dataset.close}`).classList.add('hidden'));
});
document.querySelectorAll('.modal-backdrop').forEach((bg) => {
  bg.addEventListener('click', (e) => {
    if (e.target === bg) bg.classList.add('hidden');
  });
});

// ---------------- THEME (DARK / LIGHT) ----------------

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('hujjatchat_theme', theme);
  const btn = $('#btn-theme-toggle');
  if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
}

(function initTheme() {
  const saved = localStorage.getItem('hujjatchat_theme');
  if (saved === 'dark' || saved === 'light') {
    applyTheme(saved);
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    applyTheme('dark');
  } else {
    applyTheme('light');
  }
})();

$('#btn-theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'dark' ? 'light' : 'dark');
});

init();
