import { db, persist, uid, knownTenants, accountLabel } from '../services/store.js';
import * as svc from '../services/whatsapp.service.js';
import { cleanPhone } from '../services/whatsapp.helpers.js';

const tenantOf = (req) => req.headers['x-tenant-id'] || req.query.tenant || req.query.tenantId || req.body?.tenantId || 'main';
const isAll = (req) => tenantOf(req) === 'all';
const list = (map, t) => { if (!map[t]) map[t] = []; return map[t]; };

// ---- v5.7 multi-account helpers ----
// A campaign lives in exactly one tenant list (its owner) but may target
// several accounts. findCampaign searches every tenant list for an id.
function findCampaign(id) {
  for (const owner of Object.keys(db.campaigns || {})) {
    const c = (db.campaigns[owner] || []).find(x => x.id === id);
    if (c) return { c, owner };
  }
  return null;
}
// Unique accounts a campaign targets (from its per-target tenantIds).
function campaignAccounts(c) {
  const s = new Set();
  for (const t of c.targets || []) if (t.tenantId) s.add(t.tenantId);
  return [...s];
}
function tagCampaign(c, owner) {
  return { ...c, tenantId: owner, accounts: campaignAccounts(c) };
}
// Campaigns visible in one account's view: stored under it, or targeting it.
function visibleCampaigns(t) {
  const out = [];
  for (const owner of Object.keys(db.campaigns || {})) {
    for (const c of db.campaigns[owner] || []) {
      if (owner === t || campaignAccounts(c).includes(t)) out.push(tagCampaign(c, owner));
    }
  }
  return out;
}
// Merge one per-tenant list across all accounts, tagging each row with its tenant.
function mergeAll(map) {
  const out = [];
  for (const t of knownTenants()) for (const x of (map[t] || [])) out.push({ ...x, tenantId: t });
  return out;
}

// ---- Contacts CRM ----
export const getContacts = (req, res) => {
  if (isAll(req)) return res.json({ status: true, data: mergeAll(db.contacts) });
  res.json({ status: true, data: list(db.contacts, tenantOf(req)) });
};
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
// v5.5: update a contact's name/tags/notes (used by the inbox CRM panel: Tags + Notes edit).
export const updateContact = (req, res) => {
  const t = tenantOf(req);
  const c = (db.contacts[t] || []).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ status: false, error: 'Contact not found.' });
  if (req.body?.name !== undefined) c.name = String(req.body.name).slice(0, 100);
  if (req.body?.tags !== undefined) c.tags = String(req.body.tags).slice(0, 200);
  if (req.body?.notes !== undefined) c.notes = String(req.body.notes).slice(0, 500);
  if (req.body?.phone !== undefined) { const p = cleanPhone(req.body.phone); if (p) c.phone = p; }
  persist('contacts');
  res.json({ status: true, data: c });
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
export const getCampaigns = (req, res) => {
  if (isAll(req)) {
    const out = [];
    for (const owner of Object.keys(db.campaigns || {})) for (const c of db.campaigns[owner] || []) out.push(tagCampaign(c, owner));
    return res.json({ status: true, data: out });
  }
  res.json({ status: true, data: visibleCampaigns(tenantOf(req)) });
};
export const createCampaign = (req, res) => {
  const t = tenantOf(req);
  const phones = (Array.isArray(req.body?.phones) ? req.body.phones : String(req.body?.phones || '').split(/[\n,]+/)).map(p => cleanPhone(p)).filter(Boolean);
  const groupJids = Array.isArray(req.body?.groupJids) ? req.body.groupJids.filter(Boolean) : [];
  // v5.7: multi-account targets — [{tenantId, groupJids:[], phones:[]}]
  const tba = Array.isArray(req.body?.targetsByAccount) ? req.body.targetsByAccount : null;
  let targets = null, accounts = null, owner = t;
  if (tba && tba.length) {
    accounts = [];
    targets = [];
    for (const sel of tba) {
      const tt = String(sel.tenantId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!tt || tt === 'all') continue;
      const gs = (Array.isArray(sel.groupJids) ? sel.groupJids : []).filter(Boolean);
      const ps = (Array.isArray(sel.phones) ? sel.phones : []).map(p => cleanPhone(p)).filter(Boolean);
      if (!gs.length && !ps.length) continue;
      if (!accounts.includes(tt)) accounts.push(tt);
      for (const j of gs) targets.push({ target: j, kind: 'group', tenantId: tt, name: (db.groupsCache[tt] || []).find(g => g.jid === j)?.name || null });
      for (const p of ps) targets.push({ target: p, kind: 'phone', tenantId: tt, name: null });
    }
    if (!targets.length) return res.status(400).json({ status: false, error: 'No recipients.' });
    owner = accounts.includes(t) ? t : accounts[0];
  }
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
  if (!targets && (c.targetType === 'group' ? !groupJids.length : !phones.length)) return res.status(400).json({ status: false, error: 'No recipients.' });
  // No schedule = send now (scheduler picks it up within 30s)
  if (!c.scheduledAt) c.scheduledAt = new Date().toISOString();
  if (targets) {
    // Per-target send times: legacy campaigns go out at once (scheduledAt);
    // multi-account ones stagger like Auto Sender (1–2 min gaps) so the
    // accounts don't blast all groups at the same second.
    c.targets = svc.staggerTargets(targets, { sendMode: 'scheduled', scheduledAt: c.scheduledAt, gapMin: 1, gapMax: 2, gapUnit: 'minutes' });
    c.accounts = accounts;
    c.scheduledAt = c.targets[0]?.sendAt || c.scheduledAt;
  }
  list(db.campaigns, owner).push(c); persist('campaigns');
  res.json({ status: true, data: tagCampaign(c, owner) });
};
export const deleteCampaign = (req, res) => {
  const found = findCampaign(req.params.id);
  if (!found) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  db.campaigns[found.owner] = db.campaigns[found.owner].filter(c => c.id !== req.params.id); persist('campaigns');
  res.json({ status: true });
};

// ---- v5.5 One-Click Auto Sender ----
// One post -> many groups/numbers, each target at its own random sendAt (anti-ban).
// Body: {name, message, attachments?, targets:{type:'groups'|'phones', ids:[]} | {type:'all-groups'},
//        sendMode:'now-random'|'scheduled', scheduledAt, gapMin, gapMax, gapUnit:'seconds'|'minutes', windowMinutes}
// Flat groupJids/phones arrays are also accepted and merged in (mixed groups + phones).
export const createAutoSend = (req, res) => {
  const t = tenantOf(req);
  const b = req.body || {};
  const message = String(b.message || '').slice(0, 4000);
  const attachments = Array.isArray(b.attachments) ? b.attachments : (b.attachmentUrl ? [{ url: b.attachmentUrl, name: b.attachmentName || 'file' }] : []);
  if (!message && !attachments.length) return res.status(400).json({ status: false, error: 'Write a message or attach a file first.' });
  const sendMode = b.sendMode === 'scheduled' ? 'scheduled' : 'now-random';
  const gapUnit = b.gapUnit === 'seconds' ? 'seconds' : 'minutes';
  let gapMin = Number(b.gapMin); if (!Number.isFinite(gapMin) || gapMin < 0) gapMin = 1;
  let gapMax = Number(b.gapMax); if (!Number.isFinite(gapMax) || gapMax < gapMin) gapMax = gapMin;
  const windowMinutes = Math.max(1, Math.min(1440, Number(b.windowMinutes) || 10));
  let scheduledAt = b.scheduledAt || null;
  if (sendMode === 'scheduled' && (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now())) {
    return res.status(400).json({ status: false, error: 'Pick a future date and time for scheduling.' });
  }
  const gname = (jid, tt) => (db.groupsCache[tt || t] || []).find(g => g.jid === jid)?.name || null;
  // ---- v5.7 multi-account targets ----
  // Preferred shape: selections: [{tenantId, groups:[jids], phones:[numbers]}].
  // Every target stores its own tenantId; the scheduler sends each target
  // through THAT account's socket.
  let baseTargets = [], owner = t, accounts = null;
  const selections = Array.isArray(b.selections) ? b.selections : null;
  if (selections && selections.length) {
    accounts = [];
    for (const sel of selections) {
      const tt = String(sel.tenantId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!tt || tt === 'all') continue;
      const gs = [...new Set((Array.isArray(sel.groups) ? sel.groups : []).filter(Boolean))];
      const ps = [...new Set((Array.isArray(sel.phones) ? sel.phones : []).map(p => cleanPhone(p)).filter(Boolean))];
      if (!gs.length && !ps.length) return res.status(400).json({ status: false, error: `${accountLabel(tt)} ke liye koi group ya number select nahi kiya — pehle groups chunayein.` });
      if (gs.length && !(db.groupsCache[tt] || []).length) return res.status(400).json({ status: false, error: `${accountLabel(tt)} ke groups load nahi hue — pehle "Load my groups" dabayein, phir try karein.` });
      if (!accounts.includes(tt)) accounts.push(tt);
      for (const j of gs) baseTargets.push({ target: j, kind: 'group', name: gname(j, tt), tenantId: tt });
      for (const p of ps) baseTargets.push({ target: p, kind: 'phone', name: null, tenantId: tt });
    }
    if (!baseTargets.length) return res.status(400).json({ status: false, error: 'Select at least one group or number.' });
    owner = (t !== 'all' && accounts.includes(t)) ? t : accounts[0];
  } else {
    // ---- legacy single-account path (targets/groups/phones for one tenant) ----
    const selAccounts = Array.isArray(b.accounts) ? [...new Set(b.accounts.map(a => String(a).replace(/[^a-zA-Z0-9_-]/g, '')).filter(a => a && a !== 'all'))] : [];
    let rawGroups = [], rawPhones = [];
    const tg = b.targets || {};
    if (tg.type === 'all-groups' || b.allGroups === true) {
      if (selAccounts.length) {
        for (const tt of selAccounts) {
          const cached = db.groupsCache[tt] || [];
          if (!cached.length) return res.status(400).json({ status: false, error: `${accountLabel(tt)} ke groups load nahi hue — pehle "Load my groups" dabayein, phir try karein.` });
          rawGroups.push(...cached.map(g => ({ jid: g.jid, tenantId: tt })));
        }
      } else {
        const cached = db.groupsCache[t] || [];
        if (!cached.length) return res.status(400).json({ status: false, error: 'No groups loaded yet — click "Load my groups" first, then try again.' });
        rawGroups = cached.map(g => ({ jid: g.jid, tenantId: t }));
      }
    } else if (tg.type === 'groups') rawGroups = (Array.isArray(tg.ids) ? tg.ids : []).map(j => ({ jid: j, tenantId: t }));
    else if (tg.type === 'phones') rawPhones = Array.isArray(tg.ids) ? tg.ids : [];
    if (Array.isArray(b.groupJids)) rawGroups.push(...b.groupJids.map(j => ({ jid: j, tenantId: t })));
    if (Array.isArray(b.phones)) rawPhones = [...rawPhones, ...b.phones];
    // Explicit group ids with accounts given: assign each group to the account
    // whose cache actually has it (fallback: first selected account).
    rawGroups = rawGroups.map(g => {
      if (g.tenantId && g.tenantId !== t) return g;
      if (selAccounts.length) {
        const holder = selAccounts.find(tt => (db.groupsCache[tt] || []).some(x => x.jid === g.jid));
        return { jid: g.jid, tenantId: holder || selAccounts[0] };
      }
      return { jid: g.jid, tenantId: t };
    });
    const seenG = new Set();
    rawGroups = rawGroups.filter(g => { const k = g.tenantId + '|' + g.jid; if (seenG.has(k)) return false; seenG.add(k); return true; });
    rawPhones = [...new Set(rawPhones.map(p => cleanPhone(p)).filter(Boolean))];
    if (!rawGroups.length && !rawPhones.length) return res.status(400).json({ status: false, error: 'Select at least one group or number.' });
    if (selAccounts.length) {
      accounts = selAccounts;
      owner = (t !== 'all' && accounts.includes(t)) ? t : accounts[0];
    }
    const phoneTenant = accounts ? accounts[0] : t;
    baseTargets = [
      ...rawGroups.map(g => ({ target: g.jid, kind: 'group', name: gname(g.jid, g.tenantId), tenantId: g.tenantId })),
      ...rawPhones.map(p => ({ target: p, kind: 'phone', name: null, tenantId: phoneTenant })),
    ];
  }
  const targets = svc.staggerTargets(baseTargets, { sendMode, scheduledAt, gapMin, gapMax, gapUnit, windowMinutes });
  const c = {
    id: uid(), name: String(b.name || 'Auto Send').slice(0, 100), message, attachments,
    targetType: baseTargets.some(x => x.kind === 'group') && baseTargets.some(x => x.kind === 'phone') ? 'mixed' : baseTargets.some(x => x.kind === 'group') ? 'group' : 'individual',
    phones: baseTargets.filter(x => x.kind === 'phone').map(x => x.target),
    groupJids: [...new Set(baseTargets.filter(x => x.kind === 'group').map(x => x.target))],
    scheduledAt: targets[0]?.sendAt || new Date().toISOString(),
    status: 'scheduled', createdAt: new Date().toISOString(), sent: 0, failed: 0, results: [],
    autoSend: true, sendMode, gapMin, gapMax, gapUnit, windowMinutes, targets,
    accounts: accounts || [owner],
  };
  list(db.campaigns, owner).push(c); persist('campaigns');
  res.json({ status: true, data: tagCampaign(c, owner) });
};

// Per-target progress for the Auto Sender live view (group names resolved
// from each target's OWN account cache; targets carry their tenantId).
export const getCampaignProgress = (req, res) => {
  const found = findCampaign(req.params.id);
  if (!found) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  const { c, owner } = found;
  const gname = (jid, tt) => (db.groupsCache[tt || owner] || []).find(g => g.jid === jid)?.name || null;
  const targets = (c.targets || []).map(x => ({ ...x, tenantId: x.tenantId || owner, name: x.kind === 'group' ? (x.name || gname(x.target, x.tenantId)) : x.name }));
  res.json({ status: true, data: { ...tagCampaign(c, owner), targets } });
};

// v5: edit / pause / resume / duplicate / retry a campaign
export const updateCampaign = (req, res) => {
  const found = findCampaign(req.params.id);
  if (!found) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  const { c } = found;
  if (c.status === 'running' || c.status === 'done') return res.status(400).json({ status: false, error: 'Running/finished campaigns cannot be edited.' });
  if (req.body?.name) c.name = String(req.body.name).slice(0, 100);
  if (req.body?.message) c.message = String(req.body.message).slice(0, 4000);
  if (req.body?.scheduledAt) c.scheduledAt = req.body.scheduledAt;
  if (Array.isArray(req.body?.phones)) c.phones = req.body.phones.map(p => cleanPhone(p)).filter(Boolean);
  if (Array.isArray(req.body?.groupJids)) c.groupJids = req.body.groupJids;
  if (req.body?.status === 'paused') c.status = 'paused';
  if (req.body?.status === 'scheduled' && c.status === 'paused') c.status = 'scheduled';
  persist('campaigns');
  res.json({ status: true, data: tagCampaign(c, found.owner) });
};
export const duplicateCampaign = (req, res) => {
  const found = findCampaign(req.params.id);
  if (!found) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  const { c, owner } = found;
  const copy = { ...c, id: uid(), name: c.name + ' (copy)', status: 'scheduled', sent: 0, failed: 0, results: [], createdAt: new Date().toISOString(), finishedAt: null };
  // v5.5: per-target campaigns get fresh send times (all pending again, re-staggered from now)
  if (Array.isArray(c.targets) && c.targets.length) {
    copy.targets = svc.staggerTargets(c.targets.map(x => ({ target: x.target, kind: x.kind, name: x.name, tenantId: x.tenantId || owner })), { sendMode: copy.sendMode || 'now-random', scheduledAt: new Date(Date.now() + 60000).toISOString(), gapMin: copy.gapMin ?? 1, gapMax: copy.gapMax ?? 2, gapUnit: copy.gapUnit || 'minutes', windowMinutes: copy.windowMinutes ?? 10 });
    copy.scheduledAt = copy.targets[0]?.sendAt || new Date().toISOString();
  }
  list(db.campaigns, owner).push(copy); persist('campaigns');
  res.json({ status: true, data: tagCampaign(copy, owner) });
};
export const retryCampaign = (req, res) => {
  const found = findCampaign(req.params.id);
  if (!found) return res.status(404).json({ status: false, error: 'Campaign not found.' });
  const { c, owner } = found;
  if (!(c.results || []).some(r => !r.ok)) return res.status(400).json({ status: false, error: 'No failed targets to retry.' });
  // v5.5: failed targets get fresh random send times; already-sent targets stay sent.
  if (Array.isArray(c.targets) && c.targets.length) {
    const pending = c.targets.filter(x => x.status !== 'sent').map(x => ({ target: x.target, kind: x.kind, name: x.name, tenantId: x.tenantId || owner }));
    const fresh = svc.staggerTargets(pending, { sendMode: c.sendMode || 'now-random', scheduledAt: new Date(Date.now() + 60000).toISOString(), gapMin: c.gapMin ?? 1, gapMax: c.gapMax ?? 2, gapUnit: c.gapUnit || 'minutes', windowMinutes: c.windowMinutes ?? 10 });
    const freshMap = new Map(fresh.map(f => [f.target + '|' + (f.tenantId || owner), f]));
    c.targets = c.targets.map(x => x.status === 'sent' ? x : { ...x, ...(freshMap.get(x.target + '|' + (x.tenantId || owner)) || {}) });
    c.scheduledAt = (c.targets.find(x => x.status === 'pending') || {}).sendAt || new Date().toISOString();
  } else {
    c.scheduledAt = new Date().toISOString();
  }
  c.status = 'scheduled'; persist('campaigns');
  res.json({ status: true, data: tagCampaign(c, owner) });
};

// ---- Analytics ----
export const getAnalytics = (req, res) => {
  if (isAll(req)) {
    // v5.7: summed across all accounts (log capped at 200, newest first).
    const agg = { sent: 0, failed: 0, byDay: {}, log: [] };
    for (const t of knownTenants()) {
      const a = db.analytics[t] || { sent: 0, failed: 0, byDay: {}, log: [] };
      agg.sent += a.sent || 0; agg.failed += a.failed || 0;
      for (const [d, v] of Object.entries(a.byDay || {})) {
        agg.byDay[d] = agg.byDay[d] || { sent: 0, failed: 0 };
        agg.byDay[d].sent += v.sent || 0; agg.byDay[d].failed += v.failed || 0;
      }
      agg.log.push(...(a.log || []).map(l => ({ ...l, tenantId: t })));
    }
    agg.log.sort((a, b) => new Date(b.time) - new Date(a.time));
    agg.log = agg.log.slice(0, 200);
    return res.json({ status: true, data: agg });
  }
  res.json({ status: true, data: svc.getAnalytics(tenantOf(req)) });
};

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
  try {
    if (isAll(req)) {
      // v5.7: merged groups from every account's cache, each tagged with its
      // tenantId (live fetch happens per account from the UI, not here).
      const out = [];
      for (const t of knownTenants()) for (const g of (db.groupsCache[t] || [])) out.push({ ...g, tenantId: t });
      return res.json({ status: true, data: out });
    }
    const data = await svc.getGroups(tenantOf(req));
    res.json({ status: true, data: data.map(g => ({ ...g, tenantId: tenantOf(req) })) });
  }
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
