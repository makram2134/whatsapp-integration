// Simple JSON-file store for CRM data (contacts, campaigns, chatbot rules, analytics).
// On Render Free the disk is ephemeral, so data survives restarts only with a
// persistent disk (Starter plan). In memory it always works while the server runs.
import fs from 'fs';
import path from 'path';

const dir = path.join(process.cwd(), 'data');
try { fs.mkdirSync(dir, { recursive: true }); } catch {}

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
  campaigns: load('campaigns', {}),    // tenant -> [{id, name, message, phones, scheduledAt, status, createdAt, sent, failed}]
  chatbot: load('chatbot', {}),        // tenant -> {enabled, defaultReply, rules:[{keyword, reply}]}
  analytics: load('analytics', {}),    // tenant -> {sent, failed, delivered, byDay:{}, log:[{to, text, ok, time, campaign}]}
  inbox: load('inbox', {}),            // tenant -> {msgId: {agent, status, note}}
  settings: load('settings', {}),      // tenant -> {gapMin, gapMax} seconds, random gap between sends
};

export const persist = (name) => save(name, db[name]);

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

export function tenantList(map, tenant) {
  if (!map[tenant]) map[tenant] = Array.isArray(map[tenant]) ? [] : {};
  return map[tenant];
}
