// Simple JSON-file store for CRM + platform data.
// On Render Free the disk is ephemeral, so data survives restarts only with a
// persistent disk (Starter plan). In memory it always works while the server runs.
import fs from 'fs';
import path from 'path';

const dir = path.join(process.cwd(), 'data');
try { fs.mkdirSync(dir, { recursive: true }); } catch {}
try { fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true }); } catch {}

function load(name, fallback) {
  try {
    const f = path.join(dir, name + '.json');
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {}
  return fallback;
}
function save(name, value) {
  try { fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value, null, 2)); } catch {}
}

export const db = {
  contacts: load('contacts', {}),      // tenant -> [{id, name, phone, tags, notes, createdAt}]
  campaigns: load('campaigns', {}),    // tenant -> [{id, name, message, phones, scheduledAt, status, createdAt, sent, failed, results:[{target,ok,time,error}]}]
  chatbot: load('chatbot', {}),        // tenant -> {enabled, defaultReply, rules:[{keyword, reply}]}
  analytics: load('analytics', {}),    // tenant -> {sent, failed, byDay:{}, log:[]}
  inbox: load('inbox', {}),            // tenant -> {msgId: {agent, status, note}}
  settings: load('settings', {}),      // tenant -> {gapMin, gapMax} seconds, random gap between sends
  // ---- v5 platform collections ----
  messages: load('messages', {}),      // tenant -> [{id, chatId, from, fromMe, name, text, type, time, status, quotedId, mediaPath, reaction}]
  conversations: load('conversations', {}), // tenant -> [{chatId, name, phone, isGroup, lastMessage, lastTime, unread, pinned, archived, participants, agent, status, notes:[]}]
  templates: load('templates', {}),    // tenant -> [{id, name, text, attachments, groupJids, preferredTime, createdAt}]
  recurring: load('recurring', {}),    // tenant -> [{id, templateId, name, targetType, phones, groupJids, time, repeat, days, repeatUntil, status, lastRun, nextRun}]
  quickReplies: load('quickReplies', {}), // tenant -> [{id, title, text}]
  staff: load('staff', {}),            // tenant -> [{id, name, role, pin, createdAt}]
  notifications: load('notifications', {}), // tenant -> [{id, type, title, body, time, read}]
  activityLog: load('activityLog', {}), // tenant -> [{id, actor, action, detail, time}]
  followups: load('followups', {}),    // tenant -> [{id, contactPhone, note, date, done, createdAt}]
  automation: load('automation', {}),  // tenant -> {enabled, welcome:{enabled,text}, away:{enabled,text,businessStart,businessEnd,days}, followupDefault}
  presence: load('presence', {}),      // tenant -> {chatId: {presence, lastSeen, updatedAt}}
  groupsCache: load('groupsCache', {}), // tenant -> [{jid, name, size, updatedAt}]
  // ---- v5.2 collections ----
  aiSettings: load('aiSettings', {}),  // tenant -> {enabled, model, instructions, replyToGroups}
  lidMap: load('lidMap', {}),          // tenant -> {lidChatId: phoneJid} — LID -> phone number mapping learned from incoming messages (remoteJidAlt) so we can reply to LID-only chats
  // ---- v5.6 collections ----
  warmup: load('warmup', {}),          // {settings:{...}, state:{date, sentToday, sentThisHour, exchangesToday, nextExchangeAt, exchange, lastNote, log:[]}}
  disconnectLog: load('disconnectLog', {}), // tenant -> [{time}] — disconnect events (last 48h kept), used by Health
  // ---- v5.7 multi-account registry ----
  // Attached accounts, in the order they were added. 'main' + 'main2' are the
  // original two; "Add account" appends main3, main4, ... here so the account
  // switcher knows about an account even before it ever connects.
  tenants: load('tenants', ['main', 'main2']),
  // ---- v5.8 collections ----
  // Instructions mode: 'shared' (one instruction text for ALL accounts) or
  // 'custom' (each account keeps its own aiSettings[t].instructions — a
  // different business per account). The two texts are stored SEPARATELY
  // so switching modes never wipes the other one.
  aiConfig: load('aiConfig', { instrMode: 'shared', sharedInstructions: '' }),
  groupCreator: load('groupCreator', { jobs: [] }), // v5.8: {jobs:[{id, tenantId, nameMode, pattern, count, members, windowMinutes, status, items:[{name, createAt, status, groupJid, inviteLink, error}]}]}
};

export const persist = (name) => save(name, db[name]);

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ---- v5.7 multi-account registry ----
// All attached account ids, in a stable display order: main, main2, main3...
// (numeric), then any custom names alphabetically. Sources: the registry
// itself, tenants that have any stored data, and saved session folders.
export function knownTenants() {
  const set = new Set(Array.isArray(db.tenants) ? db.tenants : ['main', 'main2']);
  for (const map of [db.campaigns, db.conversations, db.messages, db.contacts, db.groupsCache, db.analytics]) {
    for (const k of Object.keys(map || {})) set.add(k);
  }
  try {
    const base = path.join(process.cwd(), '.wa_sessions');
    if (fs.existsSync(base)) for (const d of fs.readdirSync(base)) {
      if (d.startsWith('session_') && fs.existsSync(path.join(base, d, 'creds.json'))) set.add(d.replace(/^session_/, ''));
    }
  } catch {}
  set.delete('all'); // 'all' is a view, never an account
  const arr = [...set];
  const rank = (t) => {
    if (t === 'main') return 0;
    const m = /^main(\d+)$/.exec(t);
    return m ? Number(m[1]) : 1000;
  };
  arr.sort((a, b) => (rank(a) - rank(b)) || a.localeCompare(b));
  return arr;
}

// "Account 1 — main", "Account 2 — main2", ... (index in knownTenants()).
export function accountLabel(tenantId) {
  const idx = knownTenants().indexOf(tenantId);
  return idx >= 0 ? `Account ${idx + 1} — ${tenantId}` : tenantId;
}

export function ensureTenant(id) {
  const clean = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean || clean === 'all') return null;
  if (!Array.isArray(db.tenants)) db.tenants = ['main', 'main2'];
  if (!db.tenants.includes(clean)) { db.tenants.push(clean); persist('tenants'); }
  return clean;
}

// Next free "mainN" id: main3, then main4, ... (never reuses an existing one).
export function nextTenantId() {
  const known = new Set(knownTenants());
  let n = 3;
  while (known.has('main' + n)) n++;
  return 'main' + n;
}

export function tenantList(map, tenant) {
  if (!map[tenant]) map[tenant] = [];
  return map[tenant];
}
export function tenantObj(map, tenant) {
  if (!map[tenant]) map[tenant] = {};
  return map[tenant];
}

// Deduped message store. Returns true if it was new.
// v5.6: per-chat long memory — keep the last 100 messages of every chat
// (older ones of that chat are dropped) so Gemini can remember a chat from
// 2 days ago. The global cap stays 5000.
export function storeMessage(tenant, msg) {
  const list = tenantList(db.messages, tenant);
  if (msg.id && list.some(m => m.id === msg.id)) return false;
  list.push(msg);
  if (list.length > 5000) list.splice(0, list.length - 5000);
  const chatMsgs = list.filter(m => m.chatId === msg.chatId);
  if (chatMsgs.length > 100) {
    let excess = chatMsgs.length - 100;
    for (let i = 0; i < list.length && excess > 0; i++) {
      if (list[i].chatId === msg.chatId) { list.splice(i, 1); i--; excess--; }
    }
  }
  persist('messages');
  return true;
}

export function upsertConversation(tenant, chatId, patch) {
  const list = tenantList(db.conversations, tenant);
  let c = list.find(x => x.chatId === chatId);
  if (!c) { c = { chatId, name: '', phone: '', isGroup: chatId.endsWith('@g.us'), lastMessage: '', lastTime: '', unread: 0, pinned: false, archived: false, participants: [], agent: '', status: 'open', notes: [] }; list.push(c); }
  Object.assign(c, patch);
  persist('conversations');
  return c;
}

export function pushNotification(tenant, type, title, body) {
  const list = tenantList(db.notifications, tenant);
  list.unshift({ id: uid(), type, title, body: String(body || '').slice(0, 300), time: new Date().toISOString(), read: false });
  if (list.length > 200) list.length = 200;
  persist('notifications');
  return list[0];
}

export function logActivity(tenant, actor, action, detail) {
  const list = tenantList(db.activityLog, tenant);
  list.unshift({ id: uid(), actor: actor || 'system', action, detail: String(detail || '').slice(0, 300), time: new Date().toISOString() });
  if (list.length > 500) list.length = 500;
  persist('activityLog');
}

export const uploadsDir = path.join(dir, 'uploads');
