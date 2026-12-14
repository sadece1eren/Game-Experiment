const WebSocket = require('ws');
const port = process.env.PORT || 8080;

const wss = new WebSocket.Server({ port });

// Track connections by a unique id (not by player name) so two tabs that
// happen to pick the same random name, or a slow-closing old connection,
// can never stomp on each other's state in the map.
const connections = new Map(); // id -> { ws, name, lastData }
let nextConnectionId = 1;

console.log(`WebSocket server starting on port ${port}...`);

wss.on('listening', () => {
  console.log(`Server is listening on port ${port}`);
});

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
      console.error('Error parsing message:', err);
      return;
    }
    if (!data || !data.type) return;

    console.log('Received:', data.type, 'from', data.name);

    if (data.type === 'join') {
      connections.set(connectionId, { ws, name: data.name, lastData: data });
      console.log(`${data.name} joined. Total players: ${connections.size}`);

      // Tell everyone else a new player arrived
      broadcast({ type: 'playerJoined', player: data }, ws);

      // Catch the new player up on everyone who was already here instead of
      // making them wait for each peer's next ~100ms update tick
      const existingPlayers = [];
      connections.forEach((conn, id) => {
        if (id !== connectionId && conn.lastData) {
          existingPlayers.push(conn.lastData);
        }
      });
      if (existingPlayers.length > 0) {
        ws.send(JSON.stringify({ type: 'playerList', players: existingPlayers }));
      }
      return;
    }

    // Remember the latest state for this connection (used above for playerList)
    const conn = connections.get(connectionId);
    if (conn) conn.lastData = data;

    if (data.type === 'update') {
      broadcast({ type: 'playerUpdate', player: data }, ws);
      return;
    }

    if (data.type === 'mineBlock' || data.type === 'secretMode') {
      // Exclude the sender: they already applied the action locally,
      // so echoing it back just wastes bandwidth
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
  });

  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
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
