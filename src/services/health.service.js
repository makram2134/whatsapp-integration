// WhatsApp Health — per-account score from REAL data only.
// Score 0–100 → Strong (80–100), Good (60–79), Weak (40–59), Critical (<40).
// Inputs: messages sent in the last 1h / 24h vs safe caps, send failure rate
// in the last 24h, disconnect/reconnect count in the last 24h, warm-up ran today.
// No data at all → hasData:false and NO score is invented — the UI then says
// "No data yet — warm-up chalao ya messages bhejo".
import { db } from './store.js';

export const SAFE_DAILY = 120;  // safe sends per account per day (anti-ban guidance)
export const SAFE_HOURLY = 30;  // safe sends per account per hour

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export function healthLabel(score) {
  if (score >= 80) return 'Strong';
  if (score >= 60) return 'Good';
  if (score >= 40) return 'Weak';
  return 'Critical';
}

export function computeHealth(tenantId) {
  const now = Date.now();
  const msgs = db.messages[tenantId] || [];
  const sent1h = msgs.filter(m => m.fromMe && new Date(m.time || 0).getTime() > now - HOUR).length;
  const sent24h = msgs.filter(m => m.fromMe && new Date(m.time || 0).getTime() > now - DAY).length;
  const log = (db.analytics[tenantId]?.log || []).filter(l => new Date(l.time || 0).getTime() > now - DAY);
  const failed24h = log.filter(l => !l.ok).length;
  const total24h = log.length;
  const failureRate = total24h ? failed24h / total24h : 0;
  const disconnects24h = (db.disconnectLog[tenantId] || []).filter(d => new Date(d.time || 0).getTime() > now - DAY).length;
  const today = new Date().toISOString().slice(0, 10);
  const warm = db.warmup?.state || {};
  const warmupToday = warm.date === today && (warm.sentToday || 0) > 0;

  const hasData = sent24h > 0 || failed24h > 0 || disconnects24h > 0 || warmupToday || msgs.length > 0;
  if (!hasData) {
    return {
      tenantId, hasData: false, score: null, label: 'No data', sent1h, sent24h,
      failed24h, failureRate: 0, disconnects24h, warmupToday,
      caps: { safeDaily: SAFE_DAILY, safeHourly: SAFE_HOURLY },
      reasons: ['No data yet — warm-up chalao ya messages bhejo, phir health yahan dikhegi.'],
    };
  }

  let score = 100;
  const reasons = [];
  if (sent24h > SAFE_DAILY * 2) { score -= 40; reasons.push(`24h mein ${sent24h} messages bhej diye — safe limit ${SAFE_DAILY} hai (2x se zyada)`); }
  else if (sent24h > SAFE_DAILY) { score -= 25; reasons.push(`24h mein ${sent24h} messages bhej diye — safe limit ${SAFE_DAILY} hai`); }
  if (sent1h > SAFE_HOURLY) { score -= 15; reasons.push(`Aakhri 1 ghante mein ${sent1h} messages — safe limit ${SAFE_HOURLY}/hour hai`); }
  if (failureRate > 0.25) { score -= 30; reasons.push(`Send failure rate ${Math.round(failureRate * 100)}% hai (24h) — kuch messages fail ho rahe hain`); }
  else if (failureRate > 0.1) { score -= 20; reasons.push(`Send failure rate ${Math.round(failureRate * 100)}% hai (24h)`); }
  if (disconnects24h > 0) {
    score -= Math.min(20, disconnects24h * 5);
    reasons.push(disconnects24h === 1 ? 'Aaj 1 baar disconnect hua' : `Aaj ${disconnects24h} baar disconnect hua`);
  }
  if (warmupToday) { score = Math.min(100, score + 5); reasons.push('Warm-up aaj chala ✓'); }
  else if (sent24h > 0) { reasons.push('Warm-up aaj nahi chala'); }
  score = Math.max(0, Math.min(100, score));
  if (!reasons.length) reasons.push('Sab theek hai — sends safe limit ke andar, koi disconnect nahi.');

  return {
    tenantId, hasData: true, score, label: healthLabel(score), sent1h, sent24h,
    failed24h, failureRate: Math.round(failureRate * 100) / 100, disconnects24h, warmupToday,
    caps: { safeDaily: SAFE_DAILY, safeHourly: SAFE_HOURLY }, reasons,
  };
}

// True when this account must be auto-paused (Weak or Critical, real data only).
export function healthIsBad(tenantId) {
  const h = computeHealth(tenantId);
  return h.hasData && h.score !== null && h.score < 60;
}

export function healthRecommendation(h) {
  if (!h.hasData) return null;
  if (h.score < 60) return 'Abhi ruk jao — zyada message mat bhejo. Warm-up aur scheduled posts is account ke liye auto-pause hain jab tak health recover na ho.';
  if (h.score < 80) return 'Health theek hai lekin nazar rakho — aaj zyada messages mat bhejo.';
  return null;
}
