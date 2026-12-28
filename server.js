/* Berkhan: The Game: multiplayer server
   Copyright © 2026 sadece1eren, Bruh Studios. All Rights Reserved.
   This source code is proprietary and confidential. Unauthorized copying, modification, distribution, or use of this software, via any medium, is strictly prohibited without prior written permission from the copyright holder. */
/* Berkhan: The Game — multiplayer server with rooms ("nights").
   Each night is its own world: its own players, story, car and edits. Players can host a night
   (public, listed in the browser, or private, reachable only by its code), browse the public ones,
   or join by code. The host starts the night from the lobby; anyone joining later drops straight in.
   Old copies of the game that just send 'join' land in a default public night, as before.

   Update 26
     - your seat is yours: a game that lost its connection comes back into its own place (and stays the host), instead of
       finding the night "full" because its own ghost is still sitting there
     - an empty night waits three minutes before it is forgotten, so refreshing the page doesn't lose it
     - a player with a slow line no longer fills the server's memory: what is out of date by the time it could be sent is
       not sent, and a line that is stuck altogether is closed
     - who a message is from is what the server knows, never what the message says
     - limits on how much and how often one connection may send; a broken address or message never leaves anything hanging */
'use strict';
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const port = process.env.PORT || 8080;

const MAX_PLAYERS = 4;
const MAX_ROOMS = 60;
const MAX_CONNS = 400;                 // sockets altogether (60 nights of 4 is 240)
const MAX_EDITS = 5000;                // things built in one night that are remembered for whoever joins later ...
const MAX_EDIT_BYTES = 2 * 1024 * 1024; // ... and never more than this
const DEFAULT_ROOM = 'OPEN';
const EMPTY_NIGHT_MS = 3 * 60e3;       // how long a night nobody is in stays reachable by its code
const REMEMBERED = new Set(['place', 'mine', 'chop', undefined]);
// said again a moment later anyway: the first things to leave out when somebody's line can't keep up
const FLEETING = new Set(['ents', 'car', 'cx', 'ud']);
const LINE_BUSY = 96 * 1024;           // this much still waiting to go out: skip what is fleeting
const LINE_STUCK = 6 * 1024 * 1024;    // and this much: the line is dead, close it
const RATE = 150, BURST = 600;         // messages a second (a game sends 10 to 40), and how many may come at once
const DEBUG = process.env.DEBUG === '1';

const rooms = new Map(); // code -> room
const conns = new Map(); // id -> { ws, id, name, nm, tok, room, lastData, joined }
let nextId = 1;
const started = Date.now();

// The web side: the public game (dist/public) and the studio behind the master key (web.js). Without that file the
// multiplayer works all the same.
let web = null;
try { web = require('./web'); } catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND' || !/web/.test(e.message)) throw e;
  console.log('web.js is not here: multiplayer only');
}
// the address of whoever is asking (web.js knows about proxies)
const ipOf = req => (web && web.ipOf ? web.ipOf(req) : String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || ''));

const server = http.createServer((req, res) => {
  res.on('error', () => {});
  try { route(req, res); } catch (e) {   // (an address like "//" cannot be read: say so instead of leaving them waiting for ever)
    console.error('[request]', req.method, String(req.url).slice(0, 120), e.message);
    if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad request'); } else res.destroy();
  }
});
function route(req, res) {
  const url = String(req.url || '/'), p = url.split('?')[0];
  if (p === '/rooms') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ rooms: publicRooms(), online: conns.size }));
    return;
  }
  if (p === '/report') {
    // (the game may live on another site: GitHub Pages, itch.io. The browser asks first whether it may post JSON here)
    const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    if (req.method === 'POST') { clientReport(req, res, cors); return; }
  }
  if (web && web.handle(req, res)) return;
  if (p === '/healthz' || p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`Berkhan: The Game server is running. Players online: ${conns.size}. Nights: ${nights()}. Up for ${Math.round((Date.now() - started) / 60e3)} min, ${Math.round(process.memoryUsage().rss / 1048576)} MB\n`);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
}
const nights = () => { let n = 0; rooms.forEach(r => { if (r.members.size) n++; }); return n; };

/* ---------- client error reports (Update 7): the game sends what broke on a player's machine; it lands in the log ----------
   Small (8 KB max), rate-limited per address (10 a minute), never stored, never echoed back. */
const reportHits = new Map();
const oneLine = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n); // (nobody writes extra lines into the log)
function clientReport(req, res, cors) {
  const ip = ipOf(req), now = Date.now(), h = reportHits.get(ip) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; if (reportHits.size < 5000 || reportHits.has(ip)) reportHits.set(ip, h);
  const parts = []; let size = 0, done = false;
  const finish = (code) => { if (done) return; done = true; res.writeHead(code, cors); res.end(); };
  req.on('data', d => { if (done) return; size += d.length; if (size > 8192) { parts.length = 0; finish(413); req.destroy(); return; } parts.push(d); });
  req.on('end', () => {
    if (!done && h.n <= 10) {
      try {
        const r = JSON.parse(Buffer.concat(parts).toString('utf8'));
        console.log('[client-error]', JSON.stringify({ v: oneLine(r.v, 40), kind: oneLine(r.kind, 40), msg: oneLine(r.msg, 300), chapter: r.chapter, gpu: oneLine(r.gpu, 120), touch: !!r.touch, extra: r.extra, stack: String(r.stack || '').split('\n').slice(0, 4).map(s => oneLine(s, 200)).join(' | ') }));
      } catch (e) { /* not a report */ }
    }
    finish(204);
  });
  req.on('error', () => finish(400));
}
setInterval(() => { const t = Date.now(); reportHits.forEach((h, ip) => { if (t - h.t > 120000) reportHits.delete(ip); }); }, 60000).unref();

const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });
server.listen(port, () => console.log(`Server is listening on port ${port}`));

const clean = (s, n) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += A[crypto.randomInt(A.length)]; if (!rooms.has(c)) return c; }
}
const drop = room => { clearTimeout(room.bin); rooms.delete(room.code); };
// room for one more night? (the ones nobody is in any more make way first)
function roomLeft() {
  if (rooms.size < MAX_ROOMS) return true;
  for (const r of rooms.values()) if (!r.members.size) { drop(r); return true; }
  return false;
}
function makeRoom(code, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const room = {
    code, name: clean(o.roomName, 28) || 'A night in the woods', isPublic: o.isPublic !== false,
    max: Math.max(1, Math.min(MAX_PLAYERS, o.max | 0 || MAX_PLAYERS)), started: !!o.started,
    host: null, members: new Set(), edits: [], editBytes: 0, created: Date.now(), chapter: 0, legacy: !!o.legacy, bin: null, owner: '',
  };
  rooms.set(code, room);
  return room;
}
function members(room) { return [...room.members].map(id => conns.get(id)).filter(Boolean); }
// everything that goes out goes through here. `fleeting`: it is said again in a moment, leave it out if their line is busy
function push(c, text, fleeting) {
  const ws = c.ws; if (ws.readyState !== WebSocket.OPEN) return;
  const waiting = ws.bufferedAmount;
  if (waiting > LINE_STUCK) { console.log(`[line] ${c.id} takes nothing any more (${Math.round(waiting / 1024)} KB waiting): closed`); ws.terminate(); return; }
  if (fleeting && waiting > LINE_BUSY) { c.skipped++; return; }
  ws.send(text);
}
function send(c, obj) { push(c, JSON.stringify(obj), false); }
function toRoom(room, obj, except, fleeting) {
  let text = null;
  for (const id of room.members) { const c = conns.get(id); if (!c || c === except) continue; if (text === null) text = JSON.stringify(obj); push(c, text, fleeting); }
}
function roomInfo(room) {
  const host = conns.get(room.host);
  return { code: room.code, name: room.name, players: members(room).length, max: room.max, started: room.started, chapter: room.chapter, host: host ? (host.nm || host.name) : '', isPublic: room.isPublic };
}
function publicRooms() { return [...rooms.values()].filter(r => r.isPublic && r.members.size > 0).map(roomInfo).sort((a, b) => b.players - a.players); }
function lobby(room) {
  toRoom(room, { type: 'lobby', room: roomInfo(room), players: members(room).map(c => ({ name: c.name, nm: c.nm || c.name, lk: c.lk || '', host: c.id === room.host, ready: c.joined })) });
}

function enterRoom(c, room) {
  if (c.room === room) return true;
  // the same player, back before the server noticed they were gone: their old place becomes theirs again
  const ghost = c.tok ? members(room).find(o => o !== c && o.tok === c.tok) : null;
  // check it has space BEFORE leaving the night you're in, so a full room doesn't strand you in neither
  if (!ghost && room.members.size >= room.max) { send(c, { type: 'roomErr', reason: 'full', max: room.max }); return false; }
  leaveRoom(c);
  clearTimeout(room.bin); room.bin = null;
  room.members.add(c.id); c.room = room; c.joined = false;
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
  room.members.delete(c.id); c.room = null;
  if (c.joined && c.name) toRoom(room, { type: 'playerLeft', name: c.name });
  c.joined = false; c.lastData = null;
  if (room.members.size === 0) { // nobody left: it stays reachable for a while (a refreshed page, a tunnel), then it is forgotten
    room.host = null; clearTimeout(room.bin);
    room.bin = setTimeout(() => { if (room.members.size === 0) rooms.delete(room.code); }, room.legacy ? 1000 : EMPTY_NIGHT_MS); room.bin.unref();
    return;
  }
  if (room.host === c.id) room.host = Math.min(...room.members); // the oldest player takes over
  lobby(room);
}
// who somebody is: taken from their messages, cleaned, and from then on it is the server that says it
function ident(c, d) {
  c.name = clean(d.name, 40) || c.name; c.nm = clean(d.nm, 20) || c.nm;
  if (typeof d.lk === 'string') c.lk = clean(d.lk, 400);
  const tok = clean(d.tok, 64); if (tok.length >= 12) c.tok = tok;
}
const stamp = (c, d) => { d.name = c.name; if (d.nm !== undefined) d.nm = c.nm; if (d.lk !== undefined) d.lk = c.lk; delete d.tok; return d; };

// the 'join' that starts streaming your state: catch up on who's here and on the world's edits
function joinGame(c, data) {
  const room = c.room; if (!room) return;
  ident(c, data); if (!c.name) return; // (nobody can be shown without a name)
  c.lastData = stamp(c, data); c.joined = true;
  send(c, { type: 'welcome', rank: c.id });
  toRoom(room, { type: 'playerJoined', player: data }, c);
  const others = members(room).filter(o => o !== c && o.joined && o.lastData).map(o => o.lastData);
  if (others.length) send(c, { type: 'playerList', players: others });
  room.edits.forEach(e => push(c, e.text, false));
  lobby(room);
}

wss.on('connection', (ws, req) => {
  if (conns.size >= MAX_CONNS) { ws.close(1013, 'busy'); return; }
  const c = { ws, id: nextId++, name: '', nm: '', lk: '', tok: '', room: null, lastData: null, joined: false, skipped: 0, left: BURST, at: Date.now(), over: 0, chat: 12, chatAt: Date.now() };
  conns.set(c.id, c);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(c, { type: 'hello', you: c.id, max: MAX_PLAYERS, v: 26 });

  ws.on('message', (message) => {
    // no more than a game could ever have to say
    const now = Date.now(); c.left = Math.min(BURST, c.left + (now - c.at) * RATE / 1000); c.at = now;
    if (c.left < 1) { if (++c.over > 3000) { console.log(`[flood] ${c.id} closed`); ws.close(1008, 'too fast'); c.over = -1e9; } return; }
    c.left--;
    ws.isAlive = true; // (whoever talks is there)
    let data; try { data = JSON.parse(message.toString()); } catch (e) { return; }
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
    if (DEBUG) console.log(data.type, 'from', c.id);
    try { said(c, data); } catch (e) { console.error('[message]', data.type, e && e.stack || e); }
  });

  ws.on('close', () => { leaveRoom(c); conns.delete(c.id); });
  ws.on('error', (e) => { if (DEBUG) console.error('WebSocket error:', e.message); });
});

function said(c, data) {
  switch (data.type) {
    case 'list': send(c, { type: 'rooms', rooms: publicRooms(), online: conns.size }); return;
    case 'ping': send(c, { type: 'pong', t: data.t }); return;
    case 'create': {
      if (!roomLeft()) { send(c, { type: 'roomErr', reason: 'busy' }); return; }
      ident(c, data); enterRoom(c, makeRoom(newCode(), { roomName: data.roomName, max: data.max, isPublic: data.isPublic })); return;
    }
    case 'enter': {
      const code = clean(data.code, 8).toUpperCase();
      ident(c, data);
      let room = rooms.get(code);
      // the server slept or restarted while you were out there: put your night back up under the same code
      if (!room && data.recreate && /^[A-Z0-9]{4,8}$/.test(code) && roomLeft()) room = makeRoom(code, Object.assign({}, data.recreate, { started: true, legacy: false }));
      if (!room) { send(c, { type: 'roomErr', reason: 'notfound', code }); return; }
      enterRoom(c, room); return;
    }
    case 'leave': leaveRoom(c); send(c, { type: 'left' }); return;
    case 'start': {
      const room = c.room; if (!room || room.host !== c.id || room.started) return;
      room.started = true; toRoom(room, { type: 'start' }); lobby(room); return;
    }
    case 'chat': {
      const room = c.room; if (!room) return;
      const text = clean(data.text, 140); if (!text) return;
      if (text.startsWith('#') && room.host !== c.id) return; // (lines that begin with # are the host's choices, not talk)
      const now = Date.now(); c.chat = Math.min(12, c.chat + (now - c.chatAt) / 700); c.chatAt = now; if (c.chat < 1) return; c.chat--;
      toRoom(room, { type: 'chat', from: c.nm || c.name, text }); return;
    }
    case 'join': {
      // old clients (no rooms) go into the default open night, which is always "started"
      if (!c.room) {
        ident(c, data);
        const room = rooms.get(DEFAULT_ROOM) || makeRoom(DEFAULT_ROOM, { roomName: 'Open night', isPublic: true, started: true, legacy: true });
        if (!enterRoom(c, room)) { send(c, { type: 'full', max: room.max }); c.ws.close(1000, 'full'); return; }
      }
      joinGame(c, data); return;
    }
    case 'update': {
      const room = c.room; if (!room || !c.joined) return;
      if (typeof data.nm === 'string') c.nm = clean(data.nm, 20) || c.nm;
      if (typeof data.lk === 'string' && data.lk !== c.lk) c.lk = clean(data.lk, 400);
      c.lastData = stamp(c, data);
      const ch = data.story && data.story.chapter; if (Number.isInteger(ch) && ch > room.chapter && ch < 100) room.chapter = ch;
      toRoom(room, { type: 'playerUpdate', player: data }, c, true);
      return;
    }
    case 'mineBlock': {
      const room = c.room; if (!room || !c.joined) return;
      stamp(c, data);
      if (REMEMBERED.has(data.action) && data.position) {
        const e = { text: JSON.stringify(data) }; room.edits.push(e); room.editBytes += e.text.length;
        while (room.edits.length > MAX_EDITS || room.editBytes > MAX_EDIT_BYTES) room.editBytes -= room.edits.shift().text.length;
      }
      toRoom(room, data, c, FLEETING.has(data.action) && data.sure !== 1);
      return;
    }
  }
}

// is everybody still there? (two rounds without a sign of life and the place is free again)
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => { if (ws.isAlive === false) { ws.terminate(); return; } ws.isAlive = false; try { ws.ping(); } catch (e) { /* on its way out */ } });
}, 20000);
wss.on('close', () => clearInterval(heartbeat));
wss.on('error', (e) => console.error('Server error:', e));
server.on('clientError', (e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });

/* ---------- staying up, and going down gracefully (Update 7) ----------
   A bad message or a bug in one handler must never take the whole server (and every night on it) down: log it and
   keep going. When Render stops or restarts the service it sends SIGTERM: close every socket with 1012 ("service
   restart") so the games reconnect straight away and recreate their rooms, then exit. */
process.on('uncaughtException', (e) => { console.error('[uncaught]', e && e.stack || e); if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) process.exit(1); }); // (no port, no server: say so and stop)
process.on('unhandledRejection', (e) => console.error('[unhandled rejection]', e && e.stack || e));
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return; shuttingDown = true;
  console.log(`${sig}: closing ${wss.clients.size} connection(s) with 1012 and stopping`);
  wss.clients.forEach((ws) => { try { ws.close(1012, 'service restart'); } catch (e) {} });
  server.close(() => process.exit(0));
  if (server.closeIdleConnections) server.closeIdleConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
