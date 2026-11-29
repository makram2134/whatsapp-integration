import fs from 'fs';
import path from 'path';
import qrcode from 'qrcode';
import pino from 'pino';
import {
  default as makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { emitToTenant } from '../core/socket.js';
import { cleanTenantId, sessionPath, cleanPhone, chatIdFor, isImageName } from './whatsapp.helpers.js';
import { db, persist, uid, storeMessage, upsertConversation, pushNotification, logActivity, uploadsDir } from './store.js';

const pinoLogger = pino({ level: 'silent' });
export const sessions = new Map(); // tenantId -> state object
const lastSendAt = new Map();
const incomingMessages = new Map(); // tenantId -> [{from, name, text, time, id}] newest first, max 50 (legacy v4 inbox)
const autoReply = new Map(); // tenantId -> {enabled, replyText, keyword}
const presenceMap = new Map(); // tenantId -> Map(chatId -> {presence, lastSeen, updatedAt})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function baseState(tenantId) {
  return {
    tenantId: cleanTenantId(tenantId),
    status: 'DISCONNECTED',
    qrCode: null,
    pairingCode: null,
    phoneNumber: null,
    pushName: null,
    error: null,
    sock: null,
    watchdog: null,
  };
}

function setStatus(state, status, extra = {}) {
  state.status = status;
  Object.assign(state, extra);
  emitToTenant(state.tenantId, 'whatsapp:status', {
    status, phoneNumber: state.phoneNumber, pushName: state.pushName, error: state.error,
  });
}

export const getStatus = (tenantId) => {
  const s = sessions.get(cleanTenantId(tenantId));
  if (!s) return { status: 'DISCONNECTED', tenantId: cleanTenantId(tenantId), qrCode: null, pairingCode: null, phoneNumber: null, pushName: null, error: null };
  return { status: s.status, tenantId: s.tenantId, qrCode: s.qrCode, pairingCode: s.pairingCode, phoneNumber: s.phoneNumber, pushName: s.pushName, error: s.error };
};

export const listSessions = () => {
  const out = [];
  for (const [id, s] of sessions) out.push({ tenantId: id, status: s.status, phoneNumber: s.phoneNumber, pushName: s.pushName, error: s.error });
  // also include tenants with saved creds but no live session yet
  try {
    const base = path.join(process.cwd(), '.wa_sessions');
    if (fs.existsSync(base)) for (const d of fs.readdirSync(base)) {
      if (!d.startsWith('session_')) continue;
      const tid = d.replace(/^session_/, '');
      if (!out.some(o => o.tenantId === tid) && fs.existsSync(path.join(base, d, 'creds.json')))
        out.push({ tenantId: tid, status: 'DISCONNECTED', phoneNumber: null, pushName: null, error: null, saved: true });
    }
  } catch {}
  return out;
};

// ---- v5: message extraction + persistent storage ----
function extractMessage(m) {
  const msg = m.message || {};
  let type = 'text', text = '', media = null;
  if (msg.conversation) { text = msg.conversation; }
  else if (msg.extendedTextMessage) { text = msg.extendedTextMessage.text || ''; }
  else if (msg.imageMessage) { type = 'image'; text = msg.imageMessage.caption || ''; media = { mimetype: msg.imageMessage.mimetype }; }
  else if (msg.videoMessage) { type = 'video'; text = msg.videoMessage.caption || ''; media = { mimetype: msg.videoMessage.mimetype }; }
  else if (msg.documentMessage) { type = 'document'; text = msg.documentMessage.title || msg.documentMessage.fileName || ''; media = { mimetype: msg.documentMessage.mimetype, fileName: msg.documentMessage.fileName }; }
  else if (msg.audioMessage) { type = 'audio'; text = '[Voice message]'; media = { mimetype: msg.audioMessage.mimetype }; }
  else if (msg.stickerMessage) { type = 'sticker'; text = '[Sticker]'; }
  else if (msg.reactionMessage) { type = 'reaction'; text = msg.reactionMessage.text || ''; }
  else { type = 'other'; text = ''; }
  const quoted = msg.extendedTextMessage?.contextInfo?.quotedMessage || msg.imageMessage?.contextInfo?.quotedMessage || null;
  return { type, text, media, quotedId: quoted ? (msg.extendedTextMessage?.contextInfo?.stanzaId || msg.imageMessage?.contextInfo?.stanzaId || null) : null };
}

async function saveMedia(tenantId, m, type) {
  try {
    const buf = await downloadMediaMessage(m, 'buffer', {});
    if (!buf) return null;
    const ext = type === 'image' ? 'jpg' : type === 'video' ? 'mp4' : type === 'audio' ? 'ogg' : 'bin';
    const file = `${tenantId}_${m.key.id}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, file), buf);
    return `/uploads/${file}`;
  } catch { return null; }
}

function touchConversation(tenantId, chatId, msg, fromMe) {
  const isGroup = chatId.endsWith('@g.us');
  const phone = isGroup ? '' : chatId.replace('@s.whatsapp.net', '');
  const conv = upsertConversation(tenantId, chatId, {
    lastMessage: msg.text || `[${msg.type}]`,
    lastTime: msg.time,
    name: msg.name || undefined,
    phone: phone || undefined,
  });
  if (!fromMe) {
    conv.unread = (conv.unread || 0) + 1;
    persist('conversations');
  }
  return conv;
}

export function recordIncoming(tenantId, m) {
  const id = cleanTenantId(tenantId);
  const { type, text, media, quotedId } = extractMessage(m);
  const chatId = m.key?.remoteJid || '';
  const sender = m.key?.participant || chatId;
  const entry = {
    id: m.key?.id || uid(), chatId, from: sender.replace('@s.whatsapp.net', '').replace('@g.us', ''),
    fromMe: !!m.key?.fromMe, name: m.pushName || '', text, type, media,
    time: m.messageTimestamp ? new Date(Number(m.messageTimestamp) * 1000).toISOString() : new Date().toISOString(),
    status: m.key?.fromMe ? 'sent' : 'received', quotedId: quotedId || null, reaction: null,
  };
  const isNew = storeMessage(id, entry);
  if (isNew) touchConversation(id, chatId, entry, !!m.key?.fromMe);
  return { entry, isNew };
}

export const initializeSession = async (tenantId, forceNew = false) => {
  const id = cleanTenantId(tenantId);
  let state = sessions.get(id);
  if (state && (state.status === 'CONNECTED' || state.status === 'QR_READY' || state.status === 'CODE_READY' || state.status === 'INITIALIZING')) {
    return getStatus(id); // no duplicate work — guide
  }
  if (!state) { state = baseState(id); sessions.set(id, state); }

  if (state.sock) { try { state.sock.end(undefined); } catch {} state.sock = null; }
  if (state.watchdog) clearTimeout(state.watchdog);

  const dir = sessionPath(id);
  if (forceNew) {
    const credsFile = path.join(dir, 'creds.json');
    if (!fs.existsSync(credsFile)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }

  setStatus(state, 'INITIALIZING', { qrCode: null, pairingCode: null, error: null });

  state.watchdog = setTimeout(() => {
    if (state.status === 'INITIALIZING' || state.status === 'AUTHENTICATING') {
      setStatus(state, 'FAILED', { error: 'Startup timed out after 45s (network issue). Click Retry.' });
      try { state.sock?.end(undefined); } catch {}
    }
  }, 45000);

  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(dir);

    let version;
    try {
      const v = await Promise.race([
        fetchLatestBaileysVersion(),
        sleep(5000).then(() => null),
      ]);
      version = v?.version;
    } catch { version = undefined; }

    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || '';
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

    const sock = makeWASocket({
      version,
      agent,
      auth: { creds: authState.creds, keys: authState.keys },
      logger: pinoLogger,
      printQRInTerminal: false,
      browser: Browsers.macOS('Chrome'),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
    });
    state.sock = sock;

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      if (state.status === 'QR_READY' || state.status === 'CODE_READY') {
        setStatus(state, 'AUTHENTICATING');
        emitToTenant(id, 'whatsapp:authenticated', { tenantId: id });
      }
    });

    // ---- v5: incoming messages — persistent store + notifications + automation ----
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages || []) {
        if (!m.message) continue;
        const { entry, isNew } = recordIncoming(id, m);
        if (!isNew) continue;
        // media download (best effort, async)
        if (['image', 'video', 'document', 'audio'].includes(entry.type)) {
          saveMedia(id, m, entry.type).then((p) => {
            if (p) {
              const list = (db.messages[id] || []).find(x => x.id === entry.id);
              if (list) { list.mediaPath = p; persist('messages'); emitToTenant(id, 'whatsapp:message', list); }
            }
          }).catch(() => {});
        }
        // legacy v4 inbox (text only, last 50)
        if (!m.key?.fromMe && entry.text) {
          const list = incomingMessages.get(id) || [];
          list.unshift({ id: entry.id, from: entry.from, name: entry.name, text: entry.text, time: entry.time });
          incomingMessages.set(id, list.slice(0, 50));
        }
        emitToTenant(id, 'whatsapp:message', entry);
        if (m.key?.fromMe) continue;
        // notification (real incoming only)
        const note = pushNotification(id, 'message', `New message from ${entry.name || entry.from}`, entry.text || `[${entry.type}]`);
        emitToTenant(id, 'whatsapp:notification', note);
        // ---- automation: welcome / away / chatbot ----
        try { await runAutomation(id, sock, m, entry); } catch {}
      }
    });

    // ---- v5: real delivery/read receipts (messages.update) ----
    // Baileys WAMessageStatus: 1=pending, 2=sent(server ack), 3=delivered, 4=read, 5=played
    sock.ev.on('messages.update', (updates) => {
      for (const u of updates || []) {
        const list = db.messages[id] || [];
        const stored = list.find(x => x.id === u.key?.id);
        if (!stored) continue;
        const map = { 1: 'sent', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' };
        const s = map[u.update?.status];
        if (s) {
          stored.status = s;
          persist('messages');
          emitToTenant(id, 'whatsapp:receipt', { id: stored.id, chatId: stored.chatId, status: s });
        }
      }
    });

    // ---- v5: real presence + typing (presence.update) ----
    // lastKnownPresence: 'available' | 'unavailable' | 'composing' | 'recording' | 'paused'
    // Only emit what WhatsApp actually reports. No data = 'unknown'.
    sock.ev.on('presence.update', (update) => {
      const presences = update.presences || {};
      for (const [jid, p] of Object.entries(presences)) {
        const lastKnown = p.lastKnownPresence || 'unknown';
        const isTyping = lastKnown === 'composing' || lastKnown === 'recording';
        const presence = lastKnown === 'available' ? 'available' : lastKnown === 'unavailable' ? 'unavailable' : 'unknown';
        const rec = { presence, lastSeen: p.lastSeen ? new Date(Number(p.lastSeen) * 1000).toISOString() : null, updatedAt: new Date().toISOString() };
        if (!presenceMap.has(id)) presenceMap.set(id, new Map());
        presenceMap.get(id).set(jid, rec);
        if (!db.presence[id]) db.presence[id] = {};
        db.presence[id][jid] = rec;
        persist('presence');
        emitToTenant(id, 'whatsapp:presence', { chatId: jid, ...rec });
        if (isTyping) emitToTenant(id, 'whatsapp:typing', { chatId: jid, state: lastKnown });
        else if (lastKnown === 'paused') emitToTenant(id, 'whatsapp:typing', { chatId: jid, state: 'paused' });
      }
    });

    sock.ev.on('connection.update', async (u) => {
      const { qr, connection, lastDisconnect } = u;
      if (qr) {
        state.qrCode = await qrcode.toDataURL(qr);
        state.pairingCode = null;
        setStatus(state, 'QR_READY');
        emitToTenant(id, 'whatsapp:qr', { qrCode: state.qrCode });
      }
      if (connection === 'open') {
        if (state.watchdog) clearTimeout(state.watchdog);
        const me = sock.user;
        setStatus(state, 'CONNECTED', {
          phoneNumber: me?.id?.split(':')[0] || me?.id || null,
          pushName: me?.name || null, qrCode: null, pairingCode: null, error: null,
        });
        emitToTenant(id, 'whatsapp:ready', { phoneNumber: state.phoneNumber, pushName: state.pushName });
        // subscribe to presence for recent chats (best effort — WhatsApp may not report all)
        try {
          const convs = (db.conversations[id] || []).filter(c => !c.isGroup).slice(0, 20);
          for (const c of convs) { try { await sock.presenceSubscribe(c.chatId); } catch {} }
        } catch {}
        // cache groups
        try {
          const groups = await sock.groupFetchAllParticipating();
          db.groupsCache[id] = Object.values(groups).map(g => ({ jid: g.id, name: g.subject, size: g.participants?.length || 0, updatedAt: new Date().toISOString() }));
          persist('groupsCache');
        } catch {}
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        if (loggedOut) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          sessions.delete(id);
          emitToTenant(id, 'whatsapp:disconnected', { tenantId: id, reason: 'logged_out' });
          return;
        }
        if (code === 515 || code === DisconnectReason.restartRequired) {
          setTimeout(() => initializeSession(id).catch(() => {}), 1000);
          return;
        }
        if (state.watchdog) clearTimeout(state.watchdog);
        setStatus(state, 'DISCONNECTED', { error: lastDisconnect?.error?.message || `Connection closed (${code || 'unknown'})` });
        emitToTenant(id, 'whatsapp:disconnected', { tenantId: id });
        pushNotification(id, 'connection', 'WhatsApp disconnected', state.error || 'Connection closed');
        emitToTenant(id, 'whatsapp:notification', { type: 'connection', title: 'WhatsApp disconnected', body: state.error || '' });
      }
    });
  } catch (err) {
    if (state.watchdog) clearTimeout(state.watchdog);
    setStatus(state, 'FAILED', { error: err?.message || String(err) });
  }
  return getStatus(id);
};

// ---- v5: automation engine (welcome / away / chatbot) ----
async function runAutomation(tenantId, sock, m, entry) {
  const id = cleanTenantId(tenantId);
  const auto = db.automation[id] || {};
  if (!auto.enabled) {
    // legacy chatbot (v4) still runs when automation master switch is off
    const bot = db.chatbot[id];
    let botReply = null;
    if (bot?.enabled) {
      const kw = (entry.text || '').toLowerCase();
      const hit = (bot.rules || []).find(r => r.keyword && kw.includes(r.keyword.toLowerCase()));
      botReply = hit ? hit.reply : (bot.defaultReply || null);
    }
    if (!botReply) {
      const rule = autoReply.get(id);
      if (rule?.enabled && rule.replyText) {
        const kw = (rule.keyword || '').trim().toLowerCase();
        if (!kw || (entry.text || '').toLowerCase().includes(kw)) botReply = rule.replyText;
      }
    }
    if (botReply) { await sleep(2000); await sock.sendMessage(m.key.remoteJid, { text: botReply }); }
    return;
  }
  const chatId = m.key.remoteJid;
  const convs = db.conversations[id] || [];
  // Welcome: only on first-ever message from this chat
  const seenBefore = (db.messages[id] || []).some(x => x.chatId === chatId && x.id !== entry.id);
  if (auto.welcome?.enabled && auto.welcome.text && !seenBefore) {
    await sleep(1500);
    await sock.sendMessage(chatId, { text: auto.welcome.text });
    return;
  }
  // Away: outside business hours
  if (auto.away?.enabled && auto.away.text) {
    const now = new Date();
    const hour = now.getHours();
    const start = Number(auto.away.businessStart ?? 9), end = Number(auto.away.businessEnd ?? 18);
    const day = now.getDay();
    const days = auto.away.days || [1, 2, 3, 4, 5];
    const outside = hour < start || hour >= end || !days.includes(day);
    if (outside) { await sleep(1500); await sock.sendMessage(chatId, { text: auto.away.text }); return; }
  }
  // Keyword rules, then default
  const bot = db.chatbot[id];
  let botReply = null;
  if (bot?.enabled) {
    const kw = (entry.text || '').toLowerCase();
    const hit = (bot.rules || []).find(r => r.keyword && kw.includes(r.keyword.toLowerCase()));
    botReply = hit ? hit.reply : (bot.defaultReply || null);
  }
  if (botReply) { await sleep(2000); await sock.sendMessage(chatId, { text: botReply }); }
}

export const requestPairingCode = async (tenantId, rawPhone) => {
  const id = cleanTenantId(tenantId);
  let state = sessions.get(id);
  if (!state?.sock || state.status === 'DISCONNECTED' || state.status === 'FAILED') {
    await initializeSession(id);
    state = sessions.get(id);
    for (let i = 0; i < 20 && (!state?.sock || state.status === 'INITIALIZING'); i++) await sleep(500);
  }
  if (!state?.sock) throw new Error('Session not ready. Click Connect first.');
  const phone = cleanPhone(rawPhone);
  if (phone.length < 10 || phone.length > 15) throw new Error('Invalid phone number.');
  const code = await state.sock.requestPairingCode(phone);
  const formatted = code.match(/.{1,4}/g).join('-');
  state.pairingCode = formatted;
  setStatus(state, 'CODE_READY');
  return { pairingCode: formatted, phone };
};

// Build the send payload for a message (text + media attachments).
// att: {url, name, type?} — type: image|video|document|audio (auto-detected from name/url when missing)
// url may be an http(s) link OR a local /uploads/<file> path (from the gallery/file picker).
// Local files are read from disk into a Buffer — Baileys accepts Buffers, and a
// localhost URL would fail inside the WhatsApp send.
function resolveAttachmentSource(att) {
  const url = att.url || '';
  if (url.startsWith('/uploads/')) {
    const file = url.replace(/^\/uploads\//, '').replace(/[^a-zA-Z0-9._-]/g, '');
    const full = path.join(uploadsDir, file);
    if (!fs.existsSync(full)) throw new Error('Attachment file not found on server: ' + file);
    return fs.readFileSync(full);
  }
  return url;
}

const DOC_MIME = { '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.txt': 'text/plain', '.csv': 'text/csv', '.zip': 'application/zip' };

function attachmentPayload(att) {
  const name = att.name || att.url || 'file';
  const url = att.url;
  if (!url) return null;
  const lower = name.toLowerCase();
  const src = resolveAttachmentSource(att);
  if (/\.(png|jpe?g|webp|gif)$/.test(lower) || att.type === 'image') return { image: src, caption: att.caption || '' };
  if (/\.(mp4|mov|webm|mkv)$/.test(lower) || att.type === 'video') return { video: src, caption: att.caption || '' };
  if (/\.(mp3|ogg|wav|m4a|opus)$/.test(lower) || att.type === 'audio') return { audio: src, mimetype: 'audio/mpeg', ptt: !!att.voice };
  const ext = lower.match(/\.[a-z0-9]+$/)?.[0] || '';
  return { document: src, fileName: name, mimetype: DOC_MIME[ext] || 'application/octet-stream' };
}

export const sendMessage = async (tenantId, { phone, message, attachments = [], groupJid, quotedId }) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') throw new Error('Not connected. Scan QR first.');
  const settings = (db.settings && db.settings[id]) || { gapMin: 3, gapMax: 8 };
  const gapMin = Math.max(1, Number(settings.gapMin) || 3);
  const gapMax = Math.max(gapMin, Number(settings.gapMax) || 8);
  const last = lastSendAt.get(id) || 0;
  const randomGap = gapMin * 1000 + Math.floor(Math.random() * (gapMax - gapMin + 1) * 1000);
  const wait = randomGap - (Date.now() - last);
  if (wait > 0 && last) await sleep(Math.min(wait, gapMax * 1000));
  const chatId = groupJid || chatIdFor(phone);
  const sock = state.sock;
  const quoted = quotedId ? { quoted: { key: { remoteJid: chatId, id: quotedId, fromMe: false }, message: { conversation: '' } } } : {};
  let sentKey = null;
  try {
    let res = null;
    if (message?.trim()) res = await sock.sendMessage(chatId, { text: message.trim(), ...quoted });
    for (const att of attachments) {
      await sleep(1000);
      const payload = attachmentPayload(att);
      if (!payload) continue;
      res = await sock.sendMessage(chatId, payload);
    }
    sentKey = res?.key?.id || null;
    recordDelivery(id, groupJid || cleanPhone(phone), message, true);
  } catch (e) {
    recordDelivery(id, groupJid || cleanPhone(phone), message, false, e.message);
    throw e;
  }
  lastSendAt.set(id, Date.now());
  // store outgoing message persistently
  const att0 = attachments[0];
  const type = att0 ? (/\.(png|jpe?g|webp)$/i.test(att0.name || '') ? 'image' : /\.(mp4|mov)$/i.test(att0.name || '') ? 'video' : /\.(mp3|ogg|wav)$/i.test(att0.name || '') ? 'audio' : 'document') : 'text';
  const entry = {
    id: sentKey || uid(), chatId, from: state.phoneNumber || 'me', fromMe: true,
    name: state.pushName || '', text: message || '', type,
    media: att0 ? { url: att0.url, name: att0.name } : null,
    time: new Date().toISOString(), status: 'sent', quotedId: quotedId || null, reaction: null,
  };
  storeMessage(id, entry);
  touchConversation(id, chatId, entry, true);
  emitToTenant(id, 'whatsapp:message', entry);
  logActivity(id, 'you', 'send_message', `To ${chatId}: ${(message || '').slice(0, 80)}`);
  return { ok: true, to: groupJid || cleanPhone(phone), chatId, messageId: sentKey };
};

export const reactToMessage = async (tenantId, chatId, messageId, emoji) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') throw new Error('Not connected. Scan QR first.');
  await state.sock.sendMessage(chatId, { react: { text: emoji || '', key: { remoteJid: chatId, id: messageId, fromMe: false } } });
  const list = db.messages[id] || [];
  const stored = list.find(x => x.id === messageId);
  if (stored) { stored.reaction = emoji || null; persist('messages'); }
  return { ok: true };
};

export const forwardMessage = async (tenantId, messageId, toChatId) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') throw new Error('Not connected. Scan QR first.');
  const stored = (db.messages[id] || []).find(x => x.id === messageId);
  if (!stored) throw new Error('Message not found.');
  // Baileys forward needs the original protobuf; we only persist text/caption, so
  // forward as a fresh message carrying the same content (marked forwarded).
  const text = stored.text ? `Forwarded: ${stored.text}` : `Forwarded [${stored.type}]`;
  const res = await state.sock.sendMessage(toChatId, { text });
  return { ok: true, forwardedVia: 'resend', messageId: res?.key?.id || null };
};

export const getProfilePic = async (tenantId, chatId) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') return { url: null, available: false, reason: 'not connected' };
  try {
    const url = await state.sock.profilePictureUrl(chatId, 'image');
    return { url: url || null, available: !!url };
  } catch (e) {
    // WhatsApp hides profile pictures for privacy / non-contacts — expected, not an error.
    return { url: null, available: false, reason: 'hidden by WhatsApp privacy' };
  }
};

export const getPresence = (tenantId, chatId) => {
  const id = cleanTenantId(tenantId);
  const mem = presenceMap.get(id)?.get(chatId);
  const stored = db.presence[id]?.[chatId];
  const rec = mem || stored || null;
  if (!rec) return { chatId, presence: 'unknown', lastSeen: null, updatedAt: null };
  return { chatId, ...rec };
};

export const getGroups = async (tenantId, force = false) => {
  const id = cleanTenantId(tenantId);
  if (!force && db.groupsCache[id]?.length) return db.groupsCache[id];
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') {
    if (db.groupsCache[id]?.length) return db.groupsCache[id];
    throw new Error('Not connected. Scan QR first.');
  }
  const groups = await state.sock.groupFetchAllParticipating();
  const list = Object.values(groups).map(g => ({ jid: g.id, name: g.subject, size: g.participants?.length || 0, updatedAt: new Date().toISOString() }));
  db.groupsCache[id] = list; persist('groupsCache');
  return list;
};

export const getSettings = (tenantId) => (db.settings && db.settings[cleanTenantId(tenantId)]) || { gapMin: 3, gapMax: 8 };
export const setSettings = (tenantId, s) => {
  if (!db.settings) db.settings = {};
  const cur = getSettings(tenantId);
  const next = { gapMin: Math.max(1, Number(s.gapMin) || cur.gapMin), gapMax: Math.max(1, Number(s.gapMax) || cur.gapMax) };
  if (next.gapMax < next.gapMin) next.gapMax = next.gapMin;
  db.settings[cleanTenantId(tenantId)] = next;
  persist('settings');
  return next;
};

export function recordDelivery(tenantId, to, text, ok, error) {
  const id = cleanTenantId(tenantId);
  if (!db.analytics[id]) db.analytics[id] = { sent: 0, failed: 0, byDay: {}, log: [] };
  const a = db.analytics[id];
  const day = new Date().toISOString().slice(0, 10);
  a.byDay[day] = a.byDay[day] || { sent: 0, failed: 0 };
  if (ok) { a.sent++; a.byDay[day].sent++; } else { a.failed++; a.byDay[day].failed++; }
  a.log.unshift({ to, text: String(text || '').slice(0, 200), ok, error: error || '', time: new Date().toISOString() });
  a.log = a.log.slice(0, 200);
  persist('analytics');
}

export const getAnalytics = (tenantId) => {
  const id = cleanTenantId(tenantId);
  return db.analytics[id] || { sent: 0, failed: 0, byDay: {}, log: [] };
};

// Campaign scheduler: send due campaigns (individual numbers AND groups), per-target results
export async function runDueCampaigns() {
  const now = Date.now();
  for (const tenantId of Object.keys(db.campaigns || {})) {
    const list = db.campaigns[tenantId] || [];
    for (const c of list) {
      if (c.status !== 'scheduled' || !c.scheduledAt || new Date(c.scheduledAt).getTime() > now) continue;
      c.status = 'running'; c.results = c.results || []; persist('campaigns');
      let sent = 0, failed = 0;
      const targets = c.targetType === 'group' ? (c.groupJids || []) : (c.phones || []);
      for (const t of targets) {
        if (c.results.some(r => r.target === t && r.ok)) continue; // don't resend successes on retry
        try {
          await sendMessage(tenantId, c.targetType === 'group' ? { groupJid: t, message: c.message, attachments: c.attachments || [] } : { phone: t, message: c.message, attachments: c.attachments || [] });
          sent++; c.results.push({ target: t, ok: true, time: new Date().toISOString() });
        } catch (e) { failed++; c.results.push({ target: t, ok: false, time: new Date().toISOString(), error: e.message }); }
        persist('campaigns');
        await sleep(1000);
      }
      c.sent = (c.results || []).filter(r => r.ok).length;
      c.failed = (c.results || []).filter(r => !r.ok).length;
      c.status = c.failed > 0 && c.sent === 0 ? 'failed' : 'done';
      c.finishedAt = new Date().toISOString();
      persist('campaigns');
      pushNotification(tenantId, 'campaign', `Campaign "${c.name}" ${c.status}`, `${c.sent} sent, ${c.failed} failed`);
      emitToTenant(tenantId, 'whatsapp:notification', { type: 'campaign', title: `Campaign "${c.name}" ${c.status}`, body: `${c.sent} sent, ${c.failed} failed` });
      logActivity(tenantId, 'scheduler', 'campaign_run', `${c.name}: ${c.sent} sent, ${c.failed} failed`);
    }
  }
  // Recurring: create next occurrence when due
  await runDueRecurring();
}

// Recurring scheduler: when a recurring schedule is due, create a campaign from its template
export async function runDueRecurring() {
  const now = Date.now();
  for (const tenantId of Object.keys(db.recurring || {})) {
    const list = db.recurring[tenantId] || [];
    for (const r of list) {
      if (r.status !== 'active' || !r.nextRun || new Date(r.nextRun).getTime() > now) continue;
      const tpl = (db.templates[tenantId] || []).find(t => t.id === r.templateId);
      if (!tpl) { r.status = 'cancelled'; persist('recurring'); continue; }
      const campaign = {
        id: uid(), name: `${r.name || tpl.name} (recurring)`, message: tpl.text,
        targetType: r.targetType || 'individual', phones: r.phones || [], groupJids: r.groupJids || tpl.groupJids || [],
        attachments: tpl.attachments || [], scheduledAt: new Date().toISOString(), status: 'scheduled',
        createdAt: new Date().toISOString(), sent: 0, failed: 0, results: [], recurringId: r.id,
      };
      if (!db.campaigns[tenantId]) db.campaigns[tenantId] = [];
      db.campaigns[tenantId].push(campaign); persist('campaigns');
      r.lastRun = new Date().toISOString();
      r.nextRun = nextOccurrence(r);
      if (r.repeatUntil && r.nextRun && new Date(r.nextRun).getTime() > new Date(r.repeatUntil).getTime()) r.status = 'cancelled';
      persist('recurring');
    }
  }
}

export function nextOccurrence(r) {
  // r.time = "HH:MM"; repeat: daily|weekly|days
  const [hh, mm] = String(r.time || '12:00').split(':').map(Number);
  const d = new Date();
  d.setHours(hh || 12, mm || 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  if (r.repeat === 'weekly') {
    const targetDay = (r.days && r.days[0] != null) ? r.days[0] : d.getDay();
    while (d.getDay() !== targetDay || d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  } else if (r.repeat === 'days' && Array.isArray(r.days) && r.days.length) {
    let guard = 0;
    while ((!r.days.includes(d.getDay()) || d.getTime() <= Date.now()) && guard++ < 8) d.setDate(d.getDate() + 1);
  }
  return d.toISOString();
}

export const disconnectSession = async (tenantId, wipeAuth = false) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (state?.sock) { try { await state.sock.logout(); } catch {} try { state.sock.end(undefined); } catch {} }
  if (state?.watchdog) clearTimeout(state.watchdog);
  if (wipeAuth) { try { fs.rmSync(sessionPath(id), { recursive: true, force: true }); } catch {} }
  sessions.delete(id);
  emitToTenant(id, 'whatsapp:disconnected', { tenantId: id });
  return { ok: true };
};

export const getIncomingMessages = (tenantId) => incomingMessages.get(cleanTenantId(tenantId)) || [];

export const getAutoReply = (tenantId) => autoReply.get(cleanTenantId(tenantId)) || { enabled: false, replyText: '', keyword: '' };

export const setAutoReply = (tenantId, { enabled, replyText, keyword }) => {
  const rule = { enabled: enabled === true, replyText: String(replyText || '').slice(0, 1000), keyword: String(keyword || '').slice(0, 100) };
  autoReply.set(cleanTenantId(tenantId), rule);
  return rule;
};

export const reconnectSavedSessions = async () => {
  const base = path.join(process.cwd(), '.wa_sessions');
  if (!fs.existsSync(base)) return [];
  const found = [];
  for (const d of fs.readdirSync(base)) {
    if (!d.startsWith('session_')) continue;
    if (!fs.existsSync(path.join(base, d, 'creds.json'))) continue;
    const tenantId = d.replace(/^session_/, '');
    found.push(tenantId);
    initializeSession(tenantId).catch(() => {});
  }
  return found;
};
