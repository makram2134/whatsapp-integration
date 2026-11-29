import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { db, persist, uid, tenantList, tenantObj, logActivity, pushNotification, uploadsDir } from '../services/store.js';
import * as svc from '../services/whatsapp.service.js';
import { cleanPhone } from '../services/whatsapp.helpers.js';

// ---- File upload (gallery / file picker) ----
// Accepts image/*, video/*, audio/*, PDF and common docs, max 25 MB.
// Stored in data/uploads/ with a unique safe filename; served at /uploads/<file>.
const ALLOWED_MIME = /^(image|video|audio)\//;
const ALLOWED_EXT = /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip)$/i;
export const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
      const safe = String(file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'file';
      cb(null, Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) + '_' + safe);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.test(file.mimetype || '') || ALLOWED_EXT.test(file.originalname || '')) cb(null, true);
    else cb(new Error('File type not allowed. Images, videos, audio, PDF and documents only.'));
  },
}).single('file');

export const uploadFile = (req, res) => {
  if (!req.file) return res.status(400).json({ status: false, error: 'No file received. Choose a file first.' });
  const f = req.file;
  const data = { url: '/uploads/' + f.filename, name: f.originalname, mime: f.mimetype, size: f.size };
  res.json({ status: true, ...data, data });
};

// ---- Groups + their scheduled posts (names, never fake) ----
// Built from campaigns + the groups cache (filled when connected + "Load my groups").
// Groups whose name is unknown (cache empty / not fetched) come back with groupName: null.
export const getGroupsSchedule = (req, res) => {
  const t = tenantOf(req);
  const cache = db.groupsCache[t] || [];
  const nameByJid = {};
  for (const g of cache) nameByJid[g.jid] = g.name;
  const camps = db.campaigns[t] || [];
  const byJid = {};
  const ensure = (jid) => { if (!byJid[jid]) byJid[jid] = { groupJid: jid, groupName: nameByJid[jid] || null, upcoming: [] }; return byJid[jid]; };
  for (const c of camps) {
    if (c.targetType !== 'group' || !Array.isArray(c.groupJids)) continue;
    if (!['scheduled', 'running', 'paused'].includes(c.status)) continue;
    for (const jid of c.groupJids) {
      ensure(jid).upcoming.push({ campaignId: c.id, name: c.name, scheduledAt: c.scheduledAt || null, status: c.status, message: (c.message || '').slice(0, 120) });
    }
  }
  for (const g of cache) ensure(g.jid); // groups with no upcoming posts still listed
  const out = Object.values(byJid).map(g => ({ ...g, upcoming: g.upcoming.sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0)) }));
  out.sort((a, b) => (a.groupName || a.groupJid).localeCompare(b.groupName || b.groupJid));
  res.json({ status: true, data: out });
};

const tenantOf = (req) => req.headers['x-tenant-id'] || req.query.tenant || req.body?.tenantId || 'main';
const list = (map, t) => tenantList(map, t);

// ---------- Conversations / Live Chat ----------
export const getConversations = (req, res) => {
  const t = tenantOf(req);
  let convs = [...list(db.conversations, t)];
  const { filter, q } = req.query;
  if (filter === 'unread') convs = convs.filter(c => (c.unread || 0) > 0);
  if (filter === 'individual') convs = convs.filter(c => !c.isGroup);
  if (filter === 'group') convs = convs.filter(c => c.isGroup);
  if (filter === 'archived') convs = convs.filter(c => c.archived);
  else convs = convs.filter(c => !c.archived);
  if (q) { const s = String(q).toLowerCase(); convs = convs.filter(c => (c.name || '').toLowerCase().includes(s) || (c.phone || '').includes(s) || (c.lastMessage || '').toLowerCase().includes(s)); }
  convs.sort((a, b) => (b.pinned - a.pinned) || (new Date(b.lastTime || 0) - new Date(a.lastTime || 0)));
  // attach real presence where known (unknown otherwise — never fake)
  const out = convs.map(c => ({ ...c, presence: svc.getPresence(t, c.chatId) }));
  res.json({ status: true, data: out });
};

export const getConversationMessages = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const msgs = (db.messages[t] || []).filter(m => m.chatId === chatId).sort((a, b) => new Date(a.time) - new Date(b.time));
  res.json({ status: true, data: msgs });
};

export const markRead = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (c) { c.unread = 0; persist('conversations'); }
  res.json({ status: true });
};

export const markUnread = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (c) { c.unread = (c.unread || 0) + 1; persist('conversations'); }
  res.json({ status: true });
};

export const pinConversation = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.pinned = req.body?.pinned !== undefined ? !!req.body.pinned : !c.pinned;
  persist('conversations');
  res.json({ status: true, data: c });
};

export const archiveConversation = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.archived = req.body?.archived !== undefined ? !!req.body.archived : !c.archived;
  persist('conversations');
  res.json({ status: true, data: c });
};

export const deleteConversation = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  db.conversations[t] = (db.conversations[t] || []).filter(x => x.chatId !== chatId);
  db.messages[t] = (db.messages[t] || []).filter(x => x.chatId !== chatId);
  persist('conversations'); persist('messages');
  res.json({ status: true });
};

export const addNote = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.notes = c.notes || [];
  c.notes.push({ id: uid(), author: String(req.body?.author || 'admin'), text: String(req.body?.text || '').slice(0, 1000), time: new Date().toISOString() });
  persist('conversations');
  res.json({ status: true, data: c.notes });
};

export const reactMessage = async (req, res) => {
  try {
    const t = tenantOf(req);
    const chatId = decodeURIComponent(req.params.chatId);
    const data = await svc.reactToMessage(t, chatId, req.body?.messageId, req.body?.emoji || '');
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const forwardMessage = async (req, res) => {
  try {
    const t = tenantOf(req);
    const data = await svc.forwardMessage(t, req.body?.messageId, req.body?.toChatId);
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const getPresence = (req, res) => {
  const t = tenantOf(req);
  res.json({ status: true, data: svc.getPresence(t, decodeURIComponent(req.params.chatId)) });
};

export const getProfilePic = async (req, res) => {
  const t = tenantOf(req);
  const data = await svc.getProfilePic(t, req.query.chatId || '');
  res.json({ status: true, data });
};

// ---------- Templates ----------
export const getTemplates = (req, res) => res.json({ status: true, data: list(db.templates, tenantOf(req)) });
export const createTemplate = (req, res) => {
  const t = tenantOf(req);
  const tpl = {
    id: uid(), name: String(req.body?.name || 'Template').slice(0, 100),
    text: String(req.body?.text || '').slice(0, 4000),
    attachments: Array.isArray(req.body?.attachments) ? req.body.attachments : [],
    groupJids: Array.isArray(req.body?.groupJids) ? req.body.groupJids : [],
    preferredTime: String(req.body?.preferredTime || ''),
    createdAt: new Date().toISOString(),
  };
  if (!tpl.text) return res.status(400).json({ status: false, error: 'Text required.' });
  list(db.templates, t).push(tpl); persist('templates');
  res.json({ status: true, data: tpl });
};
export const deleteTemplate = (req, res) => {
  const t = tenantOf(req);
  db.templates[t] = (db.templates[t] || []).filter(x => x.id !== req.params.id); persist('templates');
  res.json({ status: true });
};

// ---------- Recurring ----------
export const getRecurring = (req, res) => res.json({ status: true, data: list(db.recurring, tenantOf(req)) });
export const createRecurring = (req, res) => {
  const t = tenantOf(req);
  const tpl = (db.templates[t] || []).find(x => x.id === req.body?.templateId);
  if (!tpl) return res.status(400).json({ status: false, error: 'Template not found.' });
  const r = {
    id: uid(), templateId: tpl.id, name: tpl.name,
    targetType: req.body?.targetType === 'group' ? 'group' : 'individual',
    phones: (Array.isArray(req.body?.phones) ? req.body.phones : []).map(p => cleanPhone(p)).filter(Boolean),
    groupJids: Array.isArray(req.body?.groupJids) ? req.body.groupJids : (tpl.groupJids || []),
    time: String(req.body?.time || tpl.preferredTime || '12:00'),
    repeat: ['daily', 'weekly', 'days'].includes(req.body?.repeat) ? req.body.repeat : 'daily',
    days: Array.isArray(req.body?.days) ? req.body.days.map(Number) : [],
    repeatUntil: req.body?.repeatUntil || null,
    status: 'active', lastRun: null, nextRun: null, createdAt: new Date().toISOString(),
  };
  r.nextRun = svc.nextOccurrence(r);
  list(db.recurring, t).push(r); persist('recurring');
  res.json({ status: true, data: r });
};
export const setRecurringStatus = (req, res) => {
  const t = tenantOf(req);
  const r = (db.recurring[t] || []).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ status: false, error: 'Not found.' });
  const action = req.params.action; // pause | resume | cancel
  r.status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled';
  if (action === 'resume' && !r.nextRun) r.nextRun = svc.nextOccurrence(r);
  persist('recurring');
  res.json({ status: true, data: r });
};

// ---------- Quick replies ----------
export const getQuickReplies = (req, res) => res.json({ status: true, data: list(db.quickReplies, tenantOf(req)) });
export const createQuickReply = (req, res) => {
  const t = tenantOf(req);
  const q = { id: uid(), title: String(req.body?.title || '').slice(0, 100), text: String(req.body?.text || '').slice(0, 2000) };
  if (!q.title || !q.text) return res.status(400).json({ status: false, error: 'Title and text required.' });
  list(db.quickReplies, t).push(q); persist('quickReplies');
  res.json({ status: true, data: q });
};
export const deleteQuickReply = (req, res) => {
  const t = tenantOf(req);
  db.quickReplies[t] = (db.quickReplies[t] || []).filter(x => x.id !== req.params.id); persist('quickReplies');
  res.json({ status: true });
};

// ---------- Automation ----------
export const getAutomation = (req, res) => {
  const t = tenantOf(req);
  res.json({ status: true, data: db.automation[t] || { enabled: false, welcome: { enabled: false, text: '' }, away: { enabled: false, text: '', businessStart: 9, businessEnd: 18, days: [1, 2, 3, 4, 5] } } });
};
export const setAutomation = (req, res) => {
  const t = tenantOf(req);
  const b = req.body || {};
  db.automation[t] = {
    enabled: b.enabled === true,
    welcome: { enabled: !!b.welcome?.enabled, text: String(b.welcome?.text || '').slice(0, 1000) },
    away: { enabled: !!b.away?.enabled, text: String(b.away?.text || '').slice(0, 1000), businessStart: Number(b.away?.businessStart ?? 9), businessEnd: Number(b.away?.businessEnd ?? 18), days: Array.isArray(b.away?.days) ? b.away.days.map(Number) : [1, 2, 3, 4, 5] },
  };
  persist('automation');
  res.json({ status: true, data: db.automation[t] });
};

// ---------- Follow-ups ----------
export const getFollowups = (req, res) => {
  const t = tenantOf(req);
  const all = list(db.followups, t);
  if (req.query.due === '1') return res.json({ status: true, data: all.filter(f => !f.done && new Date(f.date).getTime() <= Date.now()) });
  res.json({ status: true, data: all });
};
export const createFollowup = (req, res) => {
  const t = tenantOf(req);
  const f = { id: uid(), contactPhone: cleanPhone(req.body?.contactPhone || ''), note: String(req.body?.note || '').slice(0, 500), date: req.body?.date || new Date().toISOString(), done: false, createdAt: new Date().toISOString() };
  if (!f.contactPhone) return res.status(400).json({ status: false, error: 'Phone required.' });
  list(db.followups, t).push(f); persist('followups');
  res.json({ status: true, data: f });
};
export const setFollowupDone = (req, res) => {
  const t = tenantOf(req);
  const f = (db.followups[t] || []).find(x => x.id === req.params.id);
  if (!f) return res.status(404).json({ status: false, error: 'Not found.' });
  f.done = true; persist('followups');
  res.json({ status: true, data: f });
};

// ---------- Staff / Team ----------
export const getStaff = (req, res) => res.json({ status: true, data: list(db.staff, tenantOf(req)) });
export const createStaff = (req, res) => {
  const t = tenantOf(req);
  const s = { id: uid(), name: String(req.body?.name || '').slice(0, 100), role: req.body?.role === 'admin' ? 'admin' : 'agent', pin: String(req.body?.pin || '').slice(0, 20), createdAt: new Date().toISOString() };
  if (!s.name) return res.status(400).json({ status: false, error: 'Name required.' });
  list(db.staff, t).push(s); persist('staff');
  res.json({ status: true, data: s });
};
export const deleteStaff = (req, res) => {
  const t = tenantOf(req);
  db.staff[t] = (db.staff[t] || []).filter(x => x.id !== req.params.id); persist('staff');
  res.json({ status: true });
};
export const transferChat = (req, res) => {
  const t = tenantOf(req);
  const chatId = decodeURIComponent(req.params.chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  const from = c.agent || 'unassigned';
  c.agent = String(req.body?.agent || '');
  persist('conversations');
  logActivity(t, req.body?.by || 'admin', 'transfer_chat', `${chatId}: ${from} -> ${c.agent}`);
  res.json({ status: true, data: c });
};
export const getActivityLog = (req, res) => res.json({ status: true, data: list(db.activityLog, tenantOf(req)).slice(0, 100) });

// ---------- Notifications ----------
export const getNotifications = (req, res) => {
  const t = tenantOf(req);
  const all = list(db.notifications, t);
  if (req.query.unread === '1') return res.json({ status: true, data: all.filter(n => !n.read) });
  res.json({ status: true, data: all.slice(0, 100) });
};
export const markNotificationsRead = (req, res) => {
  const t = tenantOf(req);
  (db.notifications[t] || []).forEach(n => { n.read = true; });
  persist('notifications');
  res.json({ status: true });
};

// ---------- Search ----------
export const searchAll = (req, res) => {
  const t = tenantOf(req);
  const q = String(req.query.q || '').toLowerCase();
  const { from, to, type } = req.query;
  if (!q && !from && !to) return res.json({ status: true, data: { contacts: [], messages: [], groups: [] } });
  const inRange = (d) => (!from || new Date(d) >= new Date(from)) && (!to || new Date(d) <= new Date(to));
  const contacts = (db.contacts[t] || []).filter(c => (c.name || '').toLowerCase().includes(q) || (c.phone || '').includes(q));
  let messages = (db.messages[t] || []).filter(m => (!q || (m.text || '').toLowerCase().includes(q)) && inRange(m.time));
  if (type) messages = messages.filter(m => m.type === type);
  const groups = (db.groupsCache[t] || []).filter(g => (g.name || '').toLowerCase().includes(q));
  res.json({ status: true, data: { contacts: contacts.slice(0, 50), messages: messages.slice(-50), groups } });
};

// ---------- Analytics (extended) ----------
export const getPlatformAnalytics = (req, res) => {
  const t = tenantOf(req);
  const base = svc.getAnalytics(t);
  const accounts = svc.listSessions();
  const connected = accounts.filter(a => a.status === 'CONNECTED').length;
  const convs = db.conversations[t] || [];
  const msgs = db.messages[t] || [];
  const incoming = msgs.filter(m => !m.fromMe).length;
  const outgoing = msgs.filter(m => m.fromMe).length;
  const unread = convs.reduce((s, c) => s + (c.unread || 0), 0);
  const camps = db.campaigns[t] || [];
  const byDay = base.byDay || {};
  const days = Object.keys(byDay).sort();
  const series = days.slice(-30).map(d => ({ date: d, sent: byDay[d].sent || 0, failed: byDay[d].failed || 0 }));
  const week = days.slice(-7).reduce((s, d) => s + (byDay[d].sent || 0), 0);
  const month = days.slice(-30).reduce((s, d) => s + (byDay[d].sent || 0), 0);
  res.json({
    status: true,
    data: {
      ...base,
      accounts: { total: accounts.length, connected, disconnected: accounts.length - connected },
      totalContacts: (db.contacts[t] || []).length,
      totalGroups: (db.groupsCache[t] || []).length,
      incoming, outgoing, unread,
      scheduledPosts: camps.filter(c => c.status === 'scheduled').length,
      successfulPosts: camps.filter(c => c.status === 'done').length,
      failedPosts: camps.filter(c => c.status === 'failed').length,
      onlineKnown: Object.values(db.presence[t] || {}).filter(p => p.presence === 'available').length,
      series, weekSent: week, monthSent: month,
    },
  });
};
