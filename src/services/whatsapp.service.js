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
} from '@whiskeysockets/baileys';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { emitToTenant } from '../core/socket.js';
import { cleanTenantId, sessionPath, cleanPhone, chatIdFor, isImageName } from './whatsapp.helpers.js';
import { db, persist, uid } from './store.js';

const pinoLogger = pino({ level: 'silent' });
const sessions = new Map(); // tenantId -> state object
const lastSendAt = new Map();
const incomingMessages = new Map(); // tenantId -> [{from, name, text, time, id}] newest first, max 50
const autoReply = new Map(); // tenantId -> {enabled, replyText, keyword}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomDelay = () => 3000 + Math.floor(Math.random() * 5000); // guide: 3-8 sec pacing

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

export const initializeSession = async (tenantId, forceNew = false) => {
  const id = cleanTenantId(tenantId);
  let state = sessions.get(id);
  if (state && (state.status === 'CONNECTED' || state.status === 'QR_READY' || state.status === 'CODE_READY' || state.status === 'INITIALIZING')) {
    return getStatus(id); // no duplicate work — guide
  }
  if (!state) { state = baseState(id); sessions.set(id, state); }

  // Close stuck/failed old socket first
  if (state.sock) { try { state.sock.end(undefined); } catch {} state.sock = null; }
  if (state.watchdog) clearTimeout(state.watchdog);

  const dir = sessionPath(id);
  if (forceNew) {
    // Delete saved login only if incomplete — simplest safe rule: if no creds.json, wipe folder
    const credsFile = path.join(dir, 'creds.json');
    if (!fs.existsSync(credsFile)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }

  setStatus(state, 'INITIALIZING', { qrCode: null, pairingCode: null, error: null });

  // 45-second watchdog — guide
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
    // On a VPS there is usually no proxy — agent stays undefined (direct).
    // On this dev VM traffic goes via the egress proxy, so Baileys needs it.
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

    const sock = makeWASocket({
      version,
      agent,
      auth: { creds: authState.creds, keys: authState.keys },
      logger: pinoLogger,
      printQRInTerminal: false,
      browser: Browsers.macOS('Chrome'),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => true, // guide: without this phone can stick on 'Couldn't connect'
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

    // Incoming messages: save to inbox + auto-reply if enabled
    sock.ev.on('messages.upsert', async ({ messages }) => {
      for (const m of messages || []) {
        if (!m.message || m.key?.fromMe) continue;
        const text = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || '';
        if (!text) continue;
        const from = (m.key?.remoteJid || '').replace('@s.whatsapp.net', '');
        const entry = { id: m.key?.id || '', from, name: m.pushName || '', text, time: new Date().toISOString() };
        const list = incomingMessages.get(id) || [];
        list.unshift(entry);
        incomingMessages.set(id, list.slice(0, 50));
        emitToTenant(id, 'whatsapp:message', entry);
        const rule = autoReply.get(id);
        const bot = db.chatbot[id];
        // Chatbot rules (v4): keyword rules first, then default reply
        let botReply = null;
        if (bot?.enabled) {
          const kw = text.toLowerCase();
          const hit = (bot.rules || []).find(r => r.keyword && kw.includes(r.keyword.toLowerCase()));
          botReply = hit ? hit.reply : (bot.defaultReply || null);
        }
        if (!botReply && rule?.enabled && rule.replyText) {
          const kw = (rule.keyword || '').trim().toLowerCase();
          if (!kw || text.toLowerCase().includes(kw)) botReply = rule.replyText;
        }
        if (botReply) {
          try { await sleep(2000); await sock.sendMessage(m.key.remoteJid, { text: botReply }); } catch {}
        }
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
          // Guide: 515 restart right after QR scan is normal — reconnect after 1s
          setTimeout(() => initializeSession(id).catch(() => {}), 1000);
          return;
        }
        if (state.watchdog) clearTimeout(state.watchdog);
        setStatus(state, 'DISCONNECTED', { error: lastDisconnect?.error?.message || `Connection closed (${code || 'unknown'})` });
        emitToTenant(id, 'whatsapp:disconnected', { tenantId: id });
      }
    });
  } catch (err) {
    if (state.watchdog) clearTimeout(state.watchdog);
    setStatus(state, 'FAILED', { error: err?.message || String(err) });
  }
  return getStatus(id);
};

export const requestPairingCode = async (tenantId, rawPhone) => {
  const id = cleanTenantId(tenantId);
  let state = sessions.get(id);
  if (!state?.sock || state.status === 'DISCONNECTED' || state.status === 'FAILED') {
    await initializeSession(id);
    state = sessions.get(id);
    // wait up to 10s for socket to be ready for pairing
    for (let i = 0; i < 20 && (!state?.sock || state.status === 'INITIALIZING'); i++) await sleep(500);
  }
  if (!state?.sock) throw new Error('Session not ready. Click Connect first.');
  const phone = cleanPhone(rawPhone);
  if (phone.length < 10 || phone.length > 15) throw new Error('Invalid phone number.');
  const code = await state.sock.requestPairingCode(phone);
  const formatted = code.match(/.{1,4}/g).join('-'); // ABCD-1234
  state.pairingCode = formatted;
  setStatus(state, 'CODE_READY');
  return { pairingCode: formatted, phone };
};

export const sendMessage = async (tenantId, { phone, message, attachments = [], groupJid }) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') throw new Error('Not connected. Scan QR first.');
  // Random gap: configurable per tenant, default 3-8s (guide anti-ban rule)
  const settings = (db.settings && db.settings[id]) || { gapMin: 3, gapMax: 8 };
  const gapMin = Math.max(1, Number(settings.gapMin) || 3);
  const gapMax = Math.max(gapMin, Number(settings.gapMax) || 8);
  const last = lastSendAt.get(id) || 0;
  const randomGap = gapMin * 1000 + Math.floor(Math.random() * (gapMax - gapMin + 1) * 1000);
  const wait = randomGap - (Date.now() - last);
  if (wait > 0 && last) await sleep(Math.min(wait, gapMax * 1000));
  const chatId = groupJid || chatIdFor(phone);
  const sock = state.sock;
  try {
    if (message?.trim()) await sock.sendMessage(chatId, { text: message.trim() });
    for (const att of attachments) {
      await sleep(1000);
      if (isImageName(att.name || att.url || '')) {
        await sock.sendMessage(chatId, { image: { url: att.url }, caption: att.name || '' });
      } else {
        await sock.sendMessage(chatId, { document: { url: att.url }, fileName: att.name || 'file.pdf', mimetype: 'application/pdf' });
      }
    }
    recordDelivery(id, groupJid || cleanPhone(phone), message, true);
  } catch (e) {
    recordDelivery(id, groupJid || cleanPhone(phone), message, false, e.message);
    throw e;
  }
  lastSendAt.set(id, Date.now());
  return { ok: true, to: groupJid || cleanPhone(phone), chatId };
};

export const getGroups = async (tenantId) => {
  const id = cleanTenantId(tenantId);
  const state = sessions.get(id);
  if (!state?.sock || state.status !== 'CONNECTED') throw new Error('Not connected. Scan QR first.');
  const groups = await state.sock.groupFetchAllParticipating();
  return Object.values(groups).map(g => ({ jid: g.id, name: g.subject, size: g.participants?.length || 0 }));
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

// Campaign scheduler: send due campaigns (individual numbers AND groups)
export async function runDueCampaigns() {
  const now = Date.now();
  for (const tenantId of Object.keys(db.campaigns || {})) {
    const list = db.campaigns[tenantId] || [];
    for (const c of list) {
      if (c.status !== 'scheduled' || !c.scheduledAt || new Date(c.scheduledAt).getTime() > now) continue;
      c.status = 'running'; persist('campaigns');
      let sent = 0, failed = 0;
      const targets = c.targetType === 'group' ? (c.groupJids || []) : (c.phones || []);
      for (const t of targets) {
        try {
          await sendMessage(tenantId, c.targetType === 'group' ? { groupJid: t, message: c.message, attachments: c.attachments || [] } : { phone: t, message: c.message, attachments: c.attachments || [] });
          sent++;
        } catch { failed++; }
        await sleep(1000);
      }
      c.sent = sent; c.failed = failed; c.status = 'done'; c.finishedAt = new Date().toISOString();
      persist('campaigns');
    }
  }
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

// Reconnect on startup — guide: scan .wa_sessions/ for folders with valid creds.json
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
