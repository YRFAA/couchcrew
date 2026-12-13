// CouchCrew sync server — relays play/pause/seek, presence, chat, reactions and voice notes
// between everyone in the same room. It never touches the movie itself.
const http = require('http');
const fs = require('fs');
const path = require('path');
const COMPANION = path.join(__dirname, 'public', 'index.html');
const IPHONE_SETUP = path.join(__dirname, 'public', 'iphone.html');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const rooms = new Map(); // code -> { clients: Map<ws, member>, state, hostId }

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/nowplaying') return nowPlayingApi(req, res);
  if (url === '/iphone') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(IPHONE_SETUP).pipe(res);
  }
  if (url === '/' || url === '/join') {
    // Phone companion page — iPhone & Android join the room from the browser
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(COMPANION).pipe(res);
  }
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  res.end(`CouchCrew server is running. Rooms open: ${rooms.size}\n`);
});

// ---------- iPhone Shortcuts: "I'm watching X on Netflix" ----------
// Accepts JSON (POST) or query string (GET): room, name, site, title (title optional)
function nowPlayingApi(req, res) {
  const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); };
  const handle = data => {
    const code = String(data.room || '').trim().toUpperCase().slice(0, 12);
    const name = String(data.name || 'Someone').trim().slice(0, 24) || 'Someone';
    const site = String(data.site || '').trim().slice(0, 30);
    const title = String(data.title || '').trim().slice(0, 120);
    if (!code) return reply(400, { ok: false, error: 'room is required' });
    if (!site && !title) return reply(400, { ok: false, error: 'send a site or a title' });
    if (!rooms.has(code)) rooms.set(code, { clients: new Map(), state: null, hostId: null, title: null });
    const room = rooms.get(code);
    const before = room.title?.title;
    room.title = { title: title || `Something on ${site}`, site, by: name, at: Date.now() };
    room.touched = Date.now();
    for (const m of room.clients.values()) if (m.name.toLowerCase() === name.toLowerCase()) { m.title = room.title.title; if (site) m.site = site; }
    const announce = title ? `🎬 ${name} is watching ${title}${site ? ' on ' + site : ''}` : `📺 ${name} opened ${site}`;
    broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title, titleChanged: room.title.title !== before, announce });
    reply(200, { ok: true, room: code, nowPlaying: room.title, crewOnline: room.clients.size });
  };
  if (req.method === 'GET') return handle(Object.fromEntries(new URL(req.url, 'http://x').searchParams));
  let body = '';
  req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
  req.on('end', () => {
    let data = {};
    try { data = JSON.parse(body || '{}'); } catch { data = Object.fromEntries(new URLSearchParams(body)); }
    handle({ ...Object.fromEntries(new URL(req.url, 'http://x').searchParams), ...data });
  });
}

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
    if (room.clients.size === 0) { if (room.title) room.touched = Date.now(); else rooms.delete(code); return; }
    if (room.hostId === me.id) room.hostId = room.clients.values().next().value.id;
    broadcast(room, { type: 'members', members: members(room), nowPlaying: room.title || null, left: me.name });
  });
});

// Forget empty rooms after 12 hours
setInterval(() => {
  for (const [code, r] of rooms) if (r.clients.size === 0 && Date.now() - (r.touched || 0) > 12 * 3600e3) rooms.delete(code);
}, 600000);

// Drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`CouchCrew server on :${PORT}`));
