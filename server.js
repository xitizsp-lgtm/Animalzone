// BugDex server (no web framework needed).
// 1) Serves the game from /public.
// 2) Forwards scans and market searches to an AI service (Claude, Groq/OpenAI-style, or Gemini).
// 3) Accounts, saved progress, friends and live multiplayer, so the game works for everyone on your site.
// Storage: set DATABASE_URL (a free Neon or Supabase Postgres address) so accounts survive restarts.
// Without it the server keeps everything in memory and forgets it whenever Render restarts.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
let Pool = null; try { Pool = require('pg').Pool; } catch (e) {}

const PORT = process.env.PORT || 3000, PUB = path.join(__dirname, 'public');
const CLAUDE_KEY = process.env.ANTHROPIC_API_KEY;
const CLAUDE_MODEL = process.env.MODEL || 'claude-haiku-5-5';
const CLAUDE_BASE = (process.env.CLAUDE_BASE || 'https://api.anthropic.com').replace(/\/$/, '');
const AI_KEY = process.env.AI_API_KEY;
const AI_BASE = (process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
const AI_MODEL = process.env.AI_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const DAILY_LIMIT = +process.env.DAILY_LIMIT || 20;
const PROVIDER = (process.env.PROVIDER || (CLAUDE_KEY ? 'claude' : AI_KEY ? 'openai' : GEMINI_KEY ? 'gemini' : '')).toLowerCase();
const KEYS = { claude: CLAUDE_KEY, openai: AI_KEY, gemini: GEMINI_KEY };
const MODELS = { claude: CLAUDE_MODEL, openai: AI_MODEL, gemini: GEMINI_MODEL };

const E = (status, msg) => Object.assign(new Error(msg), { status });
const mime = d => d.startsWith('iVBOR') ? 'image/png' : d.startsWith('R0lGOD') ? 'image/gif' : d.startsWith('UklGR') ? 'image/webp' : 'image/jpeg';
const suffix = '\n\nReply with the JSON object only.';

// ---------------- AI services ----------------
async function askClaude(input, images) {
  const content = [...images.map(d => ({ type: 'image', source: { type: 'base64', media_type: mime(d), data: d } })), { type: 'text', text: input + suffix }];
  const r = await fetch(CLAUDE_BASE + '/v1/messages', { method: 'POST', headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 1500, messages: [{ role: 'user', content }] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw E(r.status === 429 ? 429 : 502, (j.error && j.error.message) || 'Claude error ' + r.status);
  return (j.content || []).map(c => c.text || '').join('');
}
async function askOpenAI(input, images) {
  const text = input + suffix;
  const content = images.length ? [...images.map(d => ({ type: 'image_url', image_url: { url: `data:${mime(d)};base64,` + d } })), { type: 'text', text }] : text;
  const r = await fetch(AI_BASE + '/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + AI_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model: AI_MODEL, messages: [{ role: 'user', content }], temperature: 0.2, max_tokens: 1500 }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw E(r.status === 429 ? 429 : 502, String((j.error && (j.error.message || j.error)) || 'AI error ' + r.status));
  return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
}
async function askGemini(input, images) {
  const parts = [...images.map(d => ({ inline_data: { mime_type: mime(d), data: d } })), { text: input + suffix }];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': GEMINI_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 2000 } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw E(r.status === 429 ? 429 : 502, (j.error && j.error.message) || 'Gemini error ' + r.status);
  const c = j.candidates && j.candidates[0];
  return ((c && c.content && c.content.parts) || []).map(p => p.text || '').join('');
}
const ASK = { claude: askClaude, openai: askOpenAI, gemini: askGemini };
const hits = new Map(), authHits = new Map();
setInterval(() => hits.clear(), 864e5); setInterval(() => authHits.clear(), 6e4);
// Repeated text-only questions (market searches, fruit checks) are answered from a saved copy, so they cost nothing the second time.
async function runAI(ip, input, images, nocache) {
  if (!PROVIDER || !ASK[PROVIDER] || !KEYS[PROVIDER]) throw E(500, 'Server has no API key set (ANTHROPIC_API_KEY, AI_API_KEY or GEMINI_API_KEY)');
  const ck = !images.length && !nocache ? 'cache/' + crypto.createHash('sha1').update(PROVIDER + '|' + MODELS[PROVIDER] + '|' + input).digest('hex') : null;
  if (ck) { try { const c = await store.get(ck); if (c) return c; } catch (e) {} }
  const n = (hits.get(ip) || 0) + 1; hits.set(ip, n);
  if (n > DAILY_LIMIT) throw E(429, 'Daily limit reached, try again tomorrow');
  const text = await ASK[PROVIDER](input, images);
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw E(502, 'The AI did not return a result, try again');
  const out = JSON.parse(m[0]);
  if (ck) { try { await store.set(ck, out); } catch (e) {} }
  return out;
}

// ---------------- storage ----------------
function memStore() {
  const m = new Map();
  return { persistent: false, get: async p => m.has(p) ? JSON.parse(m.get(p)) : null, set: async (p, d) => { m.set(p, JSON.stringify(d)); }, del: async p => { m.delete(p); }, list: async pre => [...m].filter(([k]) => k.startsWith(pre)).map(([k, v]) => [k, JSON.parse(v)]) };
}
function pgStore(url) {
  const pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
  const ready = pool.query('create table if not exists docs(path text primary key, data jsonb not null, updated timestamptz default now())');
  return {
    persistent: true,
    get: async p => { await ready; const r = await pool.query('select data from docs where path=$1', [p]); return r.rows[0] ? r.rows[0].data : null; },
    set: async (p, d) => { await ready; await pool.query('insert into docs(path,data) values($1,$2::jsonb) on conflict(path) do update set data=$2::jsonb, updated=now()', [p, JSON.stringify(d)]); },
    del: async p => { await ready; await pool.query('delete from docs where path=$1', [p]); },
    list: async pre => { await ready; const r = await pool.query('select path,data from docs where path like $1', [pre.replace(/[%_\\]/g, '\\$&') + '%']); return r.rows.map(x => [x.path, x.data]); },
  };
}
const store = process.env.DATABASE_URL && Pool ? pgStore(process.env.DATABASE_URL) : memStore();

// ---------------- accounts ----------------
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sign = o => { const b = Buffer.from(JSON.stringify(o)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', SECRET).update(b).digest('base64url'); };
const verify = t => { try { const [b, s] = String(t).split('.'); const ok = crypto.createHmac('sha256', SECRET).update(b).digest('base64url'); if (!s || s.length !== ok.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(ok))) return null; const o = JSON.parse(Buffer.from(b, 'base64url')); return o.exp > Date.now() ? o : null; } catch (e) { return null; } };
const hashPw = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
const NAME = /^[\w.-]{3,20}$/;
const token = id => sign({ id, exp: Date.now() + 30 * 864e5 });
async function signup(name, pw) {
  if (!NAME.test(name || '')) throw E(400, 'Use 3 to 20 letters, numbers, dots, dashes or underscores.');
  if (typeof pw !== 'string' || pw.length < 6 || pw.length > 100) throw E(400, 'The password needs at least 6 characters.');
  const lower = name.toLowerCase();
  if (await store.get('auth/' + lower)) throw E(409, 'That name is taken.');
  const id = crypto.randomBytes(6).toString('hex'), salt = crypto.randomBytes(16).toString('hex');
  await store.set('auth/' + lower, { id, name, salt, hash: await hashPw(pw, salt) });
  await store.set('players/' + id, { name, nameLower: lower });
  return { token: token(id), id, name };
}
async function login(name, pw) {
  const rec = await store.get('auth/' + String(name || '').toLowerCase());
  if (!rec || typeof pw !== 'string') throw E(401, 'Wrong username or password.');
  const h = await hashPw(pw, rec.salt);
  if (h.length !== rec.hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.hash))) throw E(401, 'Wrong username or password.');
  return { token: token(rec.id), id: rec.id, name: rec.name };
}

// ---------------- document rules ----------------
const canRead = (me, p) => /^players\/\w+$/.test(p) || p.startsWith('data/users/' + me + '/') || p === 'invites/' + me;
async function writeDoc(me, p, data) {
  if (JSON.stringify(data).length > 400000) throw E(413, 'Too large');
  if (p === 'players/' + me) {
    const name = data && data.name;
    if (!NAME.test(name || '')) throw E(400, 'Bad name');
    const cur = await store.get('players/' + me), lower = name.toLowerCase();
    if (!cur || cur.nameLower !== lower) {
      if (await store.get('auth/' + lower)) throw E(409, 'That name is taken.');
      const old = await store.get('auth/' + (cur ? cur.nameLower : ''));
      if (old) { await store.set('auth/' + lower, { ...old, name }); await store.del('auth/' + cur.nameLower); }
    }
    return store.set(p, { name, nameLower: lower });
  }
  if (p.startsWith('data/users/' + me + '/')) return store.set(p, data);
  if (/^invites\/\w+$/.test(p)) { if (!data || data.from !== me) throw E(403, 'Not allowed'); return store.set(p, data); }
  throw E(403, 'Not allowed');
}
async function deleteDoc(me, p) {
  if (p.startsWith('data/users/' + me + '/')) return store.del(p);
  if (/^invites\/\w+$/.test(p)) { const cur = await store.get(p); if (p === 'invites/' + me || (cur && cur.from === me)) return store.del(p); }
  throw E(403, 'Not allowed');
}
async function queryPlayers(b) {
  if (b.collection !== 'players') throw E(403, 'Not allowed');
  let rows = (await store.list('players/')).map(([k, v]) => ({ id: k.slice(8), data: v }));
  for (const [f, op, v] of (b.where || [])) {
    if (f !== 'nameLower') throw E(400, 'Bad query');
    const s = String(v); rows = rows.filter(r => { const x = r.data.nameLower; return op === '==' ? x === s : op === '>=' ? x >= s : op === '<' ? x < s : op === '<=' ? x <= s : op === '>' ? x > s : false; });
  }
  rows.sort((a, c) => a.data.nameLower < c.data.nameLower ? -1 : 1);
  return rows.slice(0, Math.min(20, +b.limit || 20));
}

// ---------------- web server ----------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(b); };
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function readBody(req, max) {
  return new Promise((res, rej) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > max) { rej(E(413, 'Too large')); req.destroy(); return; } c.push(d); }); req.on('end', () => { try { res(c.length ? JSON.parse(Buffer.concat(c)) : {}); } catch (e) { rej(E(400, 'Bad JSON')); } }); req.on('error', rej); });
}
const rateAuth = ip => { const n = (authHits.get(ip) || 0) + 1; authHits.set(ip, n); if (n > 20) throw E(429, 'Too many tries, wait a minute.'); };
async function api(req, res, u) {
  const ip = ipOf(req), me = (verify((req.headers.authorization || '').replace(/^Bearer /, '')) || {}).id;
  const need = () => { if (!me) throw E(401, 'Please log in.'); };
  const p = u.pathname;
  if (p === '/api/status') {
    let database = store.persistent ? 'ok' : 'memory only (set DATABASE_URL, or accounts are lost when the server restarts)';
    if (store.persistent) { try { await store.get('ping'); } catch (e) { database = 'ERROR: ' + String(e.message).slice(0, 100); } }
    return send(res, 200, { provider: PROVIDER || null, model: MODELS[PROVIDER] || null, keySet: !!KEYS[PROVIDER], dailyLimit: DAILY_LIMIT, accounts: true, persistent: store.persistent, database, secretSet: !!process.env.SESSION_SECRET });
  }
  if (p === '/api/test') return send(res, 200, await runAI(ip, 'Reply with exactly this JSON: {"ok":true}', [], true));
  if (p === '/api/sample' && req.method === 'POST') {
    const b = await readBody(req, 9e6), { input, images = [] } = b;
    if (typeof input !== 'string' || input.length > 8000 || !Array.isArray(images) || images.length > 2 || images.some(d => typeof d !== 'string')) throw E(400, 'Bad request');
    return send(res, 200, await runAI(ip, input, images));
  }
  if (p === '/api/signup' && req.method === 'POST') { rateAuth(ip); const b = await readBody(req, 1e4); return send(res, 200, await signup(b.name, b.password)); }
  if (p === '/api/login' && req.method === 'POST') { rateAuth(ip); const b = await readBody(req, 1e4); return send(res, 200, await login(b.name, b.password)); }
  if (p === '/api/me') { need(); return send(res, 200, { id: me }); }
  if (p === '/api/doc') {
    need(); const dp = u.searchParams.get('path') || '';
    if (req.method === 'GET') { if (!canRead(me, dp)) throw E(403, 'Not allowed'); const d = await store.get(dp); if (d == null) throw E(404, 'Not found'); return send(res, 200, { data: d }); }
    if (req.method === 'PUT') { const b = await readBody(req, 5e5); await writeDoc(me, b.path || '', b.data); return send(res, 200, { ok: true }); }
    if (req.method === 'DELETE') { await deleteDoc(me, dp); return send(res, 200, { ok: true }); }
  }
  if (p === '/api/query' && req.method === 'POST') { need(); const b = await readBody(req, 1e4); return send(res, 200, { docs: await queryPlayers(b) }); }
  throw E(404, 'Not found');
}
function serveStatic(req, res, u) {
  let f = path.normalize(path.join(PUB, decodeURIComponent(u.pathname)));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  fs.readFile(f, (e, d) => { if (e) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); } res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' }); res.end(d); });
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try { if (u.pathname.startsWith('/api/')) await api(req, res, u); else serveStatic(req, res, u); }
  catch (e) { if (e.status !== 404 && e.status !== 401 && e.status !== 409) console.error(req.url, e.message); if (!res.headersSent) send(res, e.status || 500, { error: String(e.message).slice(0, 200) }); }
});

// ---------------- live rooms (minimal WebSocket relay) ----------------
const rooms = new Map();
function parseFrame(b) {
  if (b.length < 2) return null;
  const op = b[0] & 15, mask = !!(b[1] & 128); let len = b[1] & 127, off = 2;
  if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); off = 4; } else if (len === 127) { if (b.length < 10) return null; len = b.readUInt32BE(6); off = 10; }
  if (mask) off += 4;
  if (b.length < off + len) return null;
  let d = b.slice(off, off + len);
  if (mask) { const k = b.slice(off - 4, off); d = Buffer.from(d.map((x, i) => x ^ k[i % 4])); }
  return { op, data: d, len: off + len };
}
function frame(d, op) {
  const n = d.length;
  const h = n < 126 ? Buffer.from([128 | op, n]) : n < 65536 ? Buffer.from([128 | op, 126, n >> 8, n & 255]) : Buffer.from([128 | op, 127, 0, 0, 0, 0, n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  return Buffer.concat([h, d]);
}
server.on('upgrade', (req, sock) => {
  const u = new URL(req.url, 'http://x'), t = verify(u.searchParams.get('token')), room = String(u.searchParams.get('room') || '').slice(0, 40), key = req.headers['sec-websocket-key'];
  if (u.pathname !== '/ws' || !t || !room || !key) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return; }
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  const set = rooms.get(room) || rooms.set(room, new Set()).get(room);
  if (set.size >= 4) { sock.destroy(); return; }
  set.add(sock); let buf = Buffer.alloc(0);
  sock.on('data', d => {
    buf = Buffer.concat([buf, d]); let f;
    while ((f = parseFrame(buf))) {
      buf = buf.slice(f.len);
      if (f.op === 8) { sock.end(); return; }
      if (f.op === 9) { sock.write(frame(f.data, 10)); continue; }
      if (f.op === 1 && f.data.length < 2e5) { const out = frame(f.data, 1); for (const o of set) if (o !== sock) o.write(out); }
    }
    if (buf.length > 1e6) sock.destroy();
  });
  const gone = () => { set.delete(sock); if (!set.size) rooms.delete(room); };
  sock.on('close', gone); sock.on('error', gone);
});
setInterval(() => { for (const [k, s] of rooms) if (!s.size) rooms.delete(k); }, 6e4);

server.listen(PORT, () => console.log('BugDex running. AI:', PROVIDER || 'none', '| storage:', store.persistent ? 'database' : 'memory (set DATABASE_URL to keep accounts)'));
