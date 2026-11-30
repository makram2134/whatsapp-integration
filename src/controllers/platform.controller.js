import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { db, persist, uid, tenantList, tenantObj, logActivity, pushNotification, uploadsDir, knownTenants, accountLabel, ensureTenant, nextTenantId } from '../services/store.js';
import * as svc from '../services/whatsapp.service.js';
import { cleanPhone } from '../services/whatsapp.helpers.js';
import { computeHealth, healthRecommendation } from '../services/health.service.js';
import * as warmup from '../services/warmup.service.js';
import * as gc from '../services/groupcreator.service.js';

// ---- File upload (gallery / file picker) ----
// Accepts image/*, video/*, audio/*, PDF and common docs, max 25 MB.
// Stored in data/uploads/ with a unique safe filename; served at /uploads/<file>.
const ALLOWED_MIME = /^(image|video|audio)\//;
// Extension fallback: some clients (curl, older pickers) send a generic mimetype,
// so accept known media/document extensions too.
const ALLOWED_EXT = /\.(png|jpe?g|webp|gif|mp4|mov|webm|mkv|mp3|ogg|opus|wav|m4a|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip)$/i;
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
  // v5.7: tenant=all merges every account's groups + scheduled posts,
  // each entry tagged with its tenantId (read-time merge only, never a copy).
  // Multi-account campaigns live under their owner tenant, so each group
  // target is attributed to ITS OWN account, not the owner's.
  const tenants = isAll(req) ? knownTenants() : [tenantOf(req)];
  const byKey = {};
  const ensure = (tt, jid, name) => {
    const k = tt + '|' + jid;
    if (!byKey[k]) byKey[k] = { groupJid: jid, groupName: name || null, tenantId: tt, upcoming: [] };
    return byKey[k];
  };
  for (const t of tenants) for (const g of (db.groupsCache[t] || [])) ensure(t, g.jid, g.name);
  for (const owner of Object.keys(db.campaigns || {})) {
    for (const c of db.campaigns[owner] || []) {
      if (!['scheduled', 'running', 'paused'].includes(c.status)) continue;
      const jids = (c.targetType === 'group' && Array.isArray(c.groupJids))
        ? c.groupJids.map(j => ({ jid: j, tenantId: owner }))
        : (c.targets || []).filter(x => x.kind === 'group').map(x => ({ jid: x.target, tenantId: x.tenantId || owner }));
      for (const { jid, tenantId } of jids) {
        if (!tenants.includes(tenantId)) continue;
        ensure(tenantId, jid).upcoming.push({ campaignId: c.id, name: c.name, scheduledAt: c.scheduledAt || null, status: c.status, message: (c.message || '').slice(0, 120) });
      }
    }
  }
  const out = Object.values(byKey).map(g => ({ ...g, upcoming: g.upcoming.sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0)) }));
  out.sort((a, b) => (a.groupName || a.groupJid).localeCompare(b.groupName || b.groupJid));
  res.json({ status: true, data: out });
};

const tenantOf = (req) => req.headers['x-tenant-id'] || req.query.tenant || req.query.tenantId || req.body?.tenantId || 'main';
const isAll = (req) => tenantOf(req) === 'all';
const list = (map, t) => tenantList(map, t);

// v5.7: when the UI is in "All Accounts" view and a per-chat endpoint is
// called with tenant=all, find the account that actually owns this chat.
function resolveChatTenant(req, chatId) {
  const t = tenantOf(req);
  if (t !== 'all') return t;
  for (const tt of knownTenants()) {
    if ((db.conversations[tt] || []).some(c => c.chatId === chatId)) return tt;
  }
  for (const tt of knownTenants()) {
    if ((db.messages[tt] || []).some(m => m.chatId === chatId)) return tt;
  }
  return 'main';
}

// ---------- Accounts (v5.7 multi-account) ----------
// Every attached account: registry + live sessions + saved creds + data.
export const getAccounts = (req, res) => {
  const sessions = svc.listSessions();
  const byId = {};
  for (const s of sessions) byId[s.tenantId] = s;
  const accounts = knownTenants().map((t, i) => {
    const s = byId[t] || { tenantId: t, status: 'DISCONNECTED', phoneNumber: null, pushName: null };
    const hasData = !!((db.messages[t] || []).length || (db.conversations[t] || []).length || (db.campaigns[t] || []).length);
    return { tenantId: t, label: accountLabel(t), accountNo: i + 1, status: s.status, phoneNumber: s.phoneNumber, pushName: s.pushName, connected: s.status === 'CONNECTED', hasData };
  });
  res.json({ status: true, data: { accounts } });
};

// Create the next account (main3, then main4, ...) — or a custom id.
// Never reuses an existing tenant id, never overwrites main/main2.
export const createAccount = (req, res) => {
  const wanted = String(req.body?.tenantId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (wanted === 'all') return res.status(400).json({ status: false, error: '"all" is a view, not an account.' });
  if (wanted && knownTenants().includes(wanted)) return res.status(400).json({ status: false, error: `Account "${wanted}" already exists.` });
  const id = wanted ? ensureTenant(wanted) : ensureTenant(nextTenantId());
  if (!id) return res.status(400).json({ status: false, error: 'Invalid account id.' });
  const sessions = svc.listSessions();
  const s = sessions.find(x => x.tenantId === id) || { status: 'DISCONNECTED', phoneNumber: null };
  res.json({ status: true, data: { tenantId: id, label: accountLabel(id), status: s.status, phoneNumber: s.phoneNumber, connected: false } });
};

import * as gemini from '../services/gemini.service.js';

// ---------- WhatsApp Health (v5.6) ----------
// Per-account score from REAL data only — never invented. No data at all
// returns hasData:false and the UI says so honestly.
export const getHealth = (req, res) => {
  const tenants = knownTenants();
  const accounts = tenants.map(t => {
    const h = computeHealth(t);
    const st = svc.getStatus(t);
    return { ...h, status: st.status, phoneNumber: st.phoneNumber, recommendation: healthRecommendation(h) };
  });
  res.json({ status: true, data: { accounts } });
};

// ---------- Warm-Up (v5.6) ----------
export const getWarmup = (req, res) => {
  res.json({ status: true, data: warmup.getWarmup() });
};

export const setWarmup = (req, res) => {
  const settings = warmup.saveWarmupSettings(req.body || {});
  res.json({ status: true, data: { settings, state: warmup.getWarmup().state } });
};

// ---------- Gemini AI Chatbot ----------

// Auto-fetch models from Google and return them FAST.
// The old version probed every model inside this request (up to 17 probes,
// 2 attempts x 25s each, sequential) — it took minutes and the dashboard
// spinner never stopped. Now: one quick list call, cached probe results
// attached, uncached preferred models probed eagerly in parallel but only
// within a ~4s budget (the rest keep probing in the background and land in
// the cache). working:null = not tested yet (grey dot), never faked.
// source: 'env' (Render env var) or 'dashboard' (key pasted in the AI card).
export const getAiModels = async (req, res) => {
  if (!gemini.geminiConfigured()) {
    return res.json({ status: true, data: { configured: false, source: null, models: [], note: 'No Gemini API key set yet — paste your key in the AI Chatbot card below.' } });
  }
  try {
    const fetched = await gemini.listModels();
    const all = [...new Set([...gemini.PREFERRED_MODELS, ...fetched])];
    // Eager probe of uncached preferred models, bounded to ~4s.
    await gemini.probePreferredEager(gemini.PREFERRED_MODELS, 4000);
    const models = all.map(m => {
      const c = gemini.getCachedProbe(m);
      return { model: m, working: c ? c.working : null, error: c && !c.working ? (c.error || 'probe failed') : undefined, preferred: gemini.PREFERRED_MODELS.includes(m) };
    });
    res.json({ status: true, data: { configured: true, source: gemini.keySource(), models } });
  } catch (e) {
    res.status(400).json({ status: false, error: e.message || 'Could not fetch models from Google.' });
  }
};

// Probe ONE model on demand (fast: 1 attempt, 10s timeout) and cache it.
export const probeAiModel = async (req, res) => {
  const model = String(req.body?.model || '').replace(/^models\//, '').slice(0, 120);
  if (!model) return res.status(400).json({ status: false, error: 'Model name required.' });
  if (!gemini.geminiConfigured()) return res.status(400).json({ status: false, error: 'Gemini API key is not set — paste it in the AI Chatbot card first.' });
  try {
    const r = await gemini.probeModelFast(model);
    gemini.setCachedProbe(model, r);
    res.json({ status: true, data: { model: r.model, working: r.working, error: r.error } });
  } catch (e) {
    res.status(400).json({ status: false, error: e.message || 'Probe failed.' });
  }
};

// Clear the probe cache so the next list call re-tests the models.
export const refreshAiModels = (req, res) => {
  gemini.clearProbeCache();
  res.json({ status: true, data: { cleared: true } });
};

// Save a Gemini API key pasted in the dashboard. The key is validated
// against Google first; a bad key is rejected and never saved. The key
// itself is never returned in any response.
export const saveAiKey = async (req, res) => {
  const result = await gemini.saveApiKey(req.body?.key);
  if (!result.ok) return res.status(400).json({ status: false, error: result.error });
  res.json({ status: true, data: { configured: true, source: gemini.keySource() } });
};

// Remove the dashboard-saved key (an env var key, if set, remains).
export const deleteAiKey = (req, res) => {
  gemini.deleteApiKey();
  res.json({ status: true, data: { configured: gemini.geminiConfigured(), source: gemini.keySource() } });
};

// ---------- Fixed instruction file (v5.6) ----------
// .txt only, 200 KB max. Stored at data/ai_instructions.txt (gitignored) and
// NEVER overwritten by the textarea — the textarea is a separate source.
export const instrFileMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: gemini.INSTR_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    if (/\.txt$/i.test(file.originalname || '')) cb(null, true);
    else cb(new Error('Sirf .txt file attach karein.'));
  },
}).single('file');

export const uploadAiInstructionFile = (req, res) => {
  if (!req.file) return res.status(400).json({ status: false, error: 'No .txt file received.' });
  const result = gemini.saveInstructionFile(req.file.buffer, req.file.originalname);
  if (!result.ok) return res.status(400).json({ status: false, error: result.error });
  res.json({ status: true, data: { instructionFile: result.meta } });
};

export const deleteAiInstructionFile = (req, res) => {
  gemini.deleteInstructionFile();
  res.json({ status: true, data: { instructionFile: gemini.getInstructionFileMeta() } });
};

// ---------- Conversation memory (v5.6) ----------
// Per-chat long memory: message count, first/last message date, last 10 messages.
export const getAiMemory = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const msgs = (db.messages[t] || []).filter(m => m.chatId === chatId).sort((a, b) => new Date(a.time) - new Date(b.time));
  const last10 = msgs.slice(-10).map(m => ({ time: m.time, fromMe: !!m.fromMe, name: m.name || m.from, text: (m.text || '').slice(0, 300), type: m.type, ai: !!m.ai }));
  res.json({
    status: true,
    data: {
      chatId, count: msgs.length,
      firstMessageAt: msgs.length ? msgs[0].time : null,
      lastMessageAt: msgs.length ? msgs[msgs.length - 1].time : null,
      last10,
    },
  });
};

export const getAiSettings = (req, res) => {
  const t = tenantOf(req);
  const cfg = db.aiConfig || {};
  res.json({ status: true, data: { configured: gemini.geminiConfigured(), source: gemini.keySource(), instructionFile: gemini.getInstructionFileMeta(), instrMode: cfg.instrMode || 'shared', sharedInstructions: cfg.sharedInstructions || '', ...(db.aiSettings[t] || { enabled: false, model: '', instructions: '', replyToGroups: false }) } });
};

export const setAiSettings = (req, res) => {
  const t = tenantOf(req);
  const b = req.body || {};
  // v5.8: Instructions mode + shared text. Shared and per-account texts are
  // stored SEPARATELY, so switching modes never wipes the other one.
  if (b.instrMode === 'shared' || b.instrMode === 'custom') {
    if (!db.aiConfig) db.aiConfig = { instrMode: 'shared', sharedInstructions: '' };
    db.aiConfig.instrMode = b.instrMode;
    persist('aiConfig');
  }
  if (b.sharedInstructions !== undefined) {
    if (!db.aiConfig) db.aiConfig = { instrMode: 'shared', sharedInstructions: '' };
    db.aiConfig.sharedInstructions = String(b.sharedInstructions || '').slice(0, 4000);
    persist('aiConfig');
  }
  // v5.7.1: MERGE, don't replace — a per-account toggle POSTs only
  // {enabled} and must never wipe that account's model/instructions.
  const cur = db.aiSettings[t] || { enabled: false, model: '', instructions: '', replyToGroups: false };
  db.aiSettings[t] = {
    enabled: b.enabled !== undefined ? b.enabled === true : cur.enabled,
    model: b.model !== undefined ? String(b.model || '').slice(0, 120) : cur.model,
    instructions: b.instructions !== undefined ? String(b.instructions || '').slice(0, 4000) : cur.instructions,
    replyToGroups: b.replyToGroups !== undefined ? b.replyToGroups === true : cur.replyToGroups,
  };
  persist('aiSettings');
  const cfg = db.aiConfig || {};
  res.json({ status: true, data: { configured: gemini.geminiConfigured(), source: gemini.keySource(), instrMode: cfg.instrMode || 'shared', sharedInstructions: cfg.sharedInstructions || '', ...db.aiSettings[t] } });
};

// ---------- Per-account AI status + copy (v5.7.1) ----------
// One call for the "AI per account" panel: every attached account with its
// live status and its own AI settings, so the user can see at a glance
// which number's bot is ON, which model it uses, and whether its
// instructions are saved or empty.
export const getAiAccountsStatus = (req, res) => {
  const sessions = svc.listSessions();
  const byId = {};
  for (const s of sessions) byId[s.tenantId] = s;
  const accounts = knownTenants().map((t, i) => {
    const s = byId[t] || { tenantId: t, status: 'DISCONNECTED', phoneNumber: null };
    const ai = db.aiSettings[t] || { enabled: false, model: '', instructions: '', replyToGroups: false };
    // v5.8: effective instructions — Shared mode mein shared text, Custom
    // mode mein us account ki apni instructions.
    const cfg = db.aiConfig || {};
    const instrMode = cfg.instrMode || 'shared';
    const sharedLength = (cfg.sharedInstructions || '').length;
    const effectiveLength = instrMode === 'custom' ? (ai.instructions || '').length : sharedLength;
    return {
      tenantId: t, label: accountLabel(t), accountNo: i + 1,
      status: s.status, phoneNumber: s.phoneNumber, connected: s.status === 'CONNECTED',
      enabled: !!ai.enabled, model: ai.model || '', replyToGroups: !!ai.replyToGroups,
      instructionsSaved: !!(ai.instructions || '').trim(),
      instructionsLength: (ai.instructions || '').length,
      instrMode, sharedLength, effectiveSaved: effectiveLength > 0, effectiveLength,
      configured: gemini.geminiConfigured(),
    };
  });
  res.json({ status: true, data: { accounts } });
};

// Copy one account's AI settings (enabled/model/instructions/replyToGroups)
// to another account, or to ALL other accounts (targetTenant 'all').
// The fixed .txt instruction file is global and is NOT copied — it already
// applies to every account.
export const copyAiSettings = (req, res) => {
  const tenants = knownTenants();
  const source = String(req.body?.sourceTenant || '').trim();
  const target = String(req.body?.targetTenant || '').trim();
  if (!tenants.includes(source)) return res.status(400).json({ status: false, error: `Source account "${source}" nahi mila.` });
  if (!target) return res.status(400).json({ status: false, error: 'Target account batayein.' });
  const targets = target === 'all' ? tenants.filter(t => t !== source) : [target];
  if (!targets.length) return res.status(400).json({ status: false, error: 'Copy karne ke liye koi aur account nahi hai.' });
  for (const t of targets) {
    if (!tenants.includes(t)) return res.status(400).json({ status: false, error: `Target account "${t}" nahi mila.` });
  }
  const s = db.aiSettings[source] || { enabled: false, model: '', instructions: '', replyToGroups: false };
  const copied = {
    enabled: !!s.enabled, model: String(s.model || '').slice(0, 120),
    instructions: String(s.instructions || '').slice(0, 4000), replyToGroups: !!s.replyToGroups,
  };
  for (const t of targets) db.aiSettings[t] = { ...copied };
  persist('aiSettings');
  logActivity(source, 'gemini-ai', 'ai_copy', `AI settings copied from ${source} to ${targets.join(', ')}`);
  res.json({ status: true, data: { sourceTenant: source, targets, settings: copied } });
};

// Test the bot without WhatsApp: type a customer message, get Gemini's reply.
// Uses the EFFECTIVE instruction (fixed .txt file first + saved textarea).
// If no model is selected/saved yet, auto-pick a working one (prefer
// gemini-3-flash-preview, then gemini-3.5-flash-lite, then any cached
// working model) and say so — never fail with "Select a model first"
// just because the model list hasn't loaded yet.
export const testAi = async (req, res) => {
  const t = tenantOf(req);
  const s = db.aiSettings[t] || {};
  const instructions = req.body?.instructions !== undefined
    ? gemini.getEffectiveInstructions(String(req.body.instructions))
    : gemini.getEffectiveInstructions(svc.effectiveTextareaFor(t));
  const message = String(req.body?.message || '').slice(0, 2000);
  if (!gemini.geminiConfigured()) return res.status(400).json({ status: false, error: 'Gemini API key is not set — paste it in the AI Chatbot card first.' });
  if (!message) return res.status(400).json({ status: false, error: 'Type a customer message to test.' });
  let model = String(req.body?.model || s.model || '');
  let autoSelected = false;
  if (!model) {
    model = (await gemini.pickDefaultModel()) || '';
    autoSelected = !!model;
  }
  if (!model) return res.status(400).json({ status: false, error: 'No working model found right now — open the model list and press Test on a model, then try again.' });
  try {
    const reply = await gemini.generateReply(model, instructions, [], message);
    res.json({ status: true, data: { model, reply, autoSelected } });
  } catch (e) {
    res.status(400).json({ status: false, error: e.message || 'Gemini failed.' });
  }
};

// ---------- Group Creator (v5.8) ----------
// POST /group-creator {tenantId, count, members[], nameMode, pattern, names[], windowMinutes}
// All validation lives in the service and returns honest 400s — e.g.
// account not connected, count out of range, window too short for the count.
export const createGroupCreatorJob = async (req, res) => {
  const b = req.body || {};
  const members = Array.isArray(b.members) ? b.members : String(b.members || '').split(/[,\n;]+/).map(s => s.trim()).filter(Boolean);
  const names = Array.isArray(b.names) ? b.names : String(b.names || '').split('\n').map(s => s.trim()).filter(Boolean);
  try {
    const job = await gc.createGroupCreatorJob({
      tenantId: b.tenantId || tenantOf(req),
      count: b.count, members, nameMode: b.nameMode, pattern: b.pattern, names, windowMinutes: b.windowMinutes,
    });
    res.json({ status: true, data: job });
  } catch (e) {
    res.status(400).json({ status: false, error: e.message || 'Group Creator run start nahi hua.' });
  }
};

export const listGroupCreatorJobs = (req, res) => {
  const t = isAll(req) ? 'all' : tenantOf(req);
  res.json({ status: true, data: gc.listGroupCreatorJobs(t) });
};

export const getGroupCreatorJob = (req, res) => {
  const job = gc.getGroupCreatorJob(String(req.params.id || ''));
  if (!job) return res.status(404).json({ status: false, error: 'Run nahi mila.' });
  res.json({ status: true, data: job });
};

export const cancelGroupCreatorJob = (req, res) => {
  try {
    const job = gc.cancelGroupCreatorJob(String(req.params.id || ''));
    res.json({ status: true, data: job });
  } catch (e) {
    res.status(400).json({ status: false, error: e.message || 'Cancel nahi hua.' });
  }
};

// ---------- Conversations / Live Chat ----------
// Filters (CRM inbox): new=unread, all=open, assigned=agent set, favourites=pinned,
// negotiations=has internal notes, urgent=due follow-up, completed/closed=status closed,
// archives=archived or blocked. Counts are returned for the filter badges.
export const getConversations = (req, res) => {
  // v5.7: tenant=all merges every account's conversations, each row tagged
  // with its tenantId (read-time merge only, never a data copy).
  const tenants = isAll(req) ? knownTenants() : [tenantOf(req)];
  const all = [];
  for (const t of tenants) for (const c of (db.conversations[t] || [])) all.push({ ...c, tenantId: t });
  const duePhones = new Set();
  for (const t of tenants) for (const f of (db.followups[t] || []).filter(f => !f.done && new Date(f.date).getTime() <= Date.now())) duePhones.add(f.contactPhone);
  const isVisible = c => !c.archived && c.status !== 'blocked';
  const counts = {
    new: all.filter(c => isVisible(c) && (c.unread || 0) > 0).length,
    all: all.filter(isVisible).length,
    assigned: all.filter(c => isVisible(c) && c.agent).length,
    favourites: all.filter(c => isVisible(c) && c.pinned).length,
    negotiations: all.filter(c => isVisible(c) && (c.notes || []).length > 0).length,
    urgent: all.filter(c => isVisible(c) && c.phone && duePhones.has(c.phone)).length,
    completed: all.filter(c => isVisible(c) && c.status === 'closed').length,
    closed: all.filter(c => isVisible(c) && c.status === 'closed').length,
    archives: all.filter(c => c.archived || c.status === 'blocked').length,
  };
  let convs = all;
  const { filter, q } = req.query;
  switch (filter) {
    case 'new': case 'unread': convs = convs.filter(c => isVisible(c) && (c.unread || 0) > 0); break;
    case 'assigned': convs = convs.filter(c => isVisible(c) && c.agent); break;
    case 'favourites': convs = convs.filter(c => isVisible(c) && c.pinned); break;
    case 'negotiations': convs = convs.filter(c => isVisible(c) && (c.notes || []).length > 0); break;
    case 'urgent': convs = convs.filter(c => isVisible(c) && c.phone && duePhones.has(c.phone)); break;
    case 'completed': case 'closed': convs = convs.filter(c => isVisible(c) && c.status === 'closed'); break;
    case 'archives': case 'archived': convs = convs.filter(c => c.archived || c.status === 'blocked'); break;
    case 'individual': convs = convs.filter(c => isVisible(c) && !c.isGroup); break;
    case 'group': convs = convs.filter(c => isVisible(c) && c.isGroup); break;
    case 'all': convs = convs.filter(isVisible); break;
    default: convs = convs.filter(isVisible);
  }
  if (q) { const s = String(q).toLowerCase(); convs = convs.filter(c => (c.name || '').toLowerCase().includes(s) || (c.phone || '').includes(s) || (c.lastMessage || '').toLowerCase().includes(s)); }
  convs.sort((a, b) => (b.pinned - a.pinned) || (new Date(b.lastTime || 0) - new Date(a.lastTime || 0)));
  // attach real presence where known (unknown otherwise — never fake),
  // looked up in the conversation's OWN account.
  const out = convs.map(c => ({ ...c, presence: svc.getPresence(c.tenantId, c.chatId) }));
  res.json({ status: true, data: out, counts });
};

// Set conversation status (open / closed / blocked) and/or assign an agent.
// "Move to Closed" and "Block" in the inbox use this.
export const setConversationStatus = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  const b = req.body || {};
  if (['open', 'closed', 'blocked'].includes(b.status)) c.status = b.status;
  if (b.agent !== undefined) c.agent = String(b.agent || '');
  if (b.muted !== undefined) c.muted = !!b.muted;
  persist('conversations');
  logActivity(t, b.by || 'admin', 'conversation_status', `${chatId}: status=${c.status} agent=${c.agent || '-'}`);
  res.json({ status: true, data: c });
};

// ---------- Files & Media (uploaded attachments) ----------
export const listUploads = (req, res) => {
  try {
    const files = fs.readdirSync(uploadsDir)
      .map(f => { const st = fs.statSync(path.join(uploadsDir, f)); return { name: f, url: '/uploads/' + f, size: st.size, time: st.mtime.toISOString() }; })
      .sort((a, b) => new Date(b.time) - new Date(a.time));
    res.json({ status: true, data: files });
  } catch (e) { res.json({ status: true, data: [] }); }
};

export const deleteUpload = (req, res) => {
  const f = String(req.params.file || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const full = path.join(uploadsDir, f);
  if (!f || !fs.existsSync(full)) return res.status(404).json({ status: false, error: 'File not found.' });
  try { fs.unlinkSync(full); } catch (e) { return res.status(400).json({ status: false, error: e.message }); }
  res.json({ status: true });
};

export const getConversationMessages = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const msgs = (db.messages[t] || []).filter(m => m.chatId === chatId).sort((a, b) => new Date(a.time) - new Date(b.time));
  res.json({ status: true, data: msgs });
};

export const markRead = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (c) { c.unread = 0; persist('conversations'); }
  res.json({ status: true });
};

export const markUnread = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (c) { c.unread = (c.unread || 0) + 1; persist('conversations'); }
  res.json({ status: true });
};

export const pinConversation = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.pinned = req.body?.pinned !== undefined ? !!req.body.pinned : !c.pinned;
  persist('conversations');
  res.json({ status: true, data: c });
};

export const archiveConversation = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.archived = req.body?.archived !== undefined ? !!req.body.archived : !c.archived;
  persist('conversations');
  res.json({ status: true, data: c });
};

export const deleteConversation = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  db.conversations[t] = (db.conversations[t] || []).filter(x => x.chatId !== chatId);
  db.messages[t] = (db.messages[t] || []).filter(x => x.chatId !== chatId);
  persist('conversations'); persist('messages');
  res.json({ status: true });
};

export const addNote = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  const c = (db.conversations[t] || []).find(x => x.chatId === chatId);
  if (!c) return res.status(404).json({ status: false, error: 'Conversation not found.' });
  c.notes = c.notes || [];
  c.notes.push({ id: uid(), author: String(req.body?.author || 'admin'), text: String(req.body?.text || '').slice(0, 1000), time: new Date().toISOString() });
  persist('conversations');
  res.json({ status: true, data: c.notes });
};

export const reactMessage = async (req, res) => {
  try {
    const chatId = decodeURIComponent(req.params.chatId);
    const t = resolveChatTenant(req, chatId);
    const data = await svc.reactToMessage(t, chatId, req.body?.messageId, req.body?.emoji || '');
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const forwardMessage = async (req, res) => {
  try {
    // The message being forwarded lives in one account's store — find it.
    let t = tenantOf(req);
    const mid = req.body?.messageId;
    if (t === 'all' || !(db.messages[t] || []).some(m => m.id === mid)) {
      for (const tt of knownTenants()) {
        if ((db.messages[tt] || []).some(m => m.id === mid)) { t = tt; break; }
      }
    }
    const data = await svc.forwardMessage(t, req.body?.messageId, req.body?.toChatId);
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const getPresence = (req, res) => {
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
  res.json({ status: true, data: svc.getPresence(t, chatId) });
};

export const getProfilePic = async (req, res) => {
  const chatId = req.query.chatId || '';
  const t = resolveChatTenant(req, chatId);
  const data = await svc.getProfilePic(t, chatId);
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
  const chatId = decodeURIComponent(req.params.chatId);
  const t = resolveChatTenant(req, chatId);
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
  // v5.7: tenant=all searches every account, each hit tagged with tenantId.
  const tenants = isAll(req) ? knownTenants() : [tenantOf(req)];
  const q = String(req.query.q || '').toLowerCase();
  const { from, to, type } = req.query;
  if (!q && !from && !to) return res.json({ status: true, data: { contacts: [], messages: [], groups: [] } });
  const inRange = (d) => (!from || new Date(d) >= new Date(from)) && (!to || new Date(d) <= new Date(to));
  const contacts = [], messages = [], groups = [];
  for (const t of tenants) {
    for (const c of (db.contacts[t] || []).filter(c => (c.name || '').toLowerCase().includes(q) || (c.phone || '').includes(q))) contacts.push({ ...c, tenantId: t });
    let ms = (db.messages[t] || []).filter(m => (!q || (m.text || '').toLowerCase().includes(q)) && inRange(m.time));
    if (type) ms = ms.filter(m => m.type === type);
    for (const m of ms) messages.push({ ...m, tenantId: t });
    for (const g of (db.groupsCache[t] || []).filter(g => (g.name || '').toLowerCase().includes(q))) groups.push({ ...g, tenantId: t });
  }
  messages.sort((a, b) => new Date(a.time) - new Date(b.time));
  res.json({ status: true, data: { contacts: contacts.slice(0, 50), messages: messages.slice(-50), groups } });
};

// ---------- Analytics (extended) ----------
// Per-tenant numbers (single account). The accounts donut is global.
function analyticsFor(t) {
  const base = svc.getAnalytics(t);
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
  // v5.5: real per-day incoming/outgoing activity from stored messages (last 90 days),
  // for the dashboard Messaging Activity chart — incoming vs outgoing lines, never fake.
  const activityByDay = {};
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  for (const m of msgs) {
    const tm = new Date(m.time || 0).getTime();
    if (!tm || tm < cutoff) continue;
    const d = (m.time || '').slice(0, 10);
    if (!activityByDay[d]) activityByDay[d] = { date: d, incoming: 0, outgoing: 0 };
    if (m.fromMe) activityByDay[d].outgoing++;
    else activityByDay[d].incoming++;
  }
  const activitySeries = Object.values(activityByDay).sort((a, b) => a.date.localeCompare(b.date));
  return {
    ...base,
    totalContacts: (db.contacts[t] || []).length,
    totalGroups: (db.groupsCache[t] || []).length,
    incoming, outgoing, unread,
    scheduledPosts: camps.filter(c => c.status === 'scheduled').length,
    successfulPosts: camps.filter(c => c.status === 'done').length,
    failedPosts: camps.filter(c => c.status === 'failed').length,
    onlineKnown: Object.values(db.presence[t] || {}).filter(p => p.presence === 'available').length,
    series, weekSent: week, monthSent: month,
    activitySeries,
  };
}

export const getPlatformAnalytics = (req, res) => {
  const accounts = svc.listSessions();
  const connected = accounts.filter(a => a.status === 'CONNECTED').length;
  // Connection donut: online = CONNECTED, offline = DISCONNECTED, unknown = any other
  // live state (QR_READY / FAILED / INITIALIZING / CODE_READY / AUTHENTICATING).
  const unknown = accounts.filter(a => a.status !== 'CONNECTED' && a.status !== 'DISCONNECTED').length;
  const accountsBlock = { total: accounts.length, connected, disconnected: accounts.length - connected - unknown, unknown };
  if (isAll(req)) {
    // v5.7: sums across all accounts + a per-account breakdown.
    const tenants = knownTenants();
    const perAccount = tenants.map(t => ({ tenantId: t, label: accountLabel(t), ...analyticsFor(t) }));
    const mergeByDate = (key) => {
      const m = {};
      for (const p of perAccount) for (const row of p[key] || []) {
        if (!m[row.date]) m[row.date] = { date: row.date, sent: 0, failed: 0, incoming: 0, outgoing: 0 };
        for (const k of ['sent', 'failed', 'incoming', 'outgoing']) if (row[k] != null) m[row.date][k] += row[k];
      }
      return Object.values(m).sort((a, b) => a.date.localeCompare(b.date));
    };
    const sum = (k) => perAccount.reduce((s, p) => s + (p[k] || 0), 0);
    const aggLog = perAccount.flatMap(p => (p.log || []).map(l => ({ ...l, tenantId: p.tenantId })))
      .sort((a, b) => new Date(b.time) - new Date(a.time)).slice(0, 200);
    return res.json({
      status: true,
      data: {
        tenant: 'all',
        accounts: accountsBlock,
        sent: sum('sent'), failed: sum('failed'),
        byDay: Object.fromEntries(mergeByDate('series').map(r => [r.date, { sent: r.sent, failed: r.failed }])),
        log: aggLog,
        totalContacts: sum('totalContacts'), totalGroups: sum('totalGroups'),
        incoming: sum('incoming'), outgoing: sum('outgoing'), unread: sum('unread'),
        scheduledPosts: sum('scheduledPosts'), successfulPosts: sum('successfulPosts'), failedPosts: sum('failedPosts'),
        onlineKnown: sum('onlineKnown'),
        series: mergeByDate('series').map(r => ({ date: r.date, sent: r.sent, failed: r.failed })),
        weekSent: sum('weekSent'), monthSent: sum('monthSent'),
        activitySeries: mergeByDate('activitySeries').map(r => ({ date: r.date, incoming: r.incoming, outgoing: r.outgoing })),
        perAccount,
      },
    });
  }
  const t = tenantOf(req);
  const one = analyticsFor(t);
  res.json({ status: true, data: { tenant: t, accounts: accountsBlock, ...one, perAccount: [{ tenantId: t, label: accountLabel(t), ...one }] } });
};
