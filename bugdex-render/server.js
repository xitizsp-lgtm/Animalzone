// BugDex server: serves the game and forwards identification/market requests to an AI service.
// Pick the service with PROVIDER (claude, openai or gemini). If PROVIDER is not set, it uses the first key it finds:
//   ANTHROPIC_API_KEY (Claude), then AI_API_KEY (Groq/OpenRouter/Mistral style), then GEMINI_API_KEY (Google).
// Keys stay here on the server (environment variables), never in the page.
const express = require('express');
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '8mb' }));
app.use(express.static('public'));

const CLAUDE_KEY = process.env.ANTHROPIC_API_KEY;
const CLAUDE_MODEL = process.env.MODEL || 'claude-haiku-5-5'; // cheapest. Use claude-sonnet-5-5 for better accuracy.
const CLAUDE_BASE = (process.env.CLAUDE_BASE || 'https://api.anthropic.com').replace(/\/$/, '');
const AI_KEY = process.env.AI_API_KEY;
const AI_BASE = (process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
const AI_MODEL = process.env.AI_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const DAILY_LIMIT = +process.env.DAILY_LIMIT || 20; // requests per visitor (IP) per day

const PROVIDER = (process.env.PROVIDER || (CLAUDE_KEY ? 'claude' : AI_KEY ? 'openai' : GEMINI_KEY ? 'gemini' : '')).toLowerCase();
const KEYS = { claude: CLAUDE_KEY, openai: AI_KEY, gemini: GEMINI_KEY };
const MODELS = { claude: CLAUDE_MODEL, openai: AI_MODEL, gemini: GEMINI_MODEL };

// Work out the real picture type from the first bytes, so the AI service never gets a wrong label.
const mime = d =>
  d.startsWith('iVBOR') ? 'image/png' : d.startsWith('R0lGOD') ? 'image/gif' : d.startsWith('UklGR') ? 'image/webp' : 'image/jpeg';
const suffix = '\n\nReply with the JSON object only.';
const fail = (msg, status) => Object.assign(new Error(String(msg).slice(0, 200)), { status });

async function askClaude(input, images) {
  const content = [
    ...images.map(d => ({ type: 'image', source: { type: 'base64', media_type: mime(d), data: d } })),
    { type: 'text', text: input + suffix },
  ];
  const r = await fetch(CLAUDE_BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 1500, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail((j.error && j.error.message) || 'Claude error ' + r.status, r.status === 429 ? 429 : 502);
  return (j.content || []).map(c => c.text || '').join('');
}

async function askOpenAI(input, images) {
  const text = input + suffix;
  const content = images.length
    ? [...images.map(d => ({ type: 'image_url', image_url: { url: `data:${mime(d)};base64,` + d } })), { type: 'text', text }]
    : text;
  const r = await fetch(AI_BASE + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + AI_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ model: AI_MODEL, messages: [{ role: 'user', content }], temperature: 0.2, max_tokens: 1500 }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail((j.error && (j.error.message || j.error)) || 'AI error ' + r.status, r.status === 429 ? 429 : 502);
  return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
}

async function askGemini(input, images) {
  const parts = [
    ...images.map(d => ({ inline_data: { mime_type: mime(d), data: d } })),
    { text: input + suffix },
  ];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': GEMINI_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 2000 },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail((j.error && j.error.message) || 'Gemini error ' + r.status, r.status === 429 ? 429 : 502);
  const c = j.candidates && j.candidates[0];
  return ((c && c.content && c.content.parts) || []).map(p => p.text || '').join('');
}

const ASK = { claude: askClaude, openai: askOpenAI, gemini: askGemini };
const hits = new Map();
setInterval(() => hits.clear(), 24 * 60 * 60 * 1000);

async function run(req, res, input, images) {
  if (!PROVIDER || !ASK[PROVIDER] || !KEYS[PROVIDER])
    return res.status(500).json({ error: 'Server has no API key set (ANTHROPIC_API_KEY, AI_API_KEY or GEMINI_API_KEY)' });
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > DAILY_LIMIT) return res.status(429).json({ error: 'Daily limit reached, try again tomorrow' });
  try {
    const text = await ASK[PROVIDER](input, images);
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw fail('The AI did not return a result, try again', 502);
    res.json(JSON.parse(m[0]));
  } catch (e) {
    console.error(PROVIDER, e.message);
    res.status(e.status || 502).json({ error: String(e.message).slice(0, 200) });
  }
}

// Used by the game for scans and market searches.
app.post('/api/sample', (req, res) => {
  const { input, images = [] } = req.body || {};
  if (typeof input !== 'string' || input.length > 8000 || !Array.isArray(images) || images.length > 2 || images.some(d => typeof d !== 'string'))
    return res.status(400).json({ error: 'Bad request' });
  run(req, res, input, images);
});

// Open these two addresses in a browser to check your setup (replace with your own site address):
//   /api/status  shows which service and model are in use (never shows keys)
//   /api/test    makes one tiny request to prove the key works (uses almost no credit)
app.get('/api/status', (req, res) => res.json({ provider: PROVIDER || null, model: MODELS[PROVIDER] || null, keySet: !!KEYS[PROVIDER], dailyLimit: DAILY_LIMIT }));
app.get('/api/test', (req, res) => run(req, res, 'Reply with exactly this JSON: {"ok":true}', []));

app.listen(process.env.PORT || 3000, () => console.log('BugDex running, provider:', PROVIDER || 'none'));