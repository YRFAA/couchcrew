// CouchCrew sync server — relays play/pause/seek, presence, chat, reactions and voice notes
// between everyone in the same room. It never touches the movie itself.
const http = require('http');
const fs = require('fs');
const path = require('path');
const COMPANION = path.join(__dirname, 'public', 'index.html');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const rooms = new Map(); // code -> { clients: Map<ws, member>, state, hostId }

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/join') {
    // Phone companion page — iPhone & Android join the room from the browser
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(COMPANION).pipe(res);
  }
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  res.end(`CouchCrew server is running. Rooms open: ${rooms.size}\n`);
});

const wss = new WebSocketServer({ server, maxPayload: 3 * 1024 * 1024 }); // voice notes up to ~3MB

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg, except) {
  for (const ws of room.clients.keys()) if (ws !== except) send(ws, msg);
}
function members(room) {
  return [...room.clients.values()].map(m => ({ ...m, host: m.id === room.hostId }));
}

wss.on('connection', ws => {
  let room = null;
  let me = null;
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'join') {
      const code = String(msg.room || '').toUpperCase().slice(0, 12);
      if (!code) return;
      if (!rooms.has(code)) rooms.set(code, { clients: new Map(), state: null, hostId: null, title: null });
      room = rooms.get(code);
      me = {
        id: Math.random().toString(36).slice(2, 10),
        name: String(msg.name || 'Guest').slice(0, 24),
        avatar: String(msg.avatar || '🍿').slice(0, 4),
        status: 'watching',
        device: msg.device === 'phone' ? 'phone' : 'desktop',
        // where they're actually watching: laptop (synced), tv / phone-app (manual), chat (not watching)
        watchOn: ['tv', 'phone', 'chat'].includes(msg.watchOn) ? msg.watchOn : (msg.device === 'phone' ? 'phone' : 'laptop'),
        site: String(msg.site || '').slice(0, 30),
        title: '',
      };
      room.clients.set(ws, me);
      if (!room.hostId) room.hostId = me.id;
      send(ws, { type: 'welcome', you: me, room: code, state: room.state, members: members(room), nowPlaying: room.title || null });
      broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null, joined: me.name }, ws);
      return;
    }
    if (!room) return;

    // Keep a little server-side memory so late joiners land at the right spot
    // Phones don't know the exact position, so fill it in from the last known state
    if (['play', 'resume', 'pause', 'recording', 'voice'].includes(msg.type) && typeof msg.time !== 'number' && room.state) {
      msg.time = room.state.time + (room.state.playing ? (Date.now() - room.state.at) / 1000 : 0);
      msg.estimated = true;
    }
    if (['play', 'resume', 'pause', 'recording', 'voice', 'seek', 'heartbeat'].includes(msg.type) && typeof msg.time === 'number') {
      const playing = ['play', 'resume'].includes(msg.type) ? true
        : ['pause', 'recording', 'voice'].includes(msg.type) ? false
        : (msg.playing ?? room.state?.playing ?? false);
      room.state = { playing, time: msg.time, at: Date.now() };
    }
    if (msg.type === 'nowplaying') {
      me.title = String(msg.title || '').slice(0, 120);
      me.site = String(msg.site || me.site || '').slice(0, 30);
      // The room's movie comes from the host, from anyone typing it in, or from the first person to report one
      const before = room.title?.title;
      if (me.title && (msg.manual || me.id === room.hostId || !room.title)) room.title = { title: me.title, site: me.site, by: me.name };
      broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null, titleChanged: room.title?.title !== before });
      return;
    }
    if (msg.type === 'watch') {
      me.watchOn = ['tv', 'phone', 'chat'].includes(msg.watchOn) ? msg.watchOn : me.watchOn;
      broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null, switched: { name: me.name, watchOn: me.watchOn } });
      return;
    }
    if (msg.type === 'status') {
      me.status = String(msg.status || 'watching').slice(0, 20);
      broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null });
      return;
    }

    // Everything else is relayed to the rest of the room, stamped with who sent it
    broadcast(room, { ...msg, from: { id: me.id, name: me.name, avatar: me.avatar }, serverAt: Date.now() }, ws);
  });

  ws.on('close', () => {
    if (!room) return;
    room.clients.delete(ws);
    const code = [...rooms.entries()].find(([, r]) => r === room)?.[0];
    if (room.clients.size === 0) { rooms.delete(code); return; }
    if (room.hostId === me.id) room.hostId = room.clients.values().next().value.id;
    broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null, left: me.name });
  });
});

// Drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`CouchCrew server on :${PORT}`));
