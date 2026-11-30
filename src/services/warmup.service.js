// Warm-Up — two connected WhatsApp accounts (tenants "main" and "main2")
// talk to EACH OTHER so both accounts build real activity and stay healthy.
// Safety first: only ever between the two connected accounts — never to any
// real contact. Hard daily cap, per-hour cap, random gaps always on, and the
// runner auto-pauses when either account's health is Weak/Critical.
import { db, persist, uid, logActivity } from './store.js';
import { sessions, sendMessage, getStatus, effectiveTextareaFor } from './whatsapp.service.js';
import { healthIsBad } from './health.service.js';
import * as gemini from './gemini.service.js';

export const ACCOUNT_A = 'main';
export const ACCOUNT_B = 'main2';

const DEFAULTS = {
  enabled: false,
  durationMinutes: 60,      // daily window length
  startTime: '10:00',       // daily window start (local time)
  maxPerDay: 40,            // hard daily cap on warm-up messages
  perHourCap: 15,           // hard per-hour cap
  gapMin: 2,                // random gap between exchanges, minutes
  gapMax: 6,
  turnsPerExchange: 5,      // opener + AI replies per exchange
};

// Wholesome small-talk — at least 20 distinct openers + 20 follow-ups so the
// two bots never sound robotic or repeat the same lines. Roman Urdu + English mix.
export const OPENERS = [
  'Assalam o Alaikum! Aaj ka din kaisa ja raha hai? 😊',
  'Salam! Aaj mosam kaisa hai aapke sheher mein?',
  'Hello! Aaj subah chai pee ya coffee? ☕',
  'Assalam o Alaikum, kya haal hai? Aaj kya plans hain?',
  'Hi! Weekend par kya karne ka plan hai?',
  'Salam! Aaj kaam kaisa chal raha hai?',
  'Assalam o Alaikum! Aaj kuch naya seekha aapne?',
  'Hello! Kal raat neend kaisi aayi? 😴',
  'Salam, kya haal chaal? Aaj lunch mein kya khaya?',
  'Hi! Aaj market ya bazaar jaane ka plan hai?',
  'Assalam o Alaikum! Aaj ki sab se achi baat kya hui?',
  'Salam! Cricket ya football dekhte ho aap?',
  'Hello! Aaj ghar par ho ya bahar gaye ho?',
  'Assalam o Alaikum, aaj thakawat to nahi ho rahi?',
  'Hi! Aaj koi achi khabar suni?',
  'Salam! Aaj ka din busy hai ya relax wala?',
  'Assalam o Alaikum! Chai ke saath kya pasand hai aapko?',
  'Hello! Aaj mosam to bara acha hai, hai na?',
  'Salam! Kal ka din kaisa guzra tha?',
  'Assalam o Alaikum! Aaj kya naya karne ka irada hai?',
  'Hi! Aaj subah walk par gaye the?',
  'Salam, aaj office ya shop mein rush kaisa hai?',
];

export const FOLLOWUP_TOPICS = [
  'daily routine and how the day is going',
  'the weather today and plans for the evening',
  'favourite food and what to cook tonight',
  'work, business and new ideas',
  'weekend plans and rest',
  'health, walking and staying active',
  'family time and small happy moments',
  'learning something new this week',
  'cricket, sports and favourite teams',
  'chai, coffee and small daily joys',
];

const randBetween = (min, max) => min + Math.random() * (max - min);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function ensureWarmup() {
  if (!db.warmup) db.warmup = {};
  if (!db.warmup.settings) db.warmup.settings = { ...DEFAULTS };
  if (!db.warmup.state) db.warmup.state = freshState();
  return db.warmup;
}

function freshState() {
  return {
    date: new Date().toISOString().slice(0, 10),
    sentToday: 0, sentThisHour: 0, hourBucket: '',
    exchangesToday: 0, nextExchangeAt: null,
    exchange: null, // {turnsLeft, from, to, lastActivityAt, startedAt}
    lastNote: '', log: [], // log: [{time, from, to, text, kind}]
  };
}

function rolloverIfNeeded(state) {
  const today = new Date().toISOString().slice(0, 10);
  if (state.date !== today) {
    const keptLog = (state.log || []).slice(0, 20);
    const fresh = freshState();
    fresh.log = keptLog;
    db.warmup.state = fresh;
    persist('warmup');
    return fresh;
  }
  return state;
}

function hourBucket() {
  const d = new Date();
  return `${d.toISOString().slice(0, 10)}-${String(d.getHours()).padStart(2, '0')}`;
}

function pushWarmupLog(state, entry) {
  state.log = state.log || [];
  state.log.unshift({ id: uid(), time: new Date().toISOString(), ...entry });
  if (state.log.length > 100) state.log.length = 100;
  persist('warmup');
}

// Log a warm-up message (opener or AI reply) in the visible activity log.
export function logWarmupMessage(from, to, text, kind) {
  const w = ensureWarmup();
  const state = rolloverIfNeeded(w.state);
  pushWarmupLog(state, { from, to, text: String(text || '').slice(0, 300), kind: kind || 'reply' });
}

function setNote(state, note) {
  if (state.lastNote !== note) { state.lastNote = note; persist('warmup'); }
  return note;
}

// Partner phone JID of the OTHER warm-up account, or null if not connected.
export function partnerJid(tenantId) {
  const other = tenantId === ACCOUNT_A ? ACCOUNT_B : ACCOUNT_A;
  const s = sessions.get(other);
  const phone = s?.phoneNumber || null;
  if (!phone) return null;
  return phone.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
}

// Is this chat the warm-up partner (the other connected account)?
export function isWarmupChat(tenantId, chatId) {
  if (!chatId || !chatId.endsWith('@s.whatsapp.net')) return false;
  const partner = partnerJid(tenantId);
  return !!partner && chatId === partner;
}

export function getWarmup() {
  const w = ensureWarmup();
  const state = rolloverIfNeeded(w.state);
  const accounts = [ACCOUNT_A, ACCOUNT_B].map(t => {
    const st = getStatus(t);
    return { tenantId: t, status: st.status, phoneNumber: st.phoneNumber, pushName: st.pushName };
  });
  return { settings: w.settings, state: { ...state, log: state.log || [] }, accounts };
}

export function saveWarmupSettings(body = {}) {
  const w = ensureWarmup();
  const cur = w.settings;
  const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d; };
  w.settings = {
    enabled: body.enabled === true,
    durationMinutes: num(body.durationMinutes, cur.durationMinutes, 5, 720),
    startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.startTime || '')) ? body.startTime : cur.startTime,
    maxPerDay: num(body.maxPerDay, cur.maxPerDay, 1, 500),
    perHourCap: num(body.perHourCap, cur.perHourCap, 1, 100),
    gapMin: num(body.gapMin, cur.gapMin, 1, 120),
    gapMax: Math.max(num(body.gapMin, cur.gapMin, 1, 120), num(body.gapMax, cur.gapMax, 1, 120)),
    turnsPerExchange: num(body.turnsPerExchange, cur.turnsPerExchange, 2, 10),
  };
  persist('warmup');
  logActivity('main', 'admin', 'warmup_settings', `Warm-up ${w.settings.enabled ? 'ON' : 'OFF'} — ${w.settings.durationMinutes} min/day from ${w.settings.startTime}, cap ${w.settings.maxPerDay}/day`);
  return w.settings;
}

// Called by the AI engine after a warm-up reply is sent: one turn used up.
// When turns run out, the exchange closes and the next one is scheduled
// after a random gap — the bots then stop replying to each other.
export function consumeWarmupTurn(tenantId) {
  const w = ensureWarmup();
  const state = rolloverIfNeeded(w.state);
  const ex = state.exchange;
  if (!ex) return;
  ex.turnsLeft = Math.max(0, (ex.turnsLeft || 0) - 1);
  ex.lastActivityAt = new Date().toISOString();
  if (ex.turnsLeft <= 0) {
    closeExchange(state, 'exchange finished');
  }
  persist('warmup');
}

// Is the AI allowed to reply in this warm-up chat right now?
export function warmupReplyAllowed(tenantId) {
  const w = ensureWarmup();
  if (!w.settings.enabled) return false;
  const state = rolloverIfNeeded(w.state);
  const ex = state.exchange;
  return !!ex && (ex.turnsLeft || 0) > 0;
}

function closeExchange(state, note) {
  const s = ensureWarmup().settings;
  state.exchange = null;
  state.nextExchangeAt = new Date(Date.now() + randBetween(s.gapMin, s.gapMax) * 60000).toISOString();
  pushWarmupLog(state, { from: 'system', to: '', text: note, kind: 'system' });
  persist('warmup');
}

function inWindow(settings) {
  const now = new Date();
  const [hh, mm] = String(settings.startTime || '10:00').split(':').map(Number);
  const start = new Date(now); start.setHours(hh || 10, mm || 0, 0, 0);
  const end = new Date(start.getTime() + (settings.durationMinutes || 60) * 60000);
  return now >= start && now < end;
}

async function buildOpener(fromTenant) {
  // Prefer Gemini (varied, human-like) when configured; otherwise the
  // template pool — at least 20 distinct openers, never the same line twice
  // in a row (the runner avoids repeating the last opener).
  const ai = db.aiSettings[fromTenant];
  if (ai?.enabled && gemini.geminiConfigured() && ai.model) {
    try {
      const topic = pick(FOLLOWUP_TOPICS);
      const reply = await gemini.generateReply(
        ai.model,
        gemini.getEffectiveInstructions(effectiveTextareaFor(fromTenant)),
        [],
        `Start a friendly casual chat with a friend about: ${topic}. One short natural message only, in Roman Urdu, like a real person texting. No greeting repeated from before, be fresh and varied.`
      );
      if (reply && reply.trim()) return reply.trim().slice(0, 500);
    } catch {}
  }
  const w = ensureWarmup();
  const lastOpener = (w.state.log || []).find(l => l.kind === 'opener')?.text || '';
  let opener = pick(OPENERS);
  let guard = 0;
  while (opener === lastOpener && guard++ < 10) opener = pick(OPENERS);
  return opener;
}

// The runner — called from the 30s scheduler tick in server.js.
// Starts one exchange at a time; the AI engines on both accounts then carry
// the back-and-forth (each AI reply consumes a turn, see consumeWarmupTurn).
export async function runWarmupTick() {
  const w = ensureWarmup();
  const s = w.settings;
  const state = rolloverIfNeeded(w.state);
  if (!s.enabled) return setNote(state, 'Warm-up OFF hai — enable karein to start.');
  const a = getStatus(ACCOUNT_A);
  const b = getStatus(ACCOUNT_B);
  if (a.status !== 'CONNECTED' || b.status !== 'CONNECTED') {
    return setNote(state, 'waiting for both accounts — dono accounts CONNECTED hon to warm-up chalega.');
  }
  if (healthIsBad(ACCOUNT_A) || healthIsBad(ACCOUNT_B)) {
    return setNote(state, 'paused — kisi account ki health Weak/Critical hai, recover hone tak warm-up band hai.');
  }
  if (!inWindow(s)) {
    return setNote(state, `window ke bahar — warm-up roz ${s.startTime} se ${s.durationMinutes} minute ke liye chalta hai.`);
  }
  if (state.sentToday >= s.maxPerDay) {
    return setNote(state, `daily cap reached — aaj ${state.sentToday}/${s.maxPerDay} warm-up messages ho gaye.`);
  }
  const hb = hourBucket();
  if (state.hourBucket !== hb) { state.hourBucket = hb; state.sentThisHour = 0; persist('warmup'); }
  if (state.sentThisHour >= s.perHourCap) {
    return setNote(state, `hourly cap reached — is ghante ${state.sentThisHour}/${s.perHourCap} messages ho gaye.`);
  }
  // An exchange that went quiet (no AI reply for 5+ min, e.g. AI off) is closed.
  if (state.exchange && state.exchange.lastActivityAt) {
    if (Date.now() - new Date(state.exchange.lastActivityAt).getTime() > 5 * 60000) {
      closeExchange(state, 'exchange timed out (koi reply nahi aaya — AI on hai?)');
    }
  }
  if (state.exchange) return setNote(state, 'exchange chal rahi hai — dono bots baat kar rahe hain…');
  if (state.nextExchangeAt && Date.now() < new Date(state.nextExchangeAt).getTime()) {
    return setNote(state, `next exchange ${new Date(state.nextExchangeAt).toLocaleTimeString()} par — random gap chal raha hai.`);
  }
  // Start a new exchange: alternate who opens (A opens on even exchanges).
  const from = (state.exchangesToday % 2 === 0) ? ACCOUNT_A : ACCOUNT_B;
  const to = from === ACCOUNT_A ? ACCOUNT_B : ACCOUNT_A;
  const toJid = partnerJid(from);
  if (!toJid) return setNote(state, 'waiting for both accounts — partner ka number nahi mila.');
  const opener = await buildOpener(from);
  try {
    await sendMessage(from, { chatId: toJid, message: opener, warmup: true });
  } catch (e) {
    return setNote(state, 'opener send nahi hua: ' + (e.message || 'error'));
  }
  state.sentToday++;
  state.sentThisHour++;
  state.exchangesToday++;
  state.exchange = { turnsLeft: Math.max(1, (s.turnsPerExchange || 5) - 1), from, to, startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() };
  pushWarmupLog(state, { from, to, text: opener, kind: 'opener' });
  logActivity(from, 'warmup', 'warmup_opener', `To ${to}: ${opener.slice(0, 80)}`);
  persist('warmup');
  return setNote(state, 'exchange chal rahi hai — dono bots baat kar rahe hain…');
}
