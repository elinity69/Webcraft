// WebCraft relay/signaling server — deploys as a Render Web Service.
// Room-scoped message relay: clients join a room with a 6-char code
// ({t:'join-room', room, id}), every later message is forwarded raw to the
// OTHER members of that room. Game data stays end-to-end (JSON in, JSON out);
// this server only fans frames out. Docs: WebSocket per WHATWG/MDN, ws lib.
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  // Friendly info page: people who open the relay URL directly land here —
  // point them to the actual game instead of showing bare status text.
  if (req.url === '/' || req.url.startsWith('/?') || req.url === '') {
    const GAME = 'https://haibmf.me';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><title>WebCraft Relay</title>
<meta http-equiv="refresh" content="6;url=${GAME}">
<style>body{background:#0d0d14;color:#eee;font-family:monospace;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center}
.box{max-width:560px;padding:32px;border:3px solid #55ff55;background:#1a1a2e}
h1{color:#55ff55;letter-spacing:3px}a{color:#7fff3f}p{line-height:1.6;color:#ccc}</style></head>
<body><div class="box"><h1>WebCraft Relay</h1>
<p>Diese Adresse ist der <b>Verbindungsserver</b> (Relay) für den Multiplayer-Code-Join —<br>Spieler öffnen hier nichts im Browser.</p>
<p><b>Das Spiel spielst du hier:</b><br><a href="${GAME}">${GAME}</a></p>
<p style="color:#8f8">Du wirst in wenigen Sekunden automatisch dorthin weitergeleitet …</p>
</div></body></html>`);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});
// ws docs: permessage-deflate is OFF by default on the server and costs a lot
// of CPU/memory per connection — kept off explicitly. maxPayload covers the
// welcome packet (full edit list of a big world).
// Optional Origin allowlist (RFC 6455 §10.2: servers SHOULD validate Origin to
// stop other websites from using the relay). Comma-separated, e.g.
// ALLOWED_ORIGINS=https://haibmf.me,https://www.haibmf.me — unset = allow all.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_ROOM_SIZE = parseInt(process.env.MAX_ROOM_SIZE || '16', 10);
const MAX_MSGS_PER_SEC = parseInt(process.env.MAX_MSGS_PER_SEC || '400', 10); // 20 Hz pos + batched block frames + chat
const wss = new WebSocketServer({
  server,
  perMessageDeflate: false,
  maxPayload: 64 * 1024 * 1024,
  verifyClient: ALLOWED_ORIGINS.length
    ? (info, cb) => (ALLOWED_ORIGINS.includes(info.origin) ? cb(true) : cb(false, 403, 'Origin not allowed'))
    : undefined,
});

// Membership is keyed by PLAYER ID, not by socket. A client that reconnects
// (network blip, Render instance rotation) joins with the same id: the new
// socket REPLACES the old one silently. The old socket's later 'close' must
// NOT broadcast a 'left' for a player who is still connected — that bogus
// 'left' made the partner despawn the avatar ("one sees the other, the other
// doesn't").
const rooms = new Map(); // room -> Map<playerId, ws>
const SLOW_CONSUMER_BYTES = 1024 * 1024; // drop position frames for a peer that can't keep up

function heartbeat() { this.isAlive = true; }

function leaveRoom(ws, announce) {
  const room = ws.room && rooms.get(ws.room);
  if (!room) return;
  // only the CURRENT socket of a player may remove it from the room
  if (room.get(ws.playerId) === ws) {
    room.delete(ws.playerId);
    if (announce) {
      const msg = JSON.stringify({ t: 'left', id: ws.playerId, name: ws.name || '' });
      for (const peer of room.values()) if (peer.readyState === WebSocket.OPEN) peer.send(msg);
    }
  }
  if (room.size === 0) rooms.delete(ws.room);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.room = null;
  ws.playerId = null;
  ws.on('pong', heartbeat);
  ws.on('error', (err) => console.warn('ws error:', err.message));

  ws.rate = { t: Date.now(), n: 0 };
  ws.on('message', (data, isBinary) => {
    if (isBinary) return; // protocol is JSON text frames only
    // token bucket per second: a flooding client is closed (1008 policy violation)
    const now = Date.now();
    if (now - ws.rate.t >= 1000) { ws.rate.t = now; ws.rate.n = 0; }
    if (++ws.rate.n > MAX_MSGS_PER_SEC) { try { ws.close(1008, 'rate limit'); } catch (e) { } return; }
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'join-room' && msg.room) {
      const roomName = String(msg.room).slice(0, 64);
      const id = String(msg.id || '').slice(0, 32);
      // per-session secret: only the socket that first claimed an id (or its
      // reconnect, which presents the same key) may use it — nobody can kick
      // or impersonate another player by joining with their id
      const key = String(msg.key || '').slice(0, 64);
      if (!id) return;
      if (ws.room && (ws.room !== roomName || ws.playerId !== id)) leaveRoom(ws, true);
      ws.room = roomName; ws.playerId = id; ws.name = String(msg.name || '').slice(0, 24);
      if (!rooms.has(roomName)) rooms.set(roomName, new Map());
      const room = rooms.get(roomName);
      const old = room.get(id);
      if (old && old !== ws && old.sessionKey && old.sessionKey !== key) {
        ws.room = null; ws.playerId = null;
        try { ws.send(JSON.stringify({ t: 'id-taken', room: roomName })); ws.close(1008, 'id taken'); } catch (e) { }
        return;
      }
      ws.sessionKey = key;
      if (!old && room.size >= MAX_ROOM_SIZE) {
        ws.room = null;
        try { ws.send(JSON.stringify({ t: 'room-full', room: roomName })); ws.close(1008, 'room full'); } catch (e) { }
        return;
      }
      room.set(id, ws);
      if (old && old !== ws) {
        old.room = null; // its close handler must not touch the room any more
        try { old.terminate(); } catch (e) { }
      }
      ws.send(JSON.stringify({ t: 'room-joined', room: roomName, peers: [...room.keys()].filter((p) => p !== id) }));
      return;
    }

    const room = ws.room && rooms.get(ws.room);
    if (!room || room.get(ws.playerId) !== ws) return;
    // sender identity is enforced here: a client can only speak as itself
    if (msg._from !== undefined && msg._from !== ws.playerId) return;
    if ((msg.t === 'pos' || msg.t === 'left' || msg.t === 'join') && msg.id !== ws.playerId) return;
    // unicast (handshake replies) → only the addressee; everything else fans out
    if (msg._to) {
      const peer = room.get(String(msg._to));
      if (peer && peer !== ws && peer.readyState === WebSocket.OPEN) peer.send(data, { binary: false });
      return;
    }
    const lossy = msg.t === 'pos'; // superseded by the next snapshot 50 ms later
    for (const peer of room.values()) {
      if (peer === ws || peer.readyState !== WebSocket.OPEN) continue;
      if (lossy && peer.bufferedAmount > SLOW_CONSUMER_BYTES) continue;
      peer.send(data, { binary: false });
    }
  });

  ws.on('close', () => leaveRoom(ws, true));
});

// ws docs "How to detect and close broken connections": ping EVERY client
// (also ones that never joined a room), terminate those that missed a pong
const hb = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(hb));

server.listen(PORT, () => console.log('WebCraft relay listening on :' + PORT));
