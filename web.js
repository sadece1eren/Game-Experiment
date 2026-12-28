/* Berkhan: The Game: the web side of the server: the public game, and the studio behind the master key.
   Copyright © 2026 sadece1eren, Bruh Studios. All Rights Reserved.
   This source code is proprietary and confidential. Unauthorized copying, modification, distribution, or use of this
   software, via any medium, is strictly prohibited without prior written permission from the copyright holder.

   PUBLIC (anyone)
     /                        the protected build (dist/public): minified, obfuscated, no source maps
     /game.<hash>.js          its script (cached for a year: the name changes when the code does)
   STUDIO (members only: every request is checked here, on the server)
     GET  /studio/login       a plain form; nothing about the key is ever in the page or its scripts
     POST /studio/login       checks the key against the scrypt hashes in STUDIO_KEYS, then sets a session cookie
     POST /studio/logout
     GET  /studio/            the dashboard
     GET  /studio/play/       the readable development build, with the developer panel (F8)
     GET  /studio/src/<file>  the original source files, as text
     GET  /studio/api/files   the source files as JSON (name, size, sha256)
     GET  /studio/api/source/<file>   one source file, raw: for scripts and AI coding assistants, with
                                      "Authorization: Bearer <key>" instead of a cookie
   Anyone without a valid session gets a 404 for every studio path except the login page: the studio does not
   admit it exists. Wrong keys are rate-limited per address. The key itself is never stored: only its scrypt hash,
   in the STUDIO_KEYS environment variable (see tools/studio-key.js and STUDIO.md).

   Update 26
     - the game goes out packed (brotli or gzip): 34 MB of script become about 23, and a browser that has the page already is
       told so (304) instead of getting it again
     - a download that is broken off no longer leaves the file open for ever; HEAD requests don't read it at all
     - addresses that cannot be read, and files that fail halfway, are answered instead of left hanging
     - on Render the visitor's own address is used for the rate limit (before, everybody could look like one address)
     - somebody guessing keys can no longer lock out the people who really have one */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'dist', 'public');
const STUDIO_DIR = path.join(ROOT, 'dist', 'studio');
// the original source the studio may hand out: these files and folders only, nothing else in the repo
const SOURCE_FILES = ['src', 'tools', 'server.js', 'web.js', 'package.json', 'STUDIO.md', 'CHANGES.md', 'README.md'];
const SESSION_HOURS = 8;
const COOKIE = 'bk_studio';

/* ---------- keys ----------
   STUDIO_KEYS = "name:salt:hash,name:salt:hash"   (salt and hash in base64url; hash = scrypt(key, salt, 64))
   The entry named "master" is the master key; give each team member their own entry so one can be revoked
   without changing everyone's. STUDIO_MASTER_KEY_HASH ("salt:hash") is accepted as a shorthand for the master. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
function loadKeys() {
  const out = [];
  for (const e of String(process.env.STUDIO_KEYS || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [name, salt, hash] = e.split(':');
    if (name && salt && hash) out.push({ name, salt: Buffer.from(salt, 'base64url'), hash: Buffer.from(hash, 'base64url') });
  }
  if (process.env.STUDIO_MASTER_KEY_HASH) { const [salt, hash] = process.env.STUDIO_MASTER_KEY_HASH.split(':'); if (salt && hash) out.push({ name: 'master', salt: Buffer.from(salt, 'base64url'), hash: Buffer.from(hash, 'base64url') }); }
  return out.filter(k => k.hash.length === 64 && k.salt.length >= 16);
}
const scrypt = (key, salt) => new Promise((res, rej) => crypto.scrypt(key, salt, 64, SCRYPT, (e, d) => (e ? rej(e) : res(d))));
// at most a few key checks at once (each one deliberately costs ~50 ms of CPU): the others wait their turn, and when there
// are too many of them they are told that it is busy, which is not the same as a wrong key
const BUSY = Symbol('busy');
let checking = 0; const waiting = [];
async function tryKey(key) {
  if (typeof key !== 'string' || key.length < 16 || key.length > 200) return null;
  if (checking >= 2) { if (waiting.length >= 20) return BUSY; await new Promise(ok => waiting.push(ok)); }
  checking++;
  try { return await checkKeyNow(key); } finally { checking--; const next = waiting.shift(); if (next) next(); }
}
async function checkKey(key) { const m = await tryKey(key); return m === BUSY ? null : m; }
async function checkKeyNow(key) {
  let found = null;
  for (const k of loadKeys()) { // every entry is checked, match or not, so the time taken says nothing
    const d = await scrypt(key, k.salt);
    if (crypto.timingSafeEqual(d, k.hash) && !found) found = k.name;
  }
  return found;
}

/* ---------- sessions and rate limits (in memory: a restart signs everyone out, which is fine) ---------- */
const sessions = new Map();            // id -> { member, expires }
const bearerCache = new Map();         // sha256(key) -> { member, expires }
const failures = new Map();            // ip -> { n, until, first }
const known = new Map();               // ip -> until when: somebody with a real key signed in from there
// Whose address is it? On Render every visitor comes through Cloudflare, which writes the real one into CF-Connecting-IP
// and throws away whatever the visitor typed there; the last address in X-Forwarded-For can be one of Render's own
// machines, the same for everybody. Behind another proxy (TRUST_PROXY=1) it is the LAST one the proxy appended:
// the first is whatever the client typed, so trusting it would let anyone dodge the rate limit.
function ipOf(req) {
  if (process.env.RENDER && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).trim().slice(0, 64);
  if (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) { const parts = String(req.headers['x-forwarded-for']).split(',').map(s => s.trim()).filter(Boolean); if (parts.length) return parts[parts.length - 1]; }
  return String(req.socket.remoteAddress || '');
}
// and a ceiling for everyone together, for guessing spread over many addresses
const globalFails = { n: 0, first: Date.now() };
function globallyLimited() { if (Date.now() - globalFails.first > 15 * 60e3) { globalFails.n = 0; globalFails.first = Date.now(); } return globalFails.n >= 60; }
function limited(ip) { const f = failures.get(ip); return !!(f && f.until > Date.now()) || (globallyLimited() && !((known.get(ip) || 0) > Date.now())); } // (the ceiling is for strangers: the team is not locked out by somebody else's guessing)
function noteFailure(ip) {
  globalFails.n++;
  const now = Date.now(), f = failures.get(ip) || { n: 0, first: now, until: 0 };
  if (now - f.first > 15 * 60e3) { f.n = 0; f.first = now; }
  f.n++; if (f.n >= 5) f.until = now + Math.min(60 * 60e3, 60e3 * 2 ** (f.n - 5)); // 1 min, 2, 4 ... up to an hour
  if (failures.size > 20000) failures.clear(); // (somebody with that many addresses is held by the ceiling above)
  failures.set(ip, f);
}
setInterval(() => { const now = Date.now();
  for (const [k, s] of sessions) if (s.expires < now) sessions.delete(k);
  for (const [k, s] of bearerCache) if (s.expires < now) bearerCache.delete(k);
  for (const [k, t] of known) if (t < now) known.delete(k);
  for (const [k, f] of failures) if (f.until < now && now - f.first > 60 * 60e3) failures.delete(k);
}, 60e3).unref();
function memberStillValid(name) { return loadKeys().some(k => k.name === name); } // a revoked key ends its sessions
function cookieOf(req, name) { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([A-Za-z0-9_-]{20,})')); return m ? m[1] : null; }
async function whoIs(req) {
  const sid = cookieOf(req, COOKIE);
  if (sid) { const s = sessions.get(sid); if (s && s.expires > Date.now() && memberStillValid(s.member)) return s.member; }
  const auth = String(req.headers.authorization || ''), m = auth.match(/^Bearer\s+(\S{16,200})$/);
  if (m) {
    const ip = ipOf(req); if (limited(ip)) return null;
    const h = crypto.createHash('sha256').update(m[1]).digest('hex'), c = bearerCache.get(h);
    if (c && c.expires > Date.now() && memberStillValid(c.member)) return c.member;
    const member = await tryKey(m[1]); if (member === BUSY) return null;
    if (member) { known.set(ip, Date.now() + 30 * 864e5); bearerCache.set(h, { member, expires: Date.now() + 10 * 60e3 }); return member; }
    noteFailure(ip);
  }
  return null;
}

/* ---------- responses ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.css': 'text/css; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
function secure(res, extra = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
}
function studioHeaders(res, csp = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'") {
  secure(res, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': csp });
}
function send(res, code, body, type = 'text/plain; charset=utf-8') { // (Node leaves the text itself out when only the head was asked for)
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }); res.end(body); }
function notFound(res) { studioHeaders(res); send(res, 404, 'Not found'); }
// a file from inside `dir` only: no way out of it with .. or encoded slashes, no hidden files
function safeJoin(dir, rel) {
  let r; try { r = decodeURIComponent(rel); } catch (e) { return null; }
  if (r.includes('\0') || r.split(/[\\/]/).some(p => p.startsWith('.'))) return null;
  const full = path.resolve(dir, '.' + path.sep + r);
  return full === dir || full.startsWith(dir + path.sep) ? full : null;
}
/* ---------- packed copies ----------
   The game's script is tens of megabytes of text. Packing it for every visitor would keep a small server busy for seconds,
   so it is done once, off to the side, and the packed copy is what goes out from then on. A build may also put its own
   next to the file (game.<hash>.js.br / .gz); then that one is used. Until the copy is ready the file goes out as it is. */
const PACK_DIR = path.join(os.tmpdir(), 'berkhan-packed-' + process.pid);
const PACKABLE = new Set(['.js', '.html', '.css', '.json', '.md']);
const packs = new Map(); // file + size + time + kind -> { path, size } | null while it is being made
let packing = Promise.resolve();
const statOf = f => { try { const st = fs.statSync(f); return st.isFile() ? st : null; } catch (e) { return null; } };
function packed(file, st, kind) {
  if (st.size < 1400 || !PACKABLE.has(path.extname(file))) return null;
  const own = statOf(file + '.' + kind); if (own && own.mtimeMs >= st.mtimeMs) return { path: file + '.' + kind, size: own.size };
  const key = `${file}|${st.size}|${st.mtimeMs}|${kind}`; if (packs.has(key)) return packs.get(key);
  packs.set(key, null);
  packing = packing.then(() => new Promise(ok => { // (one after the other)
    const out = path.join(PACK_DIR, crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) + '.' + kind);
    try { fs.mkdirSync(PACK_DIR, { recursive: true }); } catch (e) { return ok(); }
    const z = kind === 'br' ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: st.size } }) : zlib.createGzip({ level: 6 });
    pipeline(fs.createReadStream(file), z, fs.createWriteStream(out), e => { const s2 = e ? null : statOf(out); if (s2) packs.set(key, { path: out, size: s2.size }); else console.error('[pack]', path.basename(file), e && e.message); ok(); });
  }));
  return null;
}
process.on('exit', () => { try { fs.rmSync(PACK_DIR, { recursive: true, force: true }); } catch (e) { /* the system clears it away */ } });
// have the public game ready before the first visitor asks
setTimeout(() => { let L = []; try { L = fs.readdirSync(PUBLIC_DIR); } catch (e) { return; } for (const f of L) { const full = path.join(PUBLIC_DIR, f), st = statOf(full); if (st) { packed(full, st, 'br'); packed(full, st, 'gz'); } } }, 1500).unref();

function serveFile(req, res, file, { cache = 'no-cache', type } = {}) {
  const st = statOf(file); if (!st) return false;
  const accepts = String(req.headers['accept-encoding'] || ''), kind = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gz' : '';
  const small = cache !== 'no-store' || st.size > 1e6 ? (kind && packed(file, st, kind)) : null;
  const tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}${small ? '-' + kind : ''}"`;
  const head = { 'Content-Type': type || TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache, Vary: 'Accept-Encoding' };
  if (cache !== 'no-store') {
    head.ETag = tag;
    if (String(req.headers['if-none-match'] || '').split(',').some(t => t.trim().replace(/^W\//, '') === tag)) { res.writeHead(304, head); res.end(); return true; }
  }
  head['Content-Length'] = small ? small.size : st.size; if (small) head['Content-Encoding'] = kind === 'gz' ? 'gzip' : 'br';
  if (req.method === 'HEAD') { res.writeHead(200, head); res.end(); return true; }
  const from = fs.createReadStream(small ? small.path : file);
  from.once('open', () => { res.writeHead(200, head); pipeline(from, res, () => {}); }); // (pipeline closes the file when the visitor goes away in the middle of it)
  from.once('error', e => { console.error('[file]', path.basename(file), e.message); if (!res.headersSent) { for (const k of ['ETag', 'Content-Encoding']) res.removeHeader(k); send(res, 500, 'Could not read that just now'); } else res.destroy(); });
  return true;
}
function readBody(req, limit = 2048) {
  return new Promise((resolve) => { const parts = []; let n = 0, over = false;
    req.on('data', c => { if (over) return; n += c.length; if (n > limit) { over = true; resolve(null); req.resume(); return; } parts.push(c); });
    req.on('end', () => { if (!over) resolve(Buffer.concat(parts).toString('utf8')); }); req.on('error', () => resolve(null)); req.on('close', () => resolve(null)); });
}
function sameOrigin(req) { // a form post must come from this site
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch (e) { return false; }
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- source listing ---------- */
const hashes = new Map(); // file -> { size, time, sha256 }: only what changed is read again (it was 30 MB of reading for every look at the page)
const hashOf = (full, st) => { const h = hashes.get(full); if (h && h.size === st.size && h.time === st.mtimeMs) return h.sha256; const sha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'); hashes.set(full, { size: st.size, time: st.mtimeMs, sha256 }); return sha256; };
function sourceList() {
  const out = [];
  const walk = (rel) => { const full = path.join(ROOT, rel); let st; try { st = fs.statSync(full); } catch (e) { return; }
    if (st.isDirectory()) { for (const f of fs.readdirSync(full).sort()) if (!f.startsWith('.')) walk(path.join(rel, f)); }
    else out.push({ file: rel.split(path.sep).join('/'), bytes: st.size, sha256: hashOf(full, st) }); };
  SOURCE_FILES.forEach(walk);
  return out;
}
function sourcePath(rel) { // only paths under the listed source files and folders
  const r = String(rel || '').replace(/^\/+/, '');
  if (!SOURCE_FILES.some(s => r === s || r.startsWith(s + '/'))) return null;
  return safeJoin(ROOT, r);
}

/* ---------- pages (no scripts at all: nothing for a key to leak into) ---------- */
const PAGE = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>:root{color-scheme:dark}body{margin:0;background:#0b0b0a;color:#e8e2d4;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:760px;margin:0 auto;padding:48px 20px}
h1{font:600 22px/1.2 Georgia,serif;letter-spacing:.02em;margin:0 0 6px}p.s{color:#9a9488;margin:0 0 28px}a{color:#e0b070}form{display:inline}
input{width:100%;box-sizing:border-box;background:#161512;border:1px solid #3a362e;color:#e8e2d4;border-radius:6px;padding:12px;font:15px monospace;margin:8px 0 14px}
button{background:#a8352a;color:#fff;border:0;border-radius:6px;padding:10px 18px;font:600 14px system-ui;cursor:pointer}button.q{background:#2a2824}
.card{background:#141310;border:1px solid #2a2824;border-radius:10px;padding:18px 20px;margin:0 0 16px}.err{color:#ff8a70}table{width:100%;border-collapse:collapse;font:13px monospace}td{padding:5px 6px;border-top:1px solid #23211d}td.n{text-align:right;color:#9a9488}
.legal{color:#6f695e;font-size:12px;margin-top:40px}</style></head><body><main>${body}<p class="legal">Copyright © 2026 sadece1eren, Bruh Studios. All Rights Reserved.</p></main></body></html>`;
function loginPage(msg) {
  return PAGE('Studio sign in', `<h1>Bruh Studios · Studio</h1><p class="s">Berkhan: The Game: development access for the team.</p>
<div class="card"><form method="post" action="/studio/login" autocomplete="off"><label for="k">Studio key</label>
<input id="k" name="key" type="password" required minlength="16" maxlength="200" autofocus spellcheck="false">
<button type="submit">Sign in</button></form>${msg ? `<p class="err">${esc(msg)}</p>` : ''}</div>`);
}
function dashboard(member) {
  let info = {}; try { info = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'build-info.json'), 'utf8')); } catch (e) { }
  const files = sourceList();
  return PAGE('Studio', `<h1>Studio</h1><p class="s">Signed in as <b>${esc(member)}</b>. <form method="post" action="/studio/logout"><button class="q" type="submit">Sign out</button></form></p>
<div class="card"><b>Play the development build</b><br>The readable game with the developer panel (press <b>F8</b>).<br><br><a href="/studio/play/">Open the studio build →</a></div>
<div class="card"><b>Build</b><br><table>
<tr><td>Built</td><td>${esc(info.built || 'not built yet: run npm run build')}</td></tr><tr><td>Commit</td><td>${esc(info.commit || '-')}</td></tr>
<tr><td>Public script</td><td>${esc(info.public ? info.public.script + ' (' + Math.round(info.public.bytes / 1024) + ' KB)' : '-')}</td></tr>
<tr><td>Source sha256</td><td>${esc(info.source ? info.source.sha256.slice(0, 16) + '…' : '-')}</td></tr></table></div>
<div class="card"><b>Original source</b> (read-only here: edit in the repository)<table>${files.map(f => `<tr><td><a href="/studio/src/${esc(f.file)}">${esc(f.file)}</a></td><td class="n">${Math.round(f.bytes / 1024)} KB</td></tr>`).join('')}</table>
<p class="s" style="margin:14px 0 0">For scripts and AI coding assistants: <code>GET /studio/api/files</code> and <code>GET /studio/api/source/&lt;file&gt;</code> with the header <code>Authorization: Bearer &lt;your key&gt;</code>.</p></div>`);
}

/* ---------- the router: returns true if it answered ---------- */
function handle(req, res) {
  let p; try { p = new URL(req.url, 'http://x').pathname; } catch (e) { secure(res); send(res, 400, 'Bad request'); return true; } // ("//" is not an address)
  if (p === '/studio' || p.startsWith('/studio/')) { studio(req, res, p).catch(e => { console.error('studio error', e); if (!res.headersSent) notFound(res); else res.destroy(); }); return true; }
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  // the public game: dist/public only
  if (p === '/' || p === '/index.html') { secure(res); if (serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'), { cache: 'no-cache' })) return true; return false; }
  if (/^\/game\.[0-9a-f]{12}\.js$/.test(p) || p === '/logo_berkhan.jpg') { secure(res); const f = safeJoin(PUBLIC_DIR, p.slice(1)); if (f && serveFile(req, res, f, { cache: 'public, max-age=31536000, immutable' })) return true; }
  return false;
}
async function studio(req, res, p) {
  const ip = ipOf(req);
  if (p === '/studio/login') {
    if (req.method === 'GET') { studioHeaders(res); return send(res, 200, loginPage(), 'text/html; charset=utf-8'); }
    if (req.method !== 'POST' || !sameOrigin(req)) return notFound(res);
    studioHeaders(res);
    if (limited(ip)) return send(res, 429, loginPage('Too many wrong keys from here. Try again later.'), 'text/html; charset=utf-8');
    const body = await readBody(req); const key = body ? new URLSearchParams(body).get('key') : null;
    const member = key ? await tryKey(key.trim()) : null;
    if (member === BUSY) { res.setHeader('Retry-After', '5'); return send(res, 503, loginPage('Busy just now. Try again in a few seconds.'), 'text/html; charset=utf-8'); }
    if (!member) { noteFailure(ip); console.log(`[studio] failed sign-in from ${ip}`); return send(res, 401, loginPage('That key is not valid.'), 'text/html; charset=utf-8'); }
    const sid = crypto.randomBytes(32).toString('base64url');
    sessions.set(sid, { member, expires: Date.now() + SESSION_HOURS * 3600e3 });
    failures.delete(ip); known.set(ip, Date.now() + 30 * 864e5);
    console.log(`[studio] ${member} signed in from ${ip}`);
    const insecure = process.env.STUDIO_INSECURE_COOKIE === '1'; // only for plain-http testing on your own machine
    res.writeHead(303, { 'Set-Cookie': `${COOKIE}=${sid}; Path=/studio; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${insecure ? '' : '; Secure'}`, Location: '/studio/' });
    return res.end();
  }
  const member = await whoIs(req);
  if (!member) return notFound(res);                     // the studio does not exist for anyone else
  if (p === '/studio/logout') {
    if (req.method !== 'POST' || !sameOrigin(req)) return notFound(res);
    const sid = cookieOf(req, COOKIE); if (sid) sessions.delete(sid);
    studioHeaders(res); res.writeHead(303, { 'Set-Cookie': `${COOKIE}=; Path=/studio; HttpOnly; SameSite=Strict; Max-Age=0`, Location: '/studio/login' }); return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  if (p === '/studio' || p === '/studio/') { studioHeaders(res); return send(res, 200, dashboard(member), 'text/html; charset=utf-8'); }
  if (p === '/studio/play' ) { res.writeHead(301, { Location: '/studio/play/' }); return res.end(); }
  if (p.startsWith('/studio/play/')) {
    const rel = p.slice('/studio/play/'.length) || 'index.html', f = safeJoin(STUDIO_DIR, rel);
    secure(res, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY' });
    if (f && serveFile(req, res, f, { cache: 'no-store' })) return; return notFound(res);
  }
  if (p.startsWith('/studio/src/') || p.startsWith('/studio/api/source/')) {
    const rel = p.startsWith('/studio/src/') ? p.slice('/studio/src/'.length) : p.slice('/studio/api/source/'.length);
    const f = sourcePath(rel); studioHeaders(res);
    // always as plain text: a source file is never run or rendered from here
    if (f && serveFile(req, res, f, { cache: 'no-store', type: 'text/plain; charset=utf-8' })) return; return notFound(res);
  }
  if (p === '/studio/api/files') { studioHeaders(res); return send(res, 200, JSON.stringify({ member, files: sourceList() }, null, 1), 'application/json; charset=utf-8'); }
  if (p === '/studio/api/whoami') { studioHeaders(res); return send(res, 200, JSON.stringify({ member }), 'application/json; charset=utf-8'); }
  return notFound(res);
}

module.exports = { handle, checkKey, loadKeys, scrypt, SCRYPT, ipOf };
