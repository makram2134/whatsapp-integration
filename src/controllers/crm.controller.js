import { db, persist, uid } from '../services/store.js';
import * as svc from '../services/whatsapp.service.js';
import { cleanPhone } from '../services/whatsapp.helpers.js';

const tenantOf = (req) => req.headers['x-tenant-id'] || req.query.tenant || req.body?.tenantId || 'main';
const list = (map, t) => { if (!map[t]) map[t] = []; return map[t]; };

// ---- Contacts CRM ----
export const getContacts = (req, res) => res.json({ status: true, data: list(db.contacts, tenantOf(req)) });
export const addContact = (req, res) => {
  const t = tenantOf(req);
  const c = { id: uid(), name: String(req.body?.name || '').slice(0, 100), phone: cleanPhone(req.body?.phone || ''), tags: String(req.body?.tags || '').slice(0, 200), notes: String(req.body?.notes || '').slice(0, 500), createdAt: new Date().toISOString() };
  if (!c.phone) return res.status(400).json({ status: false, error: 'Valid phone number required.' });
  list(db.contacts, t).push(c); persist('contacts');
  res.json({ status: true, data: c });
};
export const deleteContact = (req, res) => {
  const t = tenantOf(req);
  list(db.contacts, t);
  db.contacts[t] = db.contacts[t].filter(c => c.id !== req.params.id); persist('contacts');
  res.json({ status: true });
};
export const importContacts = (req, res) => {
  const t = tenantOf(req);
  const rows = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
  let added = 0;
  for (const r of rows) {
    const phone = cleanPhone(String(r.phone || r.Phone || ''));
    if (!phone) continue;
    if (list(db.contacts, t).some(c => c.phone === phone)) continue;
    list(db.contacts, t).push({ id: uid(), name: String(r.name || r.Name || '').slice(0, 100), phone, tags: String(r.tags || r.Tags || '').slice(0, 200), notes: '', createdAt: new Date().toISOString() });
    added++;
  }
  persist('contacts');
  res.json({ status: true, data: { added, total: list(db.contacts, t).length } });
};

// ---- Campaigns (bulk + scheduled, individuals AND groups) ----
export const getCampaigns = (req, res) => res.json({ status: true, data: list(db.campaigns, tenantOf(req)) });
export const createCampaign = (req, res) => {
  const t = tenantOf(req);
  const phones = (Array.isArray(req.body?.phones) ? req.body.phones : String(req.body?.phones || '').split(/[\n,]+/)).map(p => cleanPhone(p)).filter(Boolean);
  const groupJids = Array.isArray(req.body?.groupJids) ? req.body.groupJids.filter(Boolean) : [];
  const c = {
    id: uid(), name: String(req.body?.name || 'Campaign').slice(0, 100),
    message: String(req.body?.message || '').slice(0, 4000),
    targetType: req.body?.targetType === 'group' ? 'group' : 'individual',
    phones, groupJids,
    attachments: Array.isArray(req.body?.attachments) ? req.body.attachments : [],
    scheduledAt: req.body?.scheduledAt || null,
    status: req.body?.scheduledAt ? 'scheduled' : 'scheduled',
    createdAt: new Date().toISOString(), sent: 0, failed: 0,
  };
  if (!c.message) return res.status(400).json({ status: false, error: 'Message required.' });
  if (c.targetType === 'group' ? !groupJids.length : !phones.length) return res.status(400).json({ status: false, error: 'No recipients.' });
  // No schedule = send now (scheduler picks it up within 30s)
  if (!c.scheduledAt) c.scheduledAt = new Date().toISOString();
  list(db.campaigns, t).push(c); persist('campaigns');
  res.json({ status: true, data: c });
};
export const deleteCampaign = (req, res) => {
  const t = tenantOf(req); list(db.campaigns, t);
  db.campaigns[t] = db.campaigns[t].filter(c => c.id !== req.params.id); persist('campaigns');
  res.json({ status: true });
};

// v5: edit / pause / resume / duplicate / retry a campaign
export const updateCampaign = (req, res) => {
  const t = tenantOf(req);
  const c = (db.campaigns[t] || []).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  if (c.status === 'running' || c.status === 'done') return res.status(400).json({ status: false, error: 'Running/finished campaigns cannot be edited.' });
  if (req.body?.name) c.name = String(req.body.name).slice(0, 100);
  if (req.body?.message) c.message = String(req.body.message).slice(0, 4000);
  if (req.body?.scheduledAt) c.scheduledAt = req.body.scheduledAt;
  if (Array.isArray(req.body?.phones)) c.phones = req.body.phones.map(p => cleanPhone(p)).filter(Boolean);
  if (Array.isArray(req.body?.groupJids)) c.groupJids = req.body.groupJids;
  if (req.body?.status === 'paused') c.status = 'paused';
  if (req.body?.status === 'scheduled' && c.status === 'paused') c.status = 'scheduled';
  persist('campaigns');
  res.json({ status: true, data: c });
};
export const duplicateCampaign = (req, res) => {
  const t = tenantOf(req);
  const c = (db.campaigns[t] || []).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  const copy = { ...c, id: uid(), name: c.name + ' (copy)', status: 'scheduled', sent: 0, failed: 0, results: [], createdAt: new Date().toISOString(), finishedAt: null };
  list(db.campaigns, t).push(copy); persist('campaigns');
  res.json({ status: true, data: copy });
};
export const retryCampaign = (req, res) => {
  const t = tenantOf(req);
  const c = (db.campaigns[t] || []).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  if (!(c.results || []).some(r => !r.ok)) return res.status(400).json({ status: false, error: 'No failed targets to retry.' });
  c.status = 'scheduled'; c.scheduledAt = new Date().toISOString(); persist('campaigns');
  res.json({ status: true, data: c });
};

// ---- Analytics ----
export const getAnalytics = (req, res) => res.json({ status: true, data: svc.getAnalytics(tenantOf(req)) });

// ---- Chatbot rules ----
export const getChatbot = (req, res) => {
  const t = tenantOf(req);
  res.json({ status: true, data: db.chatbot[t] || { enabled: false, defaultReply: '', rules: [] } });
};
export const setChatbot = (req, res) => {
  const t = tenantOf(req);
  const rules = (Array.isArray(req.body?.rules) ? req.body.rules : []).filter(r => r.keyword && r.reply).map(r => ({ keyword: String(r.keyword).slice(0, 100), reply: String(r.reply).slice(0, 1000) }));
  db.chatbot[t] = { enabled: req.body?.enabled === true, defaultReply: String(req.body?.defaultReply || '').slice(0, 1000), rules };
  persist('chatbot');
  res.json({ status: true, data: db.chatbot[t] });
};

// ---- Groups ----
export const getGroups = async (req, res) => {
  try { res.json({ status: true, data: await svc.getGroups(tenantOf(req)) }); }
  catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

// ---- Settings (random gap) ----
export const getSettings = (req, res) => res.json({ status: true, data: svc.getSettings(tenantOf(req)) });
export const setSettings = (req, res) => res.json({ status: true, data: svc.setSettings(tenantOf(req), req.body || {}) });

// ---- Team inbox ----
export const assignInbox = (req, res) => {
  const t = tenantOf(req);
  if (!db.inbox[t]) db.inbox[t] = {};
  const cur = db.inbox[t][req.params.id] || {};
  db.inbox[t][req.params.id] = { agent: String(req.body?.agent || '').slice(0, 100), status: String(req.body?.status || cur.status || 'open').slice(0, 20), note: String(req.body?.note ?? cur.note ?? '').slice(0, 500) };
  persist('inbox');
  res.json({ status: true, data: db.inbox[t][req.params.id] });
};
export const getInboxMeta = (req, res) => res.json({ status: true, data: db.inbox[tenantOf(req)] || {} });
