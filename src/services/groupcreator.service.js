// Group Creator (v5.8) — create N WhatsApp groups from one account,
// spread RANDOMLY across a time window (anti-ban), add member(s) and
// promote them to admin. The creating account stays admin automatically
// (WhatsApp makes the creator an admin).
//
// Safety, always on:
// - max 10 groups per run, max 1 active run per account at a time
// - average gap >= ~2 minutes (window/count) — a too-short window is rejected
// - groups are created one at a time, never in a burst; if the account
//   disconnects or its health goes Weak/Critical, remaining groups stay
//   pending and are RE-SPREAD when the run resumes (never created in a burst
//   on reconnect)
import { db, persist, uid, logActivity, pushNotification, knownTenants, accountLabel } from './store.js';
import { sessions } from './whatsapp.service.js';
import { healthIsBad } from './health.service.js';
import * as gemini from './gemini.service.js';
import { cleanPhone } from './whatsapp.helpers.js';
import { effectiveTextareaFor } from './whatsapp.service.js';

export const MAX_GROUPS_PER_RUN = 10;
const MIN_AVG_GAP_MINUTES = 2; // anti-ban: at least ~2 min between creations on average
const MIN_WINDOW_MINUTES = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min, max) => min + Math.random() * (max - min);

function jobs() {
  if (!db.groupCreator || !Array.isArray(db.groupCreator.jobs)) db.groupCreator = { jobs: [] };
  return db.groupCreator.jobs;
}
function saveJobs() { persist('groupCreator'); }

function activeJobFor(tenantId) {
  return jobs().find(j => j.tenantId === tenantId && (j.status === 'scheduled' || j.status === 'running')) || null;
}

function cleanMembers(rawList) {
  const out = [];
  for (const raw of rawList || []) {
    const digits = cleanPhone(raw);
    if (/^\d{10,15}$/.test(digits) && !out.includes(digits)) out.push(digits);
  }
  return out;
}

// Gemini invents varied, natural group names for the account's business
// (its effective instructions give the business context). One name per line.
async function generateNamesWithGemini(tenantId, count) {
  if (!gemini.geminiConfigured()) {
    throw new Error('Gemini API key set nahi hai — pehle AI Chatbot card mein key lagayein, ya Custom pattern / Manual names use karein.');
  }
  const ai = db.aiSettings[tenantId] || {};
  const model = ai.model || (await gemini.pickDefaultModel()) || '';
  if (!model) throw new Error('Gemini se naam nahi ban sake — pehle AI card mein ek working model select karein, ya Custom pattern / Manual names use karein.');
  const business = effectiveTextareaFor(tenantId) || 'a small business community';
  const reply = await gemini.generateReply(
    model,
    `You invent WhatsApp group names. Each name must be short (max 25 characters), natural, friendly and varied — never repeat a name, never number them. Reply with ONLY the names, one per line, no numbering, no quotes, no extra text.`,
    [],
    `Invent ${count} different WhatsApp group names for this business/community: ${String(business).slice(0, 500)}. The groups are for customers and community members.`
  );
  const names = (reply || '').split('\n')
    .map(l => l.replace(/^[\d]+[.)\]\s-]*/, '').replace(/^["'•\-–—]+\s*/, '').replace(/["']+$/, '').trim())
    .filter(l => l.length > 1)
    .map(l => l.slice(0, 25));
  const unique = [...new Set(names)];
  while (unique.length < count) unique.push(`Community Group ${unique.length + 1}`);
  return unique.slice(0, count);
}

function resolveNames({ nameMode, pattern, names }, count) {
  if (nameMode === 'manual') {
    const list = (names || []).map(n => String(n || '').trim()).filter(Boolean);
    if (list.length < count) throw new Error(`Manual names mein ${count} naam chahiye — aapne ${list.length} diye hain (ek naam per line).`);
    return list.slice(0, count).map(n => n.slice(0, 25));
  }
  // pattern (default): "AH Vision Group {n}" — {n} = 1..count
  const pat = String(pattern || 'Group {n}').trim() || 'Group {n}';
  const out = [];
  for (let i = 1; i <= count; i++) {
    const name = pat.includes('{n}') ? pat.replace(/\{n\}/g, String(i)) : `${pat} ${i}`;
    out.push(name.slice(0, 25));
  }
  return out;
}

// Spread creation times randomly across the window: the window is split
// into one slot per group and each group gets a random time inside its own
// slot — random, but never bunched up and never all at once.
function staggerCreateTimes(count, windowMinutes, fromMs) {
  const slotMs = (windowMinutes * 60000) / count;
  const times = [];
  for (let i = 0; i < count; i++) {
    times.push(new Date(fromMs + i * slotMs + randBetween(0, slotMs * 0.85)).toISOString());
  }
  return times;
}

// If a run was paused (disconnect / bad health) and pending items are now
// overdue, re-spread them from NOW so nothing is ever created in a burst
// on reconnect. Average gap stays >= 2 minutes.
function respreadPending(job) {
  const pending = job.items.filter(it => it.status === 'pending');
  if (!pending.length) return false;
  const slotMin = Math.max(MIN_AVG_GAP_MINUTES, job.windowMinutes / job.count);
  const fromMs = Date.now() + 30000; // first one 30s from now, not instantly
  const times = staggerCreateTimes(pending.length, slotMin * pending.length, fromMs);
  pending.forEach((it, i) => { it.createAt = times[i]; });
  return true;
}

export async function createGroupCreatorJob({ tenantId, count, members, nameMode, pattern, names, windowMinutes }) {
  const t = String(tenantId || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'main';
  if (!knownTenants().includes(t)) throw new Error(`Account "${t}" nahi mila.`);
  if (activeJobFor(t)) throw new Error(`${accountLabel(t)} par pehle se ek Group Creator run chal raha hai — pehle woh complete hone dein ya cancel karein.`);
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > MAX_GROUPS_PER_RUN) throw new Error(`Groups ki tadad 1 se ${MAX_GROUPS_PER_RUN} ke beech mein honi chahiye.`);
  const win = Number(windowMinutes);
  if (!Number.isFinite(win) || win < MIN_WINDOW_MINUTES) throw new Error(`Time window kam se kam ${MIN_WINDOW_MINUTES} minute hona chahiye.`);
  if (win / n < MIN_AVG_GAP_MINUTES) throw new Error(`Window chhota hai — ${n} groups ke liye kam se kam ${n * MIN_AVG_GAP_MINUTES} minute chahiye (har group ke beech ~2 minute ka gap, anti-ban).`);
  const phones = cleanMembers(members);
  if (!phones.length) throw new Error('Kam se kam ek valid member number dein (e.g. 03176182553).');
  if (phones.length > 50) throw new Error('Ek run mein zyada se zyada 50 members add kar sakte hain.');
  const st = sessions.get(t);
  if (!st || st.status !== 'CONNECTED') throw new Error(`${accountLabel(t)} connected nahi hai — pehle QR scan karke connect karein, phir groups banayein.`);
  const mode = nameMode === 'manual' ? 'manual' : nameMode === 'gemini' ? 'gemini' : 'pattern';
  let resolvedNames;
  if (mode === 'gemini') resolvedNames = await generateNamesWithGemini(t, n);
  else resolvedNames = resolveNames({ nameMode: mode, pattern, names }, n);
  const memberJids = phones.map(p => `${p}@s.whatsapp.net`);
  const createTimes = staggerCreateTimes(n, win, Date.now());
  const job = {
    id: uid(), tenantId: t, nameMode: mode, pattern: mode === 'pattern' ? (String(pattern || 'Group {n}').trim() || 'Group {n}') : null,
    count: n, members: phones, memberJids, windowMinutes: win,
    status: 'scheduled', createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    created: 0, failed: 0, healthPaused: false, healthPauseNotified: false,
    items: resolvedNames.map((name, i) => ({ name, createAt: createTimes[i], status: 'pending', groupJid: null, inviteLink: null, error: null, adminErrors: [], createdAt: null })),
  };
  jobs().push(job); saveJobs();
  logActivity(t, 'group-creator', 'gc_created', `Group Creator run: ${n} groups, ${win} min window, members ${phones.join(', ')}`);
  return job;
}

export function listGroupCreatorJobs(tenantId) {
  const all = jobs();
  if (tenantId === 'all') return [...all].reverse().map(j => ({ ...j }));
  return all.filter(j => j.tenantId === tenantId).reverse().map(j => ({ ...j }));
}

export function getGroupCreatorJob(id) {
  return jobs().find(j => j.id === id) || null;
}

export function cancelGroupCreatorJob(id) {
  const job = getGroupCreatorJob(id);
  if (!job) throw new Error('Run nahi mila.');
  if (job.status !== 'scheduled' && job.status !== 'running') throw new Error('Ye run pehle hi complete/cancel ho chuka hai.');
  job.status = 'cancelled';
  job.finishedAt = new Date().toISOString();
  for (const it of job.items) if (it.status === 'pending') it.status = 'cancelled';
  saveJobs();
  logActivity(job.tenantId, 'group-creator', 'gc_cancelled', `Group Creator run cancelled (${job.created}/${job.count} groups ban chuke the)`);
  return job;
}

// ---- Runner: called from the 30s scheduler tick in server.js ----
export async function runGroupCreatorTick() {
  const now = Date.now();
  for (const job of jobs()) {
    if (job.status !== 'scheduled' && job.status !== 'running') continue;
    const pending = job.items.filter(it => it.status === 'pending');
    if (!pending.length) { finishJob(job); continue; }
    const t = job.tenantId;
    // Health: Weak/Critical account pauses — remaining groups stay pending.
    if (healthIsBad(t)) {
      job.healthPaused = true;
      if (!job.healthPauseNotified) {
        job.healthPauseNotified = true;
        pushNotification(t, 'health', 'Group Creator auto-paused', 'Account health Weak/Critical hai — groups banana ruk gaya hai, recover hote hi chalega (pending groups re-spread honge).');
        logActivity(t, 'health', 'gc_auto_pause', 'Group Creator paused — health Weak/Critical');
        saveJobs();
      }
      continue;
    }
    const st = sessions.get(t);
    if (!st || st.status !== 'CONNECTED') continue; // offline: leave pending
    if (job.healthPaused) {
      job.healthPaused = false; job.healthPauseNotified = false;
      // Resuming after a pause — re-spread so nothing fires in a burst.
      respreadPending(job); saveJobs();
      continue;
    }
    // Any pending item overdue by > 5 min (e.g. server was down) — re-spread.
    if (pending.some(it => now - new Date(it.createAt).getTime() > 5 * 60000)) {
      respreadPending(job); saveJobs();
      continue;
    }
    const due = pending.filter(it => new Date(it.createAt).getTime() <= now);
    if (!due.length) continue;
    // One group per job per tick — groups are heavy, never burst.
    const item = due[0];
    const sock = st.sock;
    if (!sock?.groupCreate) { item.status = 'failed'; item.error = 'Is Baileys version mein groupCreate available nahi hai.'; job.failed++; saveJobs(); continue; }
    if (job.status === 'scheduled') { job.status = 'running'; job.startedAt = new Date().toISOString(); }
    try {
      const meta = await sock.groupCreate(item.name, job.memberJids);
      const groupJid = meta?.id || null;
      if (!groupJid) throw new Error('WhatsApp ne group JID nahi diya.');
      item.groupJid = groupJid;
      // Promote every added member to admin (creator stays admin automatically).
      try {
        const res = await sock.groupParticipantsUpdate(groupJid, job.memberJids, 'promote');
        item.adminErrors = (res || []).filter(r => r.status !== '200').map(r => `${r.jid}: ${r.status}`);
      } catch (e) {
        item.adminErrors = [e.message || 'promote failed'];
      }
      // Invite link (best effort — kabhi-kabhi WhatsApp mana kar deta hai).
      try {
        const code = await sock.groupInviteCode(groupJid);
        if (code) item.inviteLink = `https://chat.whatsapp.com/${code}`;
      } catch {}
      item.status = 'created';
      item.createdAt = new Date().toISOString();
      job.created++;
      logActivity(t, 'group-creator', 'gc_group_created', `"${item.name}" ban gaya (${groupJid}) — ${job.memberJids.length} member(s) add, admin promote ${item.adminErrors.length ? 'partially failed: ' + item.adminErrors.join('; ') : 'OK'}`);
    } catch (e) {
      item.status = 'failed';
      item.error = e.message || 'Group create failed.';
      item.createdAt = new Date().toISOString();
      job.failed++;
      logActivity(t, 'group-creator', 'gc_group_failed', `"${item.name}" nahi bana: ${item.error}`);
    }
    saveJobs();
    if (!job.items.some(it => it.status === 'pending')) finishJob(job);
  }
}

function finishJob(job) {
  if (job.status !== 'scheduled' && job.status !== 'running') return;
  job.status = job.created === 0 && job.failed > 0 ? 'failed' : 'done';
  job.finishedAt = new Date().toISOString();
  saveJobs();
  pushNotification(job.tenantId, 'group-creator', `Group Creator ${job.status === 'done' ? 'complete ✓' : 'finished'}`, `${job.created}/${job.count} groups ban gaye${job.failed ? `, ${job.failed} failed` : ''} — ${accountLabel(job.tenantId)}`);
  logActivity(job.tenantId, 'group-creator', 'gc_finished', `Group Creator ${job.status}: ${job.created}/${job.count} created, ${job.failed} failed`);
}
