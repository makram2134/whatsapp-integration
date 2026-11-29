// Gemini (Google AI Studio) integration.
// The API key is read ONLY from the environment variable GEMINI_API_KEY.
// It is never stored in a file, never committed, never logged.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const geminiConfigured = () => !!process.env.GEMINI_API_KEY;

const key = () => process.env.GEMINI_API_KEY || '';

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
  if (!geminiConfigured()) throw new Error('GEMINI_API_KEY is not set on the server.');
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
  if (!geminiConfigured()) throw new Error('GEMINI_API_KEY is not set on the server.');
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
