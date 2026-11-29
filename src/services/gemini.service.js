// Gemini (Google AI Studio) integration.
// The API key comes from the environment variable GEMINI_API_KEY first,
// otherwise from a key the user pasted in the dashboard (stored only in
// data/gemini_key.json — gitignored, never committed, never logged,
// never returned to the frontend).
import fs from 'fs';
import path from 'path';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const KEY_FILE = path.join(process.cwd(), 'data', 'gemini_key.json');
const INSTR_FILE = path.join(process.cwd(), 'data', 'ai_instructions.txt');
const INSTR_META_FILE = path.join(process.cwd(), 'data', 'ai_instructions.json');
export const INSTR_MAX_BYTES = 200 * 1024; // 200 KB .txt cap

// ---- Fixed instruction file (v5.6) ----
// The user can attach a .txt file with their instructions. It lives in
// data/ai_instructions.txt (gitignored, never committed) and is NEVER
// overwritten by the textarea — the textarea is a second, separate source.
// Effective instruction = file content (first) + textarea instructions.
export function getInstructionFileMeta() {
  try {
    const meta = JSON.parse(fs.readFileSync(INSTR_META_FILE, 'utf8'));
    if (fs.existsSync(INSTR_FILE)) {
      return { attached: true, name: meta.name || 'instructions.txt', size: meta.size || fs.statSync(INSTR_FILE).size, uploadedAt: meta.uploadedAt || null };
    }
  } catch {}
  return { attached: false, name: null, size: 0, uploadedAt: null };
}

export function readInstructionFile() {
  try { return fs.readFileSync(INSTR_FILE, 'utf8'); } catch { return ''; }
}

export function saveInstructionFile(buffer, originalName) {
  const name = String(originalName || 'instructions.txt').slice(0, 120);
  if (!/\.txt$/i.test(name)) return { ok: false, error: 'Sirf .txt file attach karein.' };
  if (!buffer || buffer.length === 0) return { ok: false, error: 'File khali hai.' };
  if (buffer.length > INSTR_MAX_BYTES) return { ok: false, error: 'File bohat bari hai — 200 KB se chhoti .txt file dein.' };
  try {
    fs.mkdirSync(path.dirname(INSTR_FILE), { recursive: true });
    fs.writeFileSync(INSTR_FILE, buffer, { mode: 0o600 });
    fs.writeFileSync(INSTR_META_FILE, JSON.stringify({ name, size: buffer.length, uploadedAt: new Date().toISOString() }), { mode: 0o600 });
  } catch (e) {
    return { ok: false, error: 'Save nahi hui: ' + e.message };
  }
  return { ok: true, meta: getInstructionFileMeta() };
}

export function deleteInstructionFile() {
  try { fs.unlinkSync(INSTR_FILE); } catch {}
  try { fs.unlinkSync(INSTR_META_FILE); } catch {}
  return { ok: true };
}

// Human-like behaviour rules, always appended to the system instruction:
// short natural replies, match the customer's language (Roman Urdu stays
// Roman Urdu), remember names and earlier topics, never repeat a greeting,
// never say "as an AI".
const HUMAN_STYLE = [
  'Reply like a real human support agent, not a robot: short, natural, warm replies.',
  'If the customer writes in Roman Urdu, reply in Roman Urdu. If they write in English, reply in English.',
  'Remember the person\'s name and earlier topics from this chat and refer back to them naturally when relevant.',
  'Never repeat the same greeting twice in a row — vary your wording every time.',
  'Never say "as an AI", "I am an AI", or anything about being an AI model.',
  'Keep replies short (1–3 lines) unless the customer asked for detail.',
].join('\n');

// Effective system instruction: file first, then the saved textarea text,
// then the human-style rules. The file is never overwritten by the textarea.
export function getEffectiveInstructions(textareaInstructions) {
  const file = readInstructionFile().trim();
  const typed = String(textareaInstructions || '').trim();
  const parts = [];
  if (file) parts.push(file);
  if (typed) parts.push(typed);
  parts.push(HUMAN_STYLE);
  return parts.join('\n\n');
}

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

// ---- Preferred models (the user's own list — shown first, probed eagerly) ----
export const PREFERRED_MODELS = ['gemini-3.1-pro-preview', 'gemini-3.5-flash-lite', 'gemini-3.8-flash-tts', 'gemini-3.8-flash', 'gemini-4-argon', 'gemini-nano-banana-2.1', 'gemini-3-flash-preview'];

// ---- Probe-result cache (1-hour TTL) ----
// Probing every model on every /ai/models call is what made the dashboard
// spinner hang for minutes. Results are cached in data/ai_probe_cache.json
// (gitignored, like the key file) so repeat loads are instant.
const CACHE_FILE = path.join(process.cwd(), 'data', 'ai_probe_cache.json');
const PROBE_TTL_MS = 60 * 60 * 1000;
let probeCache = null; // null = not loaded yet

function loadProbeCache() {
  if (probeCache) return probeCache;
  try { probeCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { probeCache = {}; }
  if (!probeCache || typeof probeCache !== 'object') probeCache = {};
  return probeCache;
}

function saveProbeCache() {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(probeCache), { mode: 0o600 });
  } catch {}
}

// Fresh cached result for a model, or null (unknown / stale).
export function getCachedProbe(model) {
  const c = loadProbeCache()[modelId(model)];
  if (!c || typeof c.working !== 'boolean') return null;
  if (!c.at || Date.now() - c.at > PROBE_TTL_MS) return null;
  return c;
}

export function setCachedProbe(model, result) {
  const cache = loadProbeCache();
  cache[modelId(model)] = { working: !!result.working, error: result.error || null, at: Date.now() };
  saveProbeCache();
}

export function clearProbeCache() {
  probeCache = {};
  try { fs.unlinkSync(CACHE_FILE); } catch {}
}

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

// Pick a working model when none is saved/selected: prefer the two fast
// defaults, then any cached working model. Returns the model id or null.
// Used by the Test box and by the live AI engine so a missing saved model
// never fails silently — the bot still replies with a working model.
export const DEFAULT_MODEL_CANDIDATES = ['gemini-3-flash-preview', 'gemini-3.5-flash-lite'];

export async function pickDefaultModel() {
  // 1. A cached probe that already proved a model works.
  for (const m of [...DEFAULT_MODEL_CANDIDATES, ...PREFERRED_MODELS]) {
    const c = getCachedProbe(m);
    if (c && c.working) return m;
  }
  // 2. Fast-probe the two defaults (1 attempt, 10s each).
  for (const m of DEFAULT_MODEL_CANDIDATES) {
    try {
      const r = await probeModelFast(m);
      setCachedProbe(m, r);
      if (r.working) return m;
    } catch {}
  }
  // 3. Any other cached working model.
  for (const m of Object.keys(loadProbeCache())) {
    const c = getCachedProbe(m);
    if (c && c.working) return m;
  }
  return null;
}

// Probe one model with a tiny request. Returns {model, working, error?}.
// working=true only when Google actually returned a generated reply.
// Options: attempts (default 2) and timeoutMs per attempt (default 25000).
// NOTE: the list endpoint never calls this with the slow defaults — see
// probeModelFast / probePreferredEager below. Probing many models with
// retries is what used to hang the dashboard for minutes.
export async function probeModel(model, opts = {}) {
  const id = modelId(model);
  const attempts = opts.attempts ?? 2;
  const timeoutMs = opts.timeoutMs ?? 25000;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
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
        timeoutMs
      );
      const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      if (!text.trim()) return { model: id, working: false, error: 'Model returned no text (not a text-chat model, e.g. TTS/image-only)' };
      return { model: id, working: true, reply: text.trim().slice(0, 50) };
    } catch (e) {
      lastErr = e;
      if (attempt < attempts - 1) await new Promise(r => setTimeout(r, 1500));
    }
  }
  const msg = (lastErr?.message || '').trim() || `HTTP ${lastErr?.status || 'error'}`;
  return { model: id, working: false, error: msg };
}

// Fast single probe for on-demand use: 1 attempt, 10s timeout, no retry.
// A failed probe means "not working right now", not "model dead" — the
// free tier often 429s a single probe even when the model works a moment later.
export async function probeModelFast(model) {
  return probeModel(model, { attempts: 1, timeoutMs: 10000 });
}

// Probe models in parallel (max 4 at a time), collecting results into `done`.
// The returned promise only resolves when ALL are done — callers race it
// against a time budget; the work keeps running in the background afterwards
// and writes results to the cache as they land.
async function runProbes(models, done) {
  const queue = [...models];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const m = queue.shift();
      try {
        const r = await probeModelFast(m);
        setCachedProbe(m, r);
        done[m] = r;
      } catch {}
    }
  });
  await Promise.all(workers);
}

// Eagerly probe uncached preferred models, but never block the caller
// longer than budgetMs. Returns the results that finished inside the
// budget; the rest keep probing in the background and land in the cache,
// so the next /ai/models call (or a per-row Test) picks them up.
export async function probePreferredEager(models, budgetMs = 4000) {
  const done = {};
  const toProbe = models.filter(m => !getCachedProbe(m));
  if (!toProbe.length) return done;
  const run = runProbes(toProbe, done);
  await Promise.race([run, new Promise(r => setTimeout(r, budgetMs))]);
  return done;
}

// Generate a reply following the user's custom instructions.
// history: [{fromMe, text, time?, name?}] — last messages of the chat, oldest first.
// v5.6 long memory: the last 30 messages are passed verbatim (newest last,
// with dates) so the AI remembers what was discussed 2 days ago. Never send
// the whole history — capped at 30 messages.
// opts.previousReply: if Gemini returns the exact same text as its previous
// reply to this chat, regenerate once with a "say it differently" nudge.
export async function generateReply(model, instructions, history, incomingText, opts = {}) {
  if (!geminiConfigured()) throw new Error('Gemini API key is not set — paste it in the AI Chatbot card or set GEMINI_API_KEY on the server.');
  const id = modelId(model);
  const buildContents = (extraNudge) => {
    const contents = (history || [])
      .filter(h => h.text)
      .slice(-30)
      .map(h => {
        const when = h.time ? new Date(h.time).toISOString().slice(0, 16).replace('T', ' ') : '';
        const who = h.fromMe ? 'You' : (h.name || 'Customer');
        return { role: h.fromMe ? 'model' : 'user', parts: [{ text: (when ? `[${when}] ` : '') + who + ': ' + h.text.slice(0, 1000) }] };
      });
    contents.push({ role: 'user', parts: [{ text: String(incomingText || '').slice(0, 2000) + (extraNudge || '') }] });
    return contents;
  };
  const callOnce = async (extraNudge) => {
    const body = { contents: buildContents(extraNudge) };
    if (instructions && instructions.trim()) {
      body.systemInstruction = { parts: [{ text: instructions.trim().slice(0, 8000) }] };
    }
    const j = await fetchJson(
      `${BASE}/models/${encodeURIComponent(id)}:generateContent?key=${encodeURIComponent(key())}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      30000
    );
    const text = j?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim() || '';
    if (!text) throw new Error('Gemini returned an empty reply.');
    return text;
  };
  let reply = await callOnce('');
  // Humaniser: never send the exact same reply twice in a row to one chat.
  const prev = String(opts.previousReply || '').trim();
  if (prev && reply.trim() === prev) {
    reply = await callOnce('\n(Say the same thing in completely different words — do not repeat the previous reply.)');
  }
  return reply;
}
