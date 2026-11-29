// Gemini (Google AI Studio) integration.
// The API key comes from the environment variable GEMINI_API_KEY first,
// otherwise from a key the user pasted in the dashboard (stored only in
// data/gemini_key.json — gitignored, never committed, never logged,
// never returned to the frontend).
import fs from 'fs';
import path from 'path';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const KEY_FILE = path.join(process.cwd(), 'data', 'gemini_key.json');

let storedKeyCache = null; // null = not loaded yet
let storedKeyLoaded = false;

function readStoredKey() {
  if (storedKeyLoaded) return storedKeyCache;
  storedKeyLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    storedKeyCache = typeof j?.key === 'string' ? j.key : null;
  } catch { storedKeyCache = null; }
  return storedKeyCache;
}

// The effective key: env var wins, dashboard-saved key is the fallback.
export const getApiKey = () => (process.env.GEMINI_API_KEY || '').trim() || (readStoredKey() || '');

export const geminiConfigured = () => !!getApiKey();

// Where the effective key comes from: 'env' | 'dashboard' | null.
export const keySource = () => {
  if ((process.env.GEMINI_API_KEY || '').trim()) return 'env';
  if (readStoredKey()) return 'dashboard';
  return null;
};

const key = () => getApiKey();

// Validate a candidate key against Google, then save it to data/gemini_key.json.
// Returns {ok:true} on success, or {ok:false, error} with Google's real message.
// A bad key is NEVER saved (it must not overwrite a good key).
export async function saveApiKey(candidate) {
  const k = String(candidate || '').trim();
  if (!k) return { ok: false, error: 'Paste your Gemini API key first.' };
  if (k.length < 10) return { ok: false, error: 'That key looks too short — paste the full key from Google AI Studio.' };
  try {
    const j = await fetchJson(`${BASE}/models?key=${encodeURIComponent(k)}&pageSize=5`);
    if (!Array.isArray(j?.models) || j.models.length === 0) {
      return { ok: false, error: 'Google did not return any models for this key.' };
    }
  } catch (e) {
    return { ok: false, error: e.message || 'Google rejected this key.' };
  }
  try {
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    fs.writeFileSync(KEY_FILE, JSON.stringify({ key: k }), { mode: 0o600 });
  } catch (e) {
    return { ok: false, error: 'Could not save the key on the server: ' + e.message };
  }
  storedKeyCache = k;
  storedKeyLoaded = true;
  return { ok: true };
}

// Remove the dashboard-saved key (env var, if set, still wins afterwards).
export function deleteApiKey() {
  try { fs.unlinkSync(KEY_FILE); } catch {}
  storedKeyCache = null;
  storedKeyLoaded = true;
  return { ok: true };
}

function modelId(name) {
  return String(name || '').replace(/^models\//, '');
}

async function fetchJson(url, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    if (!r.ok) {
      const msg = j?.error?.message || `HTTP ${r.status}`;
      const err = new Error(msg);
      err.status = r.status;
      throw err;
    }
    return j;
  } finally { clearTimeout(t); }
}

// List all models available to this key (names like "models/gemini-...").
export async function listModels() {
  if (!geminiConfigured()) throw new Error('Gemini API key is not set — paste it in the AI Chatbot card or set GEMINI_API_KEY on the server.');
  const j = await fetchJson(`${BASE}/models?key=${encodeURIComponent(key())}&pageSize=100`);
  return (j.models || []).map(m => modelId(m.name)).filter(Boolean);
}

// Probe one model with a tiny request. Returns {model, working, error?}.
// working=true only when Google actually returned a generated reply.
// One retry: the free tier often 429s/aborts a single probe even when the
// model works a moment later (seen live with gemini-3-flash-preview).
export async function probeModel(model) {
  const id = modelId(model);
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const j = await fetchJson(
        `${BASE}/models/${encodeURIComponent(id)}:generateContent?key=${encodeURIComponent(key())}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Reply with exactly this word: OK' }] }],
            generationConfig: { maxOutputTokens: 8 },
          }),
        },
        25000
      );
      const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      if (!text.trim()) return { model: id, working: false, error: 'Model returned no text (not a text-chat model, e.g. TTS/image-only)' };
      return { model: id, working: true, reply: text.trim().slice(0, 50) };
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  const msg = (lastErr?.message || '').trim() || `HTTP ${lastErr?.status || 'error'}`;
  return { model: id, working: false, error: msg };
}

// Generate a reply following the user's custom instructions.
// history: [{fromMe, text}] — last messages of the chat, oldest first.
export async function generateReply(model, instructions, history, incomingText) {
  if (!geminiConfigured()) throw new Error('Gemini API key is not set — paste it in the AI Chatbot card or set GEMINI_API_KEY on the server.');
  const id = modelId(model);
  const contents = (history || [])
    .filter(h => h.text)
    .slice(-10)
    .map(h => ({ role: h.fromMe ? 'model' : 'user', parts: [{ text: h.text.slice(0, 1000) }] }));
  contents.push({ role: 'user', parts: [{ text: String(incomingText || '').slice(0, 2000) }] });
  const body = { contents };
  if (instructions && instructions.trim()) {
    body.systemInstruction = { parts: [{ text: instructions.trim().slice(0, 4000) }] };
  }
  const j = await fetchJson(
    `${BASE}/models/${encodeURIComponent(id)}:generateContent?key=${encodeURIComponent(key())}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    30000
  );
  const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim() || '';
  if (!text) throw new Error('Gemini returned an empty reply.');
  return text;
}
