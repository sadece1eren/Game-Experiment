/* Berkhan: The Game: multiplayer server
   Copyright © 2026 sadece1eren, Bruh Studios. All Rights Reserved.
   This source code is proprietary and confidential. Unauthorized copying, modification, distribution, or use of this software, via any medium, is strictly prohibited without prior written permission from the copyright holder. */
/* Berkhan: The Game — multiplayer server with rooms ("nights").
   Each night is its own world: its own players, story, car and edits. Players can host a night
   (public, listed in the browser, or private, reachable only by its code), browse the public ones,
   or join by code. The host starts the night from the lobby; anyone joining later drops straight in.
   Old copies of the game that just send 'join' land in a default public night, as before. */
const http = require('http');
const WebSocket = require('ws');
const port = process.env.PORT || 8080;

const MAX_PLAYERS = 4;
const MAX_ROOMS = 60;
const MAX_EDITS = 5000;
const DEFAULT_ROOM = 'OPEN';
const REMEMBERED = new Set(['place', 'mine', 'chop', undefined]);
const DEBUG = process.env.DEBUG === '1';

const rooms = new Map(); // code -> room
const conns = new Map(); // id -> { ws, id, name, nm, room, lastData, joined }
let nextId = 1;

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url && req.url.startsWith('/rooms')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ rooms: publicRooms(), online: conns.size }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`Berkhan: The Game server is running. Players online: ${conns.size}. Nights: ${rooms.size}\n`);
});
const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });
server.listen(port, () => console.log(`Server is listening on port ${port}`));

const clean = (s, n) => String(s == null ? '' : s).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += A[Math.floor(Math.random() * A.length)]; if (!rooms.has(c)) return c; }
}
function makeRoom(code, opts) {
  const room = {
    code, name: clean(opts.roomName, 28) || 'A night in the woods', isPublic: opts.isPublic !== false,
    max: Math.max(1, Math.min(MAX_PLAYERS, opts.max | 0 || MAX_PLAYERS)), started: !!opts.started,
    host: null, members: new Set(), edits: [], created: Date.now(), chapter: 0, legacy: !!opts.legacy,
  };
  rooms.set(code, room);
  return room;
}
function members(room) { return [...room.members].map(id => conns.get(id)).filter(Boolean); }
function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function toRoom(room, obj, exceptWs) { const p = JSON.stringify(obj); members(room).forEach(c => { if (c.ws !== exceptWs && c.ws.readyState === WebSocket.OPEN) c.ws.send(p); }); }
function roomInfo(room) {
  const ms = members(room), host = conns.get(room.host);
  return { code: room.code, name: room.name, players: ms.length, max: room.max, started: room.started, chapter: room.chapter, host: host ? (host.nm || host.name) : '', isPublic: room.isPublic };
}
function publicRooms() { return [...rooms.values()].filter(r => r.isPublic && r.members.size > 0).map(roomInfo).sort((a, b) => b.players - a.players); }
function lobby(room) {
  toRoom(room, { type: 'lobby', room: roomInfo(room), players: members(room).map(c => ({ name: c.name, nm: c.nm || c.name, lk: c.lk || '', host: c.id === room.host, ready: c.joined })) });
}

function enterRoom(c, room) {
  if (c.room === room) return true;
  // check it has space BEFORE leaving the night you're in, so a full room doesn't strand you in neither
  if (room.members.size >= room.max) { send(c.ws, { type: 'roomErr', reason: 'full', max: room.max }); if (room.members.size === 0) rooms.delete(room.code); return false; }
  leaveRoom(c);
  room.members.add(c.id); c.room = room; c.joined = false;
  if (room.host == null || !conns.has(room.host)) room.host = c.id;
  send(c.ws, { type: 'room', room: roomInfo(room), you: c.id, host: room.host === c.id });
  lobby(room);
  return true;
}
function leaveRoom(c) {
  const room = c.room; if (!room) return;
  room.members.delete(c.id); c.room = null;
  if (c.joined && c.name) toRoom(room, { type: 'playerLeft', name: c.name });
  c.joined = false;
  if (room.members.size === 0) { rooms.delete(room.code); return; }
  if (room.host === c.id) room.host = Math.min(...room.members); // the oldest player takes over
  lobby(room);
}
// the 'join' that starts streaming your state: catch up on who's here and on the world's edits
function joinGame(c, data) {
  const room = c.room; if (!room) return;
  c.name = clean(data.name, 40) || c.name; c.nm = clean(data.nm, 20) || c.nm; c.lk = clean(data.lk, 80); c.lastData = data; c.joined = true;
  send(c.ws, { type: 'welcome', rank: c.id });
  toRoom(room, { type: 'playerJoined', player: data }, c.ws);
  const others = members(room).filter(o => o !== c && o.joined && o.lastData).map(o => o.lastData);
  if (others.length) send(c.ws, { type: 'playerList', players: others });
  room.edits.forEach(e => send(c.ws, e));
  lobby(room);
}

wss.on('connection', (ws) => {
  const c = { ws, id: nextId++, name: '', nm: '', lk: '', room: null, lastData: null, joined: false };
  conns.set(c.id, c);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { type: 'hello', you: c.id, max: MAX_PLAYERS });

  ws.on('message', (message) => {
    let data; try { data = JSON.parse(message.toString()); } catch (e) { return; }
    if (!data || typeof data.type !== 'string') return;
    if (DEBUG) console.log(data.type, 'from', c.id);
    switch (data.type) {
      case 'list': send(ws, { type: 'rooms', rooms: publicRooms(), online: conns.size }); return;
      case 'create': {
        if (rooms.size >= MAX_ROOMS) { send(ws, { type: 'roomErr', reason: 'busy' }); return; }
        c.nm = clean(data.nm, 20); c.lk = clean(data.lk, 80); c.name = clean(data.name, 40);
        { const room = makeRoom(newCode(), data); if (!enterRoom(c, room) && room.members.size === 0) rooms.delete(room.code); } return;
      }
      case 'enter': {
        const code = clean(data.code, 8).toUpperCase();
        c.nm = clean(data.nm, 20) || c.nm; c.lk = clean(data.lk, 80) || c.lk; c.name = clean(data.name, 40) || c.name;
        let room = rooms.get(code);
        // the server slept or restarted while you were out there: put your night back up under the same code
        if (!room && data.recreate && rooms.size < MAX_ROOMS && /^[A-Z0-9]{4,8}$/.test(code)) room = makeRoom(code, Object.assign({}, data.recreate, { started: true }));
        if (!room) { send(ws, { type: 'roomErr', reason: 'notfound', code }); return; }
        enterRoom(c, room); return;
      }
      case 'leave': leaveRoom(c); send(ws, { type: 'left' }); return;
      case 'start': {
        const room = c.room; if (!room || room.host !== c.id) return;
        room.started = true; toRoom(room, { type: 'start' }); lobby(room); return;
      }
      case 'chat': {
        const room = c.room; if (!room) return;
        const text = clean(data.text, 140); if (!text) return;
        toRoom(room, { type: 'chat', from: c.nm || c.name, text }); return;
      }
      case 'join': {
        // old clients (no rooms) go into the default open night, which is always "started"
        if (!c.room) {
          let room = rooms.get(DEFAULT_ROOM) || makeRoom(DEFAULT_ROOM, { roomName: 'Open night', isPublic: true, started: true, legacy: true });
          if (!enterRoom(c, room)) { send(ws, { type: 'full', max: room.max }); ws.close(1000, 'full'); return; }
        }
        joinGame(c, data); return;
      }
      case 'update': {
        const room = c.room; if (!room || !c.joined) return;
        c.lastData = data;
        if (data.story && typeof data.story.chapter === 'number') room.chapter = Math.max(room.chapter, data.story.chapter);
        toRoom(room, { type: 'playerUpdate', player: data }, ws);
        return;
      }
      case 'mineBlock': {
        const room = c.room; if (!room) return;
        if (REMEMBERED.has(data.action) && data.position) { room.edits.push(data); if (room.edits.length > MAX_EDITS) room.edits = room.edits.slice(-MAX_EDITS); }
        toRoom(room, data, ws);
        return;
      }
    }
  });

  ws.on('close', () => { leaveRoom(c); conns.delete(c.id); });
  ws.on('error', (e) => console.error('WebSocket error:', e.message));
});

const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => { if (ws.isAlive === false) return ws.terminate(); ws.isAlive = false; ws.ping(); });
}, 30000);
wss.on('close', () => clearInterval(heartbeat));
wss.on('error', (e) => console.error('Server error:', e));
