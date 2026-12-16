const http = require('http');
const WebSocket = require('ws');
const port = process.env.PORT || 8080;

// A plain HTTP answer on the same port, so opening the server URL in a
// browser (or Render's health check, or a wake-up ping) gets "OK"
// instead of an error. WebSocket connections work exactly as before.
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`Berkhan: The Game server is running. Players online: ${connections.size}\n`);
});
const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 }); // no giant messages

// Track connections by a unique id (not by player name) so two tabs that
// happen to pick the same random name, or a slow-closing old connection,
// can never stomp on each other's state in the map.
const connections = new Map(); // id -> { ws, name, lastData }
let nextConnectionId = 1;

// World edits (blocks placed or mined, trees chopped) are remembered while
// anyone is online, so a friend who joins late sees the same world.
// Everything else (car, gunshots, thunder, story) is live-only: the story and
// car are in every player's regular update anyway.
const REMEMBERED = new Set(['place', 'mine', 'chop', undefined]); // undefined = old clients' "mine"
const MAX_EDITS = 5000;
let worldEdits = [];

const MAX_PLAYERS = 4;
const DEBUG = process.env.DEBUG === '1'; // logging every message floods Render's logs

server.listen(port, () => console.log(`Server is listening on port ${port}`));

function broadcast(data, exclude) {
  const payload = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (client !== exclude && client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

wss.on('connection', (ws) => {
  const connectionId = nextConnectionId++;
  console.log(`New client connected (#${connectionId})`);

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (message) => {
    let data;
    try {
      data = JSON.parse(message.toString());
    } catch (err) {
      return; // ignore junk
    }
    if (!data || !data.type) return;
    if (DEBUG) console.log('Received:', data.type, 'from', data.name);

    if (data.type === 'join') {
      // The night holds four. A fifth player is told so and plays alone.
      if (!connections.has(connectionId) && connections.size >= MAX_PLAYERS) {
        ws.send(JSON.stringify({ type: 'full', max: MAX_PLAYERS }));
        ws.close(1000, 'full');
        return;
      }
      connections.set(connectionId, { ws, name: data.name, lastData: data });
      // its number in this session: the oldest player hosts the monsters
      ws.send(JSON.stringify({ type: 'welcome', rank: connectionId }));
      console.log(`${data.name} joined. Total players: ${connections.size}`);

      // Tell everyone else a new player arrived
      broadcast({ type: 'playerJoined', player: data }, ws);

      // Catch the new player up on everyone who was already here
      const existingPlayers = [];
      connections.forEach((conn, id) => {
        if (id !== connectionId && conn.lastData) existingPlayers.push(conn.lastData);
      });
      if (existingPlayers.length > 0) {
        ws.send(JSON.stringify({ type: 'playerList', players: existingPlayers }));
      }
      // ...and on every block and tree that changed before they arrived
      worldEdits.forEach((edit) => ws.send(JSON.stringify(edit)));
      return;
    }

    if (data.type === 'update') {
      // Only real player states are kept for the playerList above
      // (before, a block edit could be stored here and show up as a ghost player)
      const conn = connections.get(connectionId);
      if (conn) conn.lastData = data;
      broadcast({ type: 'playerUpdate', player: data }, ws);
      return;
    }

    if (data.type === 'mineBlock') {
      if (REMEMBERED.has(data.action) && data.position) {
        worldEdits.push(data);
        if (worldEdits.length > MAX_EDITS) worldEdits = worldEdits.slice(-MAX_EDITS);
      }
      // Exclude the sender: they already applied the action locally
      broadcast(data, ws);
    }
  });

  ws.on('close', () => {
    const conn = connections.get(connectionId);
    connections.delete(connectionId);
    if (conn && conn.name) {
      console.log(`${conn.name} left. Total players: ${connections.size}`);
      broadcast({ type: 'playerLeft', name: conn.name });
    }
    // Everyone gone: the next session starts with a fresh world
    if (connections.size === 0) worldEdits = [];
  });

  ws.on('error', (error) => {
    console.error('WebSocket error:', error.message);
  });
});

const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => clearInterval(heartbeatInterval));

wss.on('error', (error) => {
  console.error('Server error:', error);
});
