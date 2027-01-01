/* Berkhan: The Game: multiplayer server
   Copyright © 2026 sadece1eren, Bruh Studios. All Rights Reserved.
   This source code is proprietary and confidential. Unauthorized copying, modification, distribution, or use of this software, via any medium, is strictly prohibited without prior written permission from the copyright holder. */
/* Berkhan: The Game — multiplayer server with rooms ("nights").
   Each night is its own world: its own players, story and car. Players can host a night (public, listed in the browser, or private, reachable only by its code), browse the public ones, or join by code.
   The host starts the night from the lobby; anyone joining later drops straight in. Games from before Update 51 still work.

   Update 51: nobody is believed any more.
     who         the server says who a message is from and who came first (that decides who runs the monsters). A name that is taken is taken, and nobody changes his in the middle of the night
     what        every kind of message has its own shape, size and pace (ACTS). What is not on the list is not passed on
     may he      only the one who runs the night hurts people, throws lightning and moves the monsters; nobody but the host can jump about in the story (it used to be written over the others' saved game)
     how much    per connection, per address, per night, per day. The day has a limit because a month of traffic has one: DAY_MB
     from where  only pages of the game may connect (ORIGINS)
     out         the host can send somebody away and shut the door; the others can do it together, the host included
   and it costs less: what has not changed is not said again, and voices travel as they are, not as text.

   Settings (Render > Environment), none of them needed:
     DAY_MB   how much may be sent in a day before the door is shut until tomorrow (1200; 0 = no limit)
     ORIGINS  further pages that may connect, with commas: https://example.com
     DEBUG=1  say more */
'use strict';
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const port = process.env.PORT || 8080;
const DEBUG = process.env.DEBUG === '1';
const V = 52;

/* ================= THE LIMITS ================= */
const MAX_PLAYERS = 4, MAX_ROOMS = 60, MAX_CONNS = 300;
const IP_CONNS = 12, IP_NEW = 40, IP_ROOMS = 4, IP_CREATE = 12, IP_WRONG = 12;   // one address: lines at once, new lines a minute, nights alive, nights opened in ten minutes, wrong codes a minute
const MAX_MSG = 24 * 1024;              // (the biggest thing a game has to say is a quarter of that)
const EMPTY_NIGHT_MS = 3 * 60e3;        // how long a night nobody is in stays reachable by its code
const LINE_BUSY = 96 * 1024, LINE_STUCK = 4 * 1024 * 1024;   // still waiting to go out: leave out what is said again in a moment; the line is dead
const IN_MSGS = [120, 500], IN_BYTES = [56 * 1024, 700 * 1024];   // one connection: messages and bytes a second, and how many may come at once
const ROOM_OUT = [110 * 1024, 90 * 1048576];   // one night, going out: bytes a second in the long run, and what it may use in one go (the trip is a lot of talk for four minutes)
const DAY = (process.env.DAY_MB === undefined || process.env.DAY_MB === '' ? 1200 : Math.max(0, +process.env.DAY_MB || 0)) * 1048576, DAY_IP = 0.6;
const ORIGINS = new Set(['https://sadece1eren.github.io', 'null', 'file://', ...String(process.env.ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean)]);
const SELF = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '').toLowerCase(); if (SELF) ORIGINS.add(SELF);
function originOk(o) { if (typeof o !== 'string' || o.length > 200) return false; o = o.toLowerCase(); return ORIGINS.has(o) || /^https:\/\/([a-z0-9-]+\.)*(itch\.zone|itch\.io|hwcdn\.net)$/.test(o) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(o); }

/* a bucket: so many a second, so many at once */
const bucket = (rate, size) => ({ rate, size, n: size, t: Date.now() });
function take(b, k = 1) { const t = Date.now(); b.n = Math.min(b.size, b.n + (t - b.t) * b.rate / 1000); b.t = t; if (b.n < k) return false; b.n -= k; return true; }

const rooms = new Map();   // code -> room
const conns = new Map();   // id -> connection
const addrs = new Map();   // address -> { lines, rooms, ... }
let nextId = 1, shuttingDown = false; const started = Date.now();
const sum = { in: 0, out: 0, day: 0, dayAt: today(), full: false, refused: 0, dropped: 0, closed: 0 };
function today() { return Math.floor(Date.now() / 864e5); }
function spend(n, a) { if (sum.dayAt !== today()) { sum.dayAt = today(); sum.day = 0; sum.full = false; addrs.forEach(q => { q.day = 0; }); } sum.out += n; sum.day += n; if (a) a.day += n; if (DAY && !sum.full && sum.day > DAY) { sum.full = true; note('day', 'the limit of the day is reached: no new players until tomorrow (UTC)'); } }

/* the log: who did it is written down as a mark that means nothing tomorrow, never as an address; and nobody fills the log */
const SALT = crypto.randomBytes(16), mark = ip => crypto.createHmac('sha256', SALT).update(String(ip)).digest('hex').slice(0, 8), notes = bucket(1, 60); let unsaid = 0;
function note(what, text) { if (!take(notes)) { unsaid++; return; } console.log(`[${what}] ${text}${unsaid ? ` (and ${unsaid} more that were not written down)` : ''}`); unsaid = 0; }

// The web side: the public game (dist/public) and the studio behind the master key (web.js). Without that file the multiplayer works all the same
let web = null;
try { web = require('./web'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !/web/.test(e.message)) throw e; console.log('web.js is not here: multiplayer only'); }
// whose address it is. Behind Render every request comes through Cloudflare, which writes cf-connecting-ip itself; X-Forwarded-For anybody can make up
const ipOf = req => String((process.env.RENDER && req.headers['cf-connecting-ip']) || (web && web.ipOf ? web.ipOf(req) : '') || req.socket.remoteAddress || '?').trim().slice(0, 64);
// (an IPv6 house has billions of addresses: the first four groups are the house)
const house = ip => { if (!ip.includes(':') || /^::ffff:/i.test(ip)) return ip; const p = ip.split('::'), a = p[0].split(':').filter(Boolean), b = (p[1] || '').split(':').filter(Boolean); while (p.length > 1 && a.length + b.length < 8) a.push('0'); return a.concat(b).slice(0, 4).join(':'); };
function addr(ip) { let a = addrs.get(ip); if (!a) { if (addrs.size > 20000) for (const [k, q] of addrs) { if (!q.lines && !q.rooms && q.until < Date.now()) addrs.delete(k); if (addrs.size < 15000) break; } a = { ip, lines: 0, rooms: 0, fresh: bucket(IP_NEW / 60, IP_NEW), make: bucket(IP_CREATE / 600, IP_CREATE), wrong: bucket(IP_WRONG / 60, IP_WRONG), http: bucket(2, 60), heavy: bucket(8 / 3600, 8), rep: bucket(10 / 60, 10), bad: 0, until: 0, at: Date.now(), day: 0 }; addrs.set(ip, a); } a.at = Date.now(); return a; }
function punish(a) { a.bad++; if (a.bad >= 3) { a.until = Date.now() + Math.min(120, 10 * 2 ** (a.bad - 3)) * 60e3; note('shut out', `${mark(a.ip)} for ${Math.round((a.until - Date.now()) / 60e3)} min`); } }
setInterval(() => { const t = Date.now(); addrs.forEach((a, k) => { if (!a.lines && !a.rooms && a.until < t && t - a.at > 3600e3 && a.day < 1048576) addrs.delete(k); else if (a.bad && t - a.at > 1800e3) a.bad--; }); }, 300e3).unref();

/* ================= ORDINARY REQUESTS ================= */
const server = http.createServer({ maxHeaderSize: 16384, headersTimeout: 10e3, requestTimeout: 20e3, keepAliveTimeout: 8e3, connectionsCheckingInterval: 5e3 }, (req, res) => {
  res.on('error', () => {}); req.on('error', () => {});
  try { route(req, res); } catch (e) {   // (an address like "//" cannot be read: say so instead of leaving them waiting for ever)
    note('request', `${oneLine(req.method, 10)} ${oneLine(req.url, 80)} ${oneLine(e.message, 120)}`);
    if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad request'); } else res.destroy();
  }
});
server.maxConnections = 1200; server.maxRequestsPerSocket = 500;
const PLAIN = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
function no(res, code, text) { res.writeHead(code, Object.assign({}, PLAIN, code === 429 ? { 'Retry-After': '60' } : {})); res.end(text); }
function route(req, res) {
  const url = String(req.url || '/'), p = url.split('?')[0], a = addr(house(ipOf(req)));
  if (p === '/healthz') { res.writeHead(200, PLAIN); res.end('ok\n'); return; }   // (Render asks this, often)
  if (a.until > Date.now() || !take(a.http)) { no(res, 429, 'Too many requests'); return; }
  if (url.length > 2048) { no(res, 414, 'Too long'); return; }
  const o = req.headers.origin, mine = originOk(o);
  if (p === '/rooms') { res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' }, mine ? { 'Access-Control-Allow-Origin': o } : {})); res.end(JSON.stringify({ rooms: publicRooms(), online: conns.size })); return; }
  if (p === '/report') {
    // (the game may live on another site: GitHub Pages, itch.io. The browser asks first whether it may post JSON here)
    const cors = Object.assign({ Vary: 'Origin' }, mine ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } : {});
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    if (req.method === 'POST') { clientReport(req, res, cors, a); return; }
  }
  // the whole game is big: a few times an hour for one address is plenty, and when the day is spent it has to wait as well
  if (/^\/game\.[0-9a-f]{12}\.js$/.test(p)) { if (sum.full || req.method === 'GET' && !take(a.heavy)) { no(res, 429, 'Too many downloads. Try again later.'); return; } const s = req.socket, b0 = s.bytesWritten; res.on('close', () => spend(Math.max(0, s.bytesWritten - b0), a)); }
  if (web && web.handle(req, res)) return;
  if (p === '/') { res.writeHead(200, PLAIN); res.end(`Berkhan: The Game server is running. Players online: ${conns.size}. Nights: ${nights()}. Up for ${Math.round((Date.now() - started) / 60e3)} min, ${Math.round(process.memoryUsage().rss / 1048576)} MB\nSent today: ${Math.round(sum.day / 1048576)} MB${DAY ? ' of ' + Math.round(DAY / 1048576) : ''}. Turned away: ${sum.refused}. Messages left out: ${sum.dropped}\n`); return; }
  no(res, 404, 'Not found');
}
const nights = () => { let n = 0; rooms.forEach(r => { if (r.members.size) n++; }); return n; };

/* ---------- client error reports (Update 7): the game sends what broke on a player's machine; it lands in the log ----------
   Small (8 KB max), rate-limited, never stored, never echoed back. */
const reports = bucket(1, 40);
const oneLine = (s, n) => String(s == null ? '' : s).slice(0, n * 4).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, n); // (nobody writes extra lines into the log)
function clientReport(req, res, cors, a) {
  const parts = []; let size = 0, done = false; const ok = take(a.rep) && take(reports);
  const finish = (code) => { if (done) return; done = true; if (!res.headersSent) res.writeHead(code, cors); res.end(); };
  req.on('data', d => { if (done) return; size += d.length; if (size > 8192) { parts.length = 0; finish(413); req.destroy(); return; } parts.push(d); });
  req.on('end', () => {
    if (!done && ok) { try { const r = JSON.parse(Buffer.concat(parts).toString('utf8')); if (r && typeof r === 'object') console.log('[client-error]', JSON.stringify({ v: oneLine(r.v, 40), kind: oneLine(r.kind, 40), msg: oneLine(r.msg, 300), chapter: +r.chapter || 0, gpu: oneLine(r.gpu, 120), touch: !!r.touch, extra: oneLine(r.extra === undefined ? '' : JSON.stringify(r.extra), 300), stack: String(r.stack || '').slice(0, 2000).split('\n').slice(0, 4).map(s => oneLine(s, 200)).join(' | ') })); } catch (e) { /* not a report */ } }
    finish(204);
  });
  req.on('error', () => finish(400));
}

/* ================= THE DOOR ================= */
const wss = new WebSocket.Server({ noServer: true, maxPayload: MAX_MSG, perMessageDeflate: false, clientTracking: true });
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const ip = house(ipOf(req)), a = addr(ip), refuse = (code, why) => { sum.refused++; note('refused', `${mark(ip)} ${why}`); socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); setTimeout(() => socket.destroy(), 1000).unref(); };
  if (shuttingDown) return refuse('503 Service Unavailable', 'going down');
  if (a.until > Date.now()) return refuse('429 Too Many Requests', 'is shut out');
  if (!originOk(req.headers.origin)) return refuse('403 Forbidden', `from a page that is not ours: ${oneLine(req.headers.origin, 80) || 'none'}`);
  if (!take(a.fresh)) return refuse('429 Too Many Requests', 'calls too often');
  if (a.lines >= IP_CONNS) return refuse('429 Too Many Requests', 'has enough lines');
  if (conns.size >= MAX_CONNS || sum.full) return refuse('503 Service Unavailable', sum.full ? 'the day is full' : 'the house is full');
  wss.handleUpgrade(req, socket, head, ws => welcome(ws, a));
});
server.listen(port, () => console.log(`Server is listening on port ${port}`));

function welcome(ws, a) {
  const t = Date.now(), c = { ws, a, id: nextId++, pv: 0, name: '', nm: '', lk: '', tok: '', room: null, last: null, joined: false, aw: false, stale: new Set(), mutes: new Set(), msgs: bucket(...IN_MSGS), bytes: bucket(...IN_BYTES), chat: bucket(1.4, 12), lists: bucket(1, 10), pace: new Map(), vox: bucket(60, 150), voxB: bucket(11 * 1024, 40 * 1024), pings: bucket(1, 12), over: 0, overAt: t, at: t, spoke: 0, jump: 0, guns: bucket(1.35, 2), fists: bucket(5, 7), cards: bucket(0.05, 1), hops: bucket(0.125, 6), metres: 90, goT: 0, gx: undefined, gz: 0, want: null, film: false, drove: 0, heard: t, diedAt: 0, woke: 0, gone: 0, struck: 0, told: 0 };
  a.lines++; conns.set(c.id, c); ws.isAlive = true; ws.binaryType = 'nodebuffer';
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('ping', () => { if (!take(c.pings)) over(c, 40); });
  ws.on('message', (m, bin) => { try { heard(c, m, bin); } catch (e) { note('message', oneLine(e && e.stack || e, 400)); } });
  ws.on('close', () => { leaveRoom(c); if (conns.delete(c.id)) a.lines--; conns.forEach(o => { o.stale.delete(c.id); o.mutes.delete(c.id); }); });
  ws.on('error', e => { if (e && /^WS_ERR/.test(e.code || '')) { note('broken', `${mark(a.ip)} ${e.code}`); punish(a); } });   // (too big, not text, cut in a wrong place: no game does that)
  send(c, { type: 'hello', you: c.id, max: MAX_PLAYERS, v: V });
}
// more than a game could ever have to say. It is left out; whoever goes on like that is hung up on, and whoever comes back for more stays outside for a while
function over(c, k = 1) { sum.dropped++; const t = Date.now(); c.over = Math.max(0, c.over - (t - c.overAt) * 0.02) + k; c.overAt = t; if (c.over > 1500 && !c.out) hang(c, 1008, 'too fast', true); }
function hang(c, code, why, bad) { if (c.out) return; c.out = true; sum.closed++; note('hung up', `${mark(c.a.ip)} ${why}`); if (bad) punish(c.a); try { c.ws.close(code, why); } catch (e) { /* gone already */ } setTimeout(() => c.ws.terminate(), 1500).unref(); }

function heard(c, m, bin) {
  if (c.out) return; sum.in += m.length; if (DAY && c.a.day > DAY * DAY_IP && c.a.day > 2e8) { hang(c, 1008, 'enough for today'); return; } if (!take(c.msgs) || !take(c.bytes, m.length)) { over(c); return; }
  c.ws.isAlive = true; // (whoever talks is there)
  if (bin) { spoken(c, m); return; }
  let d; try { d = JSON.parse(m.toString('utf8')); } catch (e) { over(c, 60); return; }
  if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.type !== 'string') { over(c, 60); return; }
  if (DEBUG) console.log(d.type, d.action || '', 'from', c.id);
  c.spoke = Date.now(); c.size = m.length; said(c, d);
}

/* ================= WHAT MAY BE SAID ================= */
const clean = (s, n) => (typeof s === 'string' || typeof s === 'number' ? String(s).slice(0, n * 8) : '').normalize('NFC').replace(/[<>\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\ufff0-\uffff]/g, '').replace(/(\p{M}{2})\p{M}+/gu, '$1').trim().slice(0, n);   // (nothing invisible, nothing that turns the line round, no towers of accents)
const num = (v, lo, hi) => (typeof v === 'number' && v >= lo && v <= hi ? v : undefined), int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined), flag = v => (v ? 1 : 0), str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined), FAR = 2e4;
const spot = p => (p && typeof p === 'object' && num(p.x, -FAR, FAR) !== undefined && num(p.y, -FAR, FAR) !== undefined && num(p.z, -FAR, FAR) !== undefined ? { x: p.x, y: p.y, z: p.z } : undefined);
// whatever else there is: not too deep, not too much, and none of the names that do something
const DANGER = new Set(['__proto__', 'constructor', 'prototype', 'tok']);
function tidy(v, left, deep = 0) {
  if (--left.n < 0 || deep > 6) return undefined; const t = typeof v;
  if (t === 'number') return Math.abs(v) <= 1e15 ? v : undefined; if (t === 'boolean' || v === null) return v; if (t === 'string') return v.length <= left.s ? v : undefined; if (t !== 'object') return undefined;
  if (Array.isArray(v)) { const o = []; for (const q of v) { const w = tidy(q, left, deep + 1); o.push(w === undefined ? null : w); if (left.n < 0) return undefined; } return o; }
  const o = {}; for (const k of Object.keys(v)) { if (DANGER.has(k) || k.length > 24) continue; const w = tidy(v[k], left, deep + 1); if (left.n < 0) return undefined; if (w !== undefined) o[k] = w; } return o;
}
const loose = (n = 900, s = 200) => (d, c) => tidy(d, { n, s });

/* who runs the night: the first one there whose game is awake. The games work it out the same way (getHostName), from the numbers the server gives them. For a moment after it has changed both are believed */
function lead(room) { let b = null, r = Infinity; for (const c of members(room)) { if (!c.joined) continue; const q = c.id + (c.aw ? 1e15 : 0); if (q < r) { r = q; b = c; } } const id = b ? b.id : 0; if (id !== room.lead) { room.led = room.lead; room.ledAt = Date.now(); room.lead = id; } return id; }
const runs = (c, room) => lead(room) === c.id || room.led === c.id && Date.now() - room.ledAt < 4000;

/* the story. The host may do with it what he likes: it is his night. The others take it forward a step at a time; nobody else starts it over or jumps to the end of it, because what arrives here is saved in everybody's game */
function story(c, room, s) {
  if (!s || typeof s !== 'object') return undefined; const n = { epoch: int(s.epoch, 0, 1e6), chapter: int(s.chapter, 0, 30), totems: Array.isArray(s.totems) ? s.totems.slice(0, 8).map(Boolean) : undefined, done: !!s.done, asy: int(s.asy, 0, 200) || 0, st: int(s.st, 0, 500) || 0 }; if (n.epoch === undefined || n.chapter === undefined || !n.totems) return undefined; if (s.called) n.called = clean(s.called, 48);
  const R = room.story, me = room.host === c.id, t = Date.now(); if (!me) { if (!R) { if (!runs(c, room)) return undefined; } else {
    if (n.epoch < R.epoch) return undefined;                                                                                                 // (still on the last page: he will hear)
    if (n.epoch > R.epoch) { if (!R.done || n.epoch > R.epoch + 1) return undefined; }                                                        // a new night only when the last one is over
    else if (n.chapter > R.chapter + 1 || n.done && !R.done && R.chapter < 8 || n.chapter > R.chapter && t - room.turned < 4000) return undefined; } }
  const on = !R || n.epoch > R.epoch || n.epoch === R.epoch && (n.chapter > R.chapter || n.chapter === R.chapter && (n.done || !R.done)); if (on) { if (R && (n.chapter !== R.chapter || n.epoch !== R.epoch)) room.turned = t; room.story = n; } room.chapter = room.story.chapter; return n;
}

/* ================= WHAT ONLY THE SERVER DECIDES (Update 52) ================= */
/* The wheel: one at a time. Who sits down first has it until he gets out, dies, leaves or says nothing for 9.5 s (QUIET in 06_car.js). Two who sit down in the same moment: for three
   seconds the rule of the game counts (the higher number, then the first name), so that the server and both games come to the same answer. Anybody else is told to move over */
const claimOver = (q, a, r, b) => (q !== r ? q > r : a < b);
function driver(room) { const w = conns.get(room.wheel); return w && w.room === room && w.joined && w.seat === 'driver' && !(w.last && w.last.dead) && Date.now() - w.heard < 9500 ? w : null; }
function sit(c, room, o) {
  const L = c.last || {}, now = Date.now(), is = k => (k in o ? o[k] : L[k]), w = driver(room);
  if ('sq' in o) { const q = int(o.sq, 0, 1e9); if (q === undefined || q > Math.max(room.sq, 5000) + 20) delete o.sq; else room.sq = Math.max(room.sq, o.sq = q); }
  if (is('inCar') && is('carSeat') === 'driver' && !is('dead')) {
    if (!w || w !== c && now - room.wheelAt < 3000 && claimOver(is('sq') || 0, c.name, w.last.sq || 0, w.name)) { room.wheel = c.id; room.wheelAt = now; }
    else if (w !== c) { o.carSeat = null; delete o.sq; sum.dropped++; if (c.pv >= 52 && now - c.told > 1000) { c.told = now; send(c, { type: 'seat' }); } }
  } else if (room.wheel === c.id) { room.wheel = 0; room.left = c.id; room.leftAt = now; }
  if (o.car && !mayCar(c, room, o.car)) delete o.car;
}
// who may say where the car is: who drives it. Nobody does: who has just got out, or whoever runs the night (for those who come later)
function mayCar(c, room, s) {
  const w = driver(room); if (w ? w !== c && room.wheel !== c.id : !(room.wheel === c.id || room.left === c.id && Date.now() - room.leftAt < 5000 || runs(c, room))) return false;
  if (s.d) { if (w && w !== c) return false; s.by = c.name; } if (Number.isFinite(s.x) && Number.isFinite(s.z)) { room.carX = s.x; room.carZ = s.z; } return true;
}
/* Getting about: so many metres a second, on foot or in a car, with some in hand for a line that stood still. The story itself also puts people somewhere else (waking up, a film, a door to another
   place): that is a hop, and there are a few of those, one more every eight seconds. Who hops about all the time stays where he was, for everybody else, until he may again */
function go(c, x, z) {
  const t = Date.now(); if (c.gx === undefined) { c.gx = x; c.gz = z; c.goT = t; return true; }
  if (c.last && c.last.inCar) c.drove = t; const rate = t - c.drove < 3000 ? 60 : 18, d = Math.hypot(x - c.gx, z - c.gz); c.metres = Math.min(rate * 3 + 40, c.metres + (t - c.goT) * rate / 1000); c.goT = t;
  if (d <= c.metres) c.metres -= d; else if (!take(c.hops, c.film || c.last && c.last.dead || t - c.woke < 4000 ? 0.05 : 1)) { sum.dropped++; return false; } c.gx = x; c.gz = z; return true;
}
function walk(c, o) { const p = o.position || c.want; if (!p) return; if (go(c, p.x, p.z)) { o.position = p; c.want = null; } else { c.want = p; if (c.last && c.last.position) o.position = c.last.position; else delete o.position; } }
function lives(c, o) { if (o.dead === undefined) return; const was = !!(c.last && c.last.dead), t = Date.now(); if (o.dead && !was) { c.diedAt = t; c.gone = 0; } else if (!o.dead && was && t - c.diedAt > 2500) c.woke = t; }
/* A hit on one of THEM: with a fist (18), the rifle (40, in the head 100; its lever takes 0.82 s) or the car (200, once in a second and a half, only from the wheel); and only as far as that reaches.
   Where they are the server knows from whoever runs them. "Gone" is for who has just come to after dying: whoever stood over him leaves, and not for who only says so */
function hit(d, c, room) {
  const o = { id: str(d.id, 64) }, b = o.id && room.beasts.get(o.id), t = Date.now(); if (!b || t - b.t > 6000) return; const p = c.last && c.last.position, far = p ? Math.hypot(p.x - b.x, p.z - b.z) : Infinity;
  if (d.gone) { const up = c.last && c.last.dead ? t - c.diedAt > 2500 : t - c.woke < 5000; if (!up || c.gone >= 6) return; if (!c.gone && t - c.struck > 60000) { if (t - room.mercy < 60000) return; room.mercy = t; } c.gone++; o.gone = 1; o.dmg = 0; return o; }
  if (c.last && c.last.dead) return;
  if (d.card) { if (far > 60 || !take(c.cards)) return; o.card = 1; return o; }
  if (d.ro) { if (d.dmg !== 200 || room.wheel !== c.id || t - b.run < 1400 || Math.hypot(room.carX - b.x, room.carZ - b.z) > 30) return; b.run = t; o.dmg = 200; o.ro = 1; return o; }
  if (d.dmg === 18 ? far > 14 || !take(c.fists) : d.dmg === 40 || d.dmg === 100 ? far > 115 || !take(c.guns) : true) return; o.dmg = d.dmg; o.ro = 0; return o;
}
function beasts(room, m) { const t = Date.now(); if (Array.isArray(m)) for (const e of m.slice(0, 60)) if (Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]) && Number.isFinite(e[3])) { const b = room.beasts.get(e[0]); if (b) { b.x = e[1]; b.z = e[3]; b.t = t; } else room.beasts.set(e[0].slice(0, 64), { x: e[1], z: e[3], t, run: 0 }); } if (room.beasts.size > 60) for (const [k, b] of room.beasts) if (t - b.t > 6000 || room.beasts.size > 200) room.beasts.delete(k); }

const SEATS = new Set(['driver', 'passenger', 'rearL', 'rearR']);
/* kind: [a second, at once, biggest, what it looks like]. f: may be left out when somebody's line cannot keep up */
const ACTS = {
  car: [30, 90, 3000, (d, c, room) => { const s = tidy(d.state, { n: 500, s: 80 }); return s && typeof s === 'object' && mayCar(c, room, s) ? { state: s } : undefined; }, 'f'],
  ents: [40, 120, 12000, (d, c, room) => { const o = tidy(d, { n: 2600, s: 60 }); if (!o) return; if (o.p) { if (!Array.isArray(o.p) || !Number.isFinite(o.p[0]) || !Number.isFinite(o.p[2]) || !go(c, o.p[0], o.p[2])) return; } else c.film = !!o.c; if (!runs(c, room)) { delete o.m; delete o.a; delete o.b; } else if (o.m) beasts(room, o.m); return o; }, 'f'],   // (the monsters are moved by one only)
  story: [3, 12, 1200, (d, c, room) => { const s = story(c, room, d.state); return s && { state: s }; }],
  shot: [1.6, 4, 400, (d, c) => { const from = spot(d.from), to = spot(d.to), p = c.last && c.last.position; return from && to && p && Math.hypot(from.x - p.x, from.z - p.z) < 20 && Math.hypot(from.x - to.x, from.z - to.z) < 110 ? { from, to } : undefined; }],
  hitM: [14, 50, 300, hit],
  hurt: [6, 20, 300, (d, c, room) => { if (!runs(c, room)) return; const o = { to: str(d.to, 40), dmg: num(d.dmg, 0, 60), x: num(d.x, -FAR, FAR), y: num(d.y, -FAR, FAR), z: num(d.z, -FAR, FAR), js: flag(d.js) }; const q = members(room).find(q => q.name === o.to); if (q) q.struck = Date.now(); return o.to && o.dmg !== undefined && o.x !== undefined && o.y !== undefined && o.z !== undefined ? o : undefined; }],
  thunder: [0.5, 5, 300, (d, c, room) => (runs(c, room) ? { dist: num(d.dist, 0, 2000) || 80, ang: num(d.ang, -100, 100) || 0, seed: num(d.seed, -1e12, 1e12) || 1 } : undefined)],
  door: [3, 10, 200, d => ({ open: flag(d.open) })],
  bridge: [1, 6, 200, d => ({ open: flag(d.open) })],
  horn: [5, 16, 200, () => ({})],
  bang: [4, 16, 200, d => ({ k: num(d.k, 0, 10) || 1 })],
  roam: [0.2, 3, 200, () => ({})],
  voice: [3, 14, 400, d => ({ c: str(d.c, 40), i: int(d.i, 0, 999), w: typeof d.w === 'number' ? d.w : str(d.w, 40), n: str(d.n, 40), x: num(d.x, -FAR, FAR) ?? null, z: num(d.z, -FAR, FAR) ?? null })],
  pin: [3, 12, 300, (d, c) => ({ x: num(d.x, -FAR, FAR) ?? null, z: num(d.z, -FAR, FAR) ?? null, who: c.name })],
  vice: [45, 200, 8000, loose(1600, 1400)],
  hw: [15, 50, 1500, loose()], r6: [15, 50, 1500, loose()], q15: [20, 60, 3000, loose()],
  cx: [25, 80, 2000, loose(), 'f'], ud: [20, 60, 4000, loose(), 'f'],
};
// how somebody is: where, what in his hands, what he sees. Things a later version of the game may add come through, tidied
const STATE = {
  position: spot, rotation: r => (r && typeof r === 'object' ? { y: num(r.y, -1e6, 1e6) || 0, p: num(r.p, -10, 10) || 0 } : undefined), held: v => str(v, 16), act: v => int(v, 0, 1e9), inCar: Boolean, carSeat: v => (SEATS.has(v) ? v : null), aw: flag, flashlight: Boolean, rl: flag, hu: v => num(v, 0, 9), dead: Boolean,
  gameTime: v => num(v, 0, 100), weather: v => num(v, 0, 1.5), sA: flag, dr: flag, car: v => tidy(v, { n: 300, s: 80 }), obs: v => (Array.isArray(v) ? v.slice(0, 40).filter(q => typeof q === 'string').map(q => q.slice(0, 64)) : undefined), nm: v => clean(v, 20), lk: v => (typeof v === 'string' && /^[\w.#-]{0,400}$/.test(v) ? v : undefined),
};
function state(c, room, d) {
  const o = {}, left = { n: 300, s: 120 };
  for (const k of Object.keys(d)) { if (k === 'type' || k === 'name' || k === 'rk' || k === 'd' || k === 'pv' || DANGER.has(k) || k.length > 16) continue; const v = k === 'story' ? story(c, room, d.story) : Object.prototype.hasOwnProperty.call(STATE, k) ? STATE[k](d[k]) : tidy(d[k], left); if (v !== undefined) o[k] = v; }
  return o;
}

/* ================= THE NIGHTS ================= */
function newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += A[crypto.randomInt(A.length)]; if (!rooms.has(c)) return c; } }
function drop(room) { clearTimeout(room.bin); if (rooms.delete(room.code) && room.by) room.by.rooms--; }
// room for one more night? (the ones nobody is in any more make way first)
function roomLeft() { if (rooms.size < MAX_ROOMS) return true; for (const r of rooms.values()) if (!r.members.size) { drop(r); return true; } return false; }
function makeRoom(code, opts, a) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const room = { code, name: clean(o.roomName, 28) || 'A night in the woods', isPublic: o.isPublic !== false, max: Math.max(1, Math.min(MAX_PLAYERS, o.max | 0 || MAX_PLAYERS)), started: !!o.started, host: null, members: new Set(), created: Date.now(), chapter: 0, story: null, turned: 0, legacy: !!o.legacy, bin: null, owner: '', shut: false, known: new Set(), gone: new Set(), goneAt: new Set(), votes: new Map(), lead: 0, led: 0, ledAt: 0, out: bucket(...ROOM_OUT), by: a || null, wheel: 0, wheelAt: 0, left: 0, leftAt: 0, sq: 0, carX: NaN, carZ: NaN, beasts: new Map(), mercy: 0 };
  if (a) a.rooms++; rooms.set(code, room); return room;
}
function members(room) { const o = []; for (const id of room.members) { const c = conns.get(id); if (c) o.push(c); } return o; }
// everything that goes out goes through here. `fleeting`: it is said again in a moment, leave it out if their line is busy or the night has used up what it may
function push(c, text, fleeting, by) {
  const ws = c.ws; if (ws.readyState !== WebSocket.OPEN || c.out) return false; const waiting = ws.bufferedAmount, n = text.length + 4;
  if (waiting > LINE_STUCK) { note('line', `${c.id} takes nothing any more (${Math.round(waiting / 1024)} KB waiting): closed`); c.out = true; ws.terminate(); return false; }
  if (fleeting && (waiting > LINE_BUSY || c.room && c.room.out.n < 0)) return false;
  if (c.room) { const b = c.room.out, t = Date.now(); b.n = Math.min(b.size, b.n + (t - b.t) * b.rate / 1000) - n; b.t = t; } spend(n, by && by.a); ws.send(text); return true;
}
function send(c, obj) { push(c, JSON.stringify(obj), false); }
function toRoom(room, obj, except, fleeting) { let text = null; for (const c of members(room)) { if (c === except) continue; if (text === null) text = JSON.stringify(obj); push(c, text, fleeting, except); } }
function roomInfo(room) { const host = conns.get(room.host); return { code: room.code, name: room.name, players: members(room).length, max: room.max, started: room.started, chapter: room.chapter, host: host ? (host.nm || host.name) : '', isPublic: room.isPublic, shut: room.shut }; }
function publicRooms() { return [...rooms.values()].filter(r => r.isPublic && !r.shut && r.members.size > 0).map(r => { const i = roomInfo(r); delete i.shut; return i; }).sort((a, b) => b.players - a.players); }
function lobby(room) { toRoom(room, { type: 'lobby', room: roomInfo(room), players: members(room).map(c => ({ name: c.name, nm: c.nm || c.name, lk: c.lk || '', host: c.id === room.host, ready: c.joined })) }); }

function enterRoom(c, room) {
  if (c.room === room) return true;
  if (room.gone.has(c.tok) || room.goneAt.has(c.a.ip)) { send(c, { type: 'roomErr', reason: 'sent' }); return false; }
  // the same player, back before the server noticed they were gone: their old place becomes theirs again
  const ghost = c.tok ? members(room).find(o => o !== c && o.tok === c.tok) : null;
  if (room.shut && !ghost && !room.known.has(c.tok)) { send(c, { type: 'roomErr', reason: 'shut' }); return false; }
  // check it has space BEFORE leaving the night you're in, so a full room doesn't strand you in neither
  if (!ghost && room.members.size >= room.max) { send(c, { type: 'roomErr', reason: 'full', max: room.max }); return false; }
  if (c.name && members(room).some(o => o !== c && o !== ghost && o.name === c.name)) { send(c, { type: 'roomErr', reason: 'name' }); note('name', `${mark(c.a.ip)} wanted to be somebody else`); punish(c.a); return false; }   // (the games tell people apart by it)
  leaveRoom(c);
  clearTimeout(room.bin); room.bin = null;
  room.members.add(c.id); c.room = room; c.joined = false; if (c.tok) { room.known.add(c.tok); if (room.known.size > 40) room.known.delete(room.known.values().next().value); }
  if (ghost) {
    const wasHost = room.host === ghost.id;
    room.members.delete(ghost.id); ghost.room = null;
    if (ghost.joined && ghost.name && ghost.name !== c.name) toRoom(room, { type: 'playerLeft', name: ghost.name }, c);
    ghost.joined = false; if (wasHost) room.host = c.id;
    ghost.ws.terminate();
  }
  if (room.host == null || !room.members.has(room.host)) room.host = c.id;
  if (!room.owner && room.host === c.id) room.owner = c.tok;
  if (!room.started && c.tok && c.tok === room.owner) room.host = c.id; // (whoever opened the night was only gone for a moment: it is still theirs to start)
  send(c, { type: 'room', room: roomInfo(room), you: c.id, host: room.host === c.id });
  lobby(room);
  return true;
}
function leaveRoom(c) {
  const room = c.room; if (!room) return;
  room.members.delete(c.id); c.room = null; room.votes.delete(c.id); room.votes.forEach(v => v.delete(c.id));
  if (c.joined && c.name) toRoom(room, { type: 'playerLeft', name: c.name });
  if (room.wheel === c.id) room.wheel = 0; c.gx = undefined; c.want = null; c.film = false; c.joined = false; c.last = null; c.seat = null; c.aw = false; c.stale.clear(); c.mutes.clear();
  if (room.members.size === 0) { // nobody left: it stays reachable for a while (a refreshed page, a tunnel), then it is forgotten
    room.host = null; clearTimeout(room.bin);
    room.bin = setTimeout(() => { if (room.members.size === 0) drop(room); }, room.legacy ? 1000 : EMPTY_NIGHT_MS); room.bin.unref();
    return;
  }
  // the one who opened the night has it back as soon as he is there; until then the oldest player looks after it
  if (room.host === c.id) { const o = members(room).find(q => q.tok && q.tok === room.owner); room.host = o ? o.id : Math.min(...room.members); }
  lobby(room);
}
/* ---------- out with him ---------- */
function sendAway(room, who, why) {
  note('sent away', `${mark(who.a.ip)} from ${room.code}: ${why}`); if (who.tok) room.gone.add(who.tok); if (!members(room).some(o => o !== who && o.a === who.a)) room.goneAt.add(who.a.ip);   // (not the whole house, if somebody else from it is playing)
  send(who, { type: 'kicked', why }); leaveRoom(who);
}
function other(c, name) { const room = c.room; return room && typeof name === 'string' ? members(room).find(o => o !== c && o.name === name) : null; }

// who somebody is: taken from their messages, cleaned, and from then on it is the server that says it
function ident(c, d) {
  if (!c.room) { const n = clean(d.name, 40); if (/^[\w .:-]{1,40}$/.test(n)) c.name = n; const tok = clean(d.tok, 64); if (tok.length >= 12) c.tok = tok; }
  c.nm = clean(d.nm, 20) || c.nm; const lk = STATE.lk(d.lk); if (lk !== undefined) c.lk = lk; if (int(d.pv, 1, 1e4)) c.pv = d.pv;
}
const full = c => Object.assign({}, c.last, { name: c.name, nm: c.nm || c.name, lk: c.lk, rk: c.id });
function keepState(c, o) { c.last = Object.assign(c.last || {}, o); if (o.nm) c.nm = o.nm; if (o.lk !== undefined) c.lk = o.lk; if (o.aw !== undefined) c.aw = !!o.aw; if (o.inCar !== undefined || o.carSeat !== undefined) c.seat = c.last.inCar ? c.last.carSeat : null; }

// the 'join' that starts streaming your state: catch up on who's here
function joinGame(c, d) {
  const room = c.room; if (!room || !c.name) return; // (nobody can be shown without a name)
  ident(c, d); c.last = null; const o = state(c, room, d); if (!o.position) return; c.joined = true; c.heard = Date.now(); walk(c, o); sit(c, room, o); keepState(c, o); lead(room); c.stale.clear();
  send(c, { type: 'welcome', rank: c.id });
  const me = { type: 'playerJoined', player: full(c) }; toRoom(room, me, c); members(room).forEach(q => q.stale.delete(c.id));
  const others = members(room).filter(q => q !== c && q.joined && q.last).map(full); if (others.length) send(c, { type: 'playerList', players: others });
  lobby(room);
}
// what is new about somebody, to everybody. Whoever missed something (a busy line, an older game) gets all of it the next time
function update(c, room, d) {
  const o = state(c, room, d); if (!d.d && !o.position) return; c.heard = Date.now(); lives(c, o); walk(c, o); sit(c, room, o); keepState(c, o); lead(room); let all = null, bit = null;
  for (const q of members(room)) { if (q === c) continue; const part = d.d && q.pv >= 51 && !q.stale.has(c.id); let t; if (part) t = bit || (bit = JSON.stringify({ type: 'playerUpdate', player: Object.assign({ name: c.name, d: 1 }, o) })); else t = all || (all = JSON.stringify({ type: 'playerUpdate', player: full(c) })); if (push(q, t, true, c)) { if (!part) q.stale.delete(c.id); } else q.stale.add(c.id); }
}
/* voices: [1, flags, spurt (2), number (2), how loud, sound...] comes in; who it is goes in front of it: [1, who (4), ...]. The sound itself is nobody's business */
function spoken(c, m) {
  const room = c.room; if (!room || !c.joined || m.length < 7 || m.length > 900 || m[0] !== 1) { over(c, 20); return; } if (sum.full) return; if (!take(c.vox) || !take(c.voxB, m.length)) { over(c); return; }
  const o = Buffer.allocUnsafe(m.length + 4); o[0] = 1; o.writeUInt32LE(c.id, 1); m.copy(o, 5, 1);
  for (const q of members(room)) if (q !== c && q.joined && q.pv >= 51 && !q.mutes.has(c.id)) push(q, o, true, c);
}

function said(c, d) {
  const room = c.room;
  switch (d.type) {
    case 'update': if (room && c.joined) update(c, room, d); return;
    case 'mineBlock': {
      if (!room || !c.joined || typeof d.action !== 'string' || !Object.prototype.hasOwnProperty.call(ACTS, d.action)) { if (c.joined) over(c, 5); return; }
      const A = ACTS[d.action]; let b = c.pace.get(d.action); if (!b) c.pace.set(d.action, b = bucket(A[0], A[1])); if (!take(b)) { over(c); return; }
      if (c.size > A[2]) { over(c, 10); return; } const o = A[3](d, c, room); if (!o || typeof o !== 'object') { sum.dropped++; return; }
      toRoom(room, Object.assign({}, o, { type: 'mineBlock', name: c.name, action: d.action }), c, A[4] === 'f' && d.sure !== 1 || d.action === 'vice' && (d.k === 'vx' || room.out.n < 0)); return;
    }
    case 'ping': send(c, { type: 'pong', t: num(d.t, 0, 1e15) }); return;
    case 'list': if (take(c.lists)) send(c, { type: 'rooms', rooms: publicRooms(), online: conns.size }); else over(c, 5); return;
    case 'create': {
      if (!take(c.a.make) || c.a.rooms >= IP_ROOMS || !roomLeft()) { send(c, { type: 'roomErr', reason: 'busy' }); return; }
      ident(c, d); leaveRoom(c); enterRoom(c, makeRoom(newCode(), { roomName: d.roomName, max: d.max, isPublic: d.isPublic }, c.a)); return;
    }
    case 'enter': {
      const code = clean(d.code, 8).toUpperCase(); ident(c, d); let r = rooms.get(code);
      // the server slept or restarted while you were out there: put your night back up under the same code
      if (!r && d.recreate && /^[A-Z0-9]{4,8}$/.test(code) && take(c.a.make) && c.a.rooms < IP_ROOMS && roomLeft()) r = makeRoom(code, Object.assign({}, tidy(d.recreate, { n: 20, s: 200 }), { started: true, legacy: false }), c.a);
      if (!r) { if (!take(c.a.wrong)) { over(c, 200); send(c, { type: 'roomErr', reason: 'busy' }); return; } send(c, { type: 'roomErr', reason: 'notfound', code }); return; }   // (nobody finds a private night by trying)
      enterRoom(c, r); return;
    }
    case 'leave': leaveRoom(c); send(c, { type: 'left' }); return;
    case 'start': if (!room || room.host !== c.id || room.started) return; room.started = true; toRoom(room, { type: 'start' }); lobby(room); return;
    case 'chat': {
      if (!room) return; const text = clean(d.text, 140); if (!text || !take(c.chat)) return;
      if (text.startsWith('#') && room.host !== c.id) return; // (lines that begin with # are the host's choices, not talk)
      toRoom(room, { type: 'chat', from: c.nm || c.name, text }); return;
    }
    case 'kick': { const who = other(c, d.name); if (who && room.host === c.id) sendAway(room, who, 'host'); return; }
    case 'vote': {   // the others together: more than half of those who are left when he is gone, and never one alone
      const who = other(c, d.name); if (!who) return; let v = room.votes.get(who.id); if (!v) room.votes.set(who.id, v = new Set()); if (d.on === 0) v.delete(c.id); else v.add(c.id);
      const need = Math.max(2, Math.floor((members(room).length - 1) / 2) + 1); if (v.size >= need) sendAway(room, who, 'vote'); else toRoom(room, { type: 'votes', name: who.name, n: v.size, need }, who); return;
    }
    case 'shut': if (room && room.host === c.id) { room.shut = !!d.on; lobby(room); } return;
    case 'mute': { const who = other(c, d.name); if (who) { if (d.on === 0) c.mutes.delete(who.id); else c.mutes.add(who.id); } return; }
    case 'join': {
      // old clients (no rooms) go into the default open night, which is always "started"
      if (!room) { ident(c, d); const r = rooms.get('OPEN') || (roomLeft() ? makeRoom('OPEN', { roomName: 'Open night', isPublic: true, started: true, legacy: true }) : null); if (!r || !enterRoom(c, r)) { send(c, { type: 'full', max: MAX_PLAYERS }); c.ws.close(1000, 'full'); return; } }
      joinGame(c, d); return;
    }
    default: over(c, 20);
  }
}

// is everybody still there? (two rounds without a sign of life and the place is free again). And whoever has opened a line and has nothing to say does not keep it
const heartbeat = setInterval(() => {
  const t = Date.now(); conns.forEach(c => { const ws = c.ws; if (ws.isAlive === false) { ws.terminate(); return; } if (!c.room && (!c.spoke ? t - c.at > 90e3 : t - c.spoke > 20 * 60e3)) { ws.close(1000, 'idle'); setTimeout(() => ws.terminate(), 1500).unref(); return; } ws.isAlive = false; try { ws.ping(); } catch (e) { /* on its way out */ } });
}, 20000);
wss.on('close', () => clearInterval(heartbeat));
wss.on('error', e => console.error('Server error:', e));
server.on('clientError', (e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); setTimeout(() => socket.destroy(), 1000).unref(); });   // (whoever does not let go is let go)

/* ---------- staying up, and going down gracefully (Update 7) ----------
   A bad message or a bug in one handler must never take the whole server (and every night on it) down: log it and keep going. When Render stops or restarts the service it sends SIGTERM: close every socket with 1012
   ("service restart") so the games reconnect straight away and recreate their rooms, then exit. */
process.on('uncaughtException', e => { console.error('[uncaught]', e && e.stack || e); if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) process.exit(1); }); // (no port, no server: say so and stop)
process.on('unhandledRejection', e => console.error('[unhandled rejection]', e && e.stack || e));
function shutdown(sig) {
  if (shuttingDown) return; shuttingDown = true;
  console.log(`${sig}: closing ${wss.clients.size} connection(s) with 1012 and stopping`);
  wss.clients.forEach(ws => { try { ws.close(1012, 'service restart'); } catch (e) {} });
  server.close(() => process.exit(0));
  if (server.closeIdleConnections) server.closeIdleConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
