'use strict';

// 아르덴의 모험 - lightweight HTTP + WebSocket server (no runtime dependencies)
// Multiplayer scope in this build: shared player presence, position sync, and preset emotes.
// Combat state remains local to each client in this first online milestone.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const WORLD = { width: 3000, height: 3300 };
const MAX_CONNECTIONS = 32;
const MAX_MESSAGE_BYTES = 4096;
const ALLOWED_JOBS = new Set(['무직', '검사', '궁수', '마법사', '도적']);
const ALLOWED_EMOTES = new Map([
  ['hello', '안녕!'],
  ['follow', '이쪽으로!'],
  ['ready', '준비 완료!'],
  ['thanks', '고마워!'],
]);
const rooms = new Map();
const clients = new Set();
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function cleanText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, maxLength);
  return cleaned || fallback;
}

function roomSet(room) {
  let set = rooms.get(room);
  if (!set) rooms.set(room, set = new Set());
  return set;
}

function publicState(peer) {
  const s = peer.state;
  return {
    id: peer.id,
    x: s.x,
    y: s.y,
    dir: s.dir,
    moving: s.moving,
    name: s.name,
    job: s.job,
    level: s.level,
    title: s.title,
    zone: s.zone,
    emote: s.emote,
    emoteUntil: s.emoteUntil,
  };
}

function sendFrame(peer, opcode, payload) {
  if (!peer || peer.closed || peer.socket.destroyed) return;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  peer.socket.write(Buffer.concat([header, data]));
}

function sendJson(peer, obj) {
  sendFrame(peer, 0x1, Buffer.from(JSON.stringify(obj)));
}

function roomSnapshot(room, excludeId = null) {
  const set = rooms.get(room) || new Set();
  const players = [];
  for (const p of set) {
    if (!p.closed && p.id !== excludeId && p.ready) players.push(publicState(p));
  }
  return players;
}

function broadcastRoom(room) {
  const set = rooms.get(room);
  if (!set) return;
  const payload = JSON.stringify({
    type: 'players',
    count: [...set].filter(p => !p.closed && p.ready).length,
    players: roomSnapshot(room),
  });
  for (const p of set) if (p.ready) sendFrame(p, 0x1, Buffer.from(payload));
}

function makeSpawn(room, id) {
  const set = rooms.get(room) || new Set();
  const slot = Math.max(0, [...set].filter(p => p.id !== id && !p.closed).length);
  const angle = slot * 2.399963229728653;
  const radius = 38 + 29 * Math.sqrt(slot);
  return {
    x: Math.max(1310, Math.min(1690, 1500 + Math.cos(angle) * radius)),
    y: Math.max(1680, Math.min(1920, 1800 + Math.sin(angle) * radius)),
  };
}

function handleMessage(peer, raw) {
  let msg;
  try { msg = JSON.parse(raw.toString('utf8')); }
  catch { sendJson(peer, { type: 'error', message: '잘못된 메시지 형식입니다.' }); return; }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

  const now = Date.now();
  if (msg.type === 'hello') {
    const profile = msg.profile || {};
    peer.state.name = cleanText(profile.name, 18, '모험가');
    peer.state.job = ALLOWED_JOBS.has(profile.job) ? profile.job : '무직';
    peer.state.level = Number.isFinite(profile.level) ? Math.max(1, Math.min(9999, Math.floor(profile.level))) : 1;
    peer.state.title = cleanText(profile.title, 18, '');
    peer.ready = true;
    const spawn = makeSpawn(peer.room, peer.id);
    sendJson(peer, {
      type: 'welcome',
      id: peer.id,
      count: [...roomSet(peer.room)].filter(p => p.ready && !p.closed).length,
      spawn,
      players: roomSnapshot(peer.room, peer.id),
    });
    broadcastRoom(peer.room);
    return;
  }

  if (msg.type === 'state') {
    if (!peer.ready) return;
    if (now - peer.lastStateAt < 45) return; // cap each client near 22 state updates/sec
    peer.lastStateAt = now;
    const s = msg.state || {};
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) return;
    const x = Math.max(24, Math.min(WORLD.width - 24, s.x));
    const y = Math.max(24, Math.min(WORLD.height - 24, s.y));
    const zone = cleanText(s.zone, 28, 'lobby');

    // Limit same-zone position changes to a generous walking speed. Zone transitions
    // (lobby <-> private tutorial arena) may reposition the player legitimately.
    const elapsed = Math.max(0.045, (now - (peer.lastPositionAt || now - 100)) / 1000);
    const maxMove = 620 * elapsed + 24;
    if (peer.state.zone === zone && peer.lastPositionAt) {
      const dx = x - peer.state.x;
      const dy = y - peer.state.y;
      const d = Math.hypot(dx, dy);
      if (d > maxMove) {
        const k = maxMove / d;
        peer.state.x += dx * k;
        peer.state.y += dy * k;
      } else {
        peer.state.x = x;
        peer.state.y = y;
      }
    } else {
      peer.state.x = x;
      peer.state.y = y;
    }
    peer.lastPositionAt = now;
    peer.state.dir = Number.isFinite(s.dir) ? Math.max(-Math.PI * 2, Math.min(Math.PI * 2, s.dir)) : 0;
    peer.state.moving = Boolean(s.moving);
    peer.state.zone = zone;
    peer.state.name = cleanText(s.name, 18, peer.state.name || '모험가');
    peer.state.job = ALLOWED_JOBS.has(s.job) ? s.job : peer.state.job;
    peer.state.level = Number.isFinite(s.level) ? Math.max(1, Math.min(9999, Math.floor(s.level))) : peer.state.level;
    peer.state.title = cleanText(s.title, 18, peer.state.title || '');
    broadcastRoom(peer.room);
    return;
  }

  if (msg.type === 'emote') {
    if (!peer.ready || now - peer.lastEmoteAt < 1200) return;
    const text = ALLOWED_EMOTES.get(msg.emote);
    if (!text) return;
    peer.lastEmoteAt = now;
    peer.state.emote = text;
    peer.state.emoteUntil = now + 2400;
    broadcastRoom(peer.room);
    return;
  }

  if (msg.type === 'heartbeat') {
    sendJson(peer, { type: 'heartbeat', at: now });
  }
}

function closePeer(peer) {
  if (!peer || peer.closed) return;
  peer.closed = true;
  clients.delete(peer);
  const set = rooms.get(peer.room);
  if (set) {
    set.delete(peer);
    if (!set.size) rooms.delete(peer.room);
    else broadcastRoom(peer.room);
  }
  try { peer.socket.destroy(); } catch {}
}

function parseFrames(peer, chunk) {
  peer.buffer = Buffer.concat([peer.buffer, chunk]);
  while (peer.buffer.length >= 2 && !peer.closed) {
    const b0 = peer.buffer[0];
    const b1 = peer.buffer[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;
    if (!fin || (b0 & 0x70) !== 0 || !masked) { closePeer(peer); return; }
    if (length === 126) {
      if (peer.buffer.length < 4) return;
      length = peer.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (peer.buffer.length < 10) return;
      const big = peer.buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE_BYTES)) { closePeer(peer); return; }
      length = Number(big);
      offset = 10;
    }
    if (length > MAX_MESSAGE_BYTES) { closePeer(peer); return; }
    if (peer.buffer.length < offset + 4 + length) return;
    const mask = peer.buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(peer.buffer.subarray(offset, offset + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    peer.buffer = peer.buffer.subarray(offset + length);

    if (opcode === 0x8) { sendFrame(peer, 0x8, payload.subarray(0, 2)); closePeer(peer); return; }
    if (opcode === 0x9) { sendFrame(peer, 0xA, payload); continue; }
    if (opcode === 0xA) { peer.lastPongAt = Date.now(); continue; }
    if (opcode !== 0x1) { closePeer(peer); return; }
    handleMessage(peer, payload);
  }
}

function sendHttp(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': contentType.startsWith('text/html') ? 'no-store' : 'public, max-age=300',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/healthz') return sendHttp(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, online: clients.size }));
  if (url.pathname === '/robots.txt') {
    const base = (process.env.PUBLIC_BASE_URL || `https://${req.headers.host || 'localhost'}`).replace(/\/$/, '');
    return sendHttp(res, 200, 'text/plain; charset=utf-8', `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`);
  }
  if (url.pathname === '/api/online') {
    const room = cleanText(url.searchParams.get('room') || 'main', 24, 'main');
    const count = [...(rooms.get(room) || [])].filter(p => p.ready && !p.closed).length;
    return sendHttp(res, 200, 'application/json; charset=utf-8', JSON.stringify({ online: count }));
  }
  if (url.pathname === '/sitemap.xml') {
    const base = (process.env.PUBLIC_BASE_URL || `https://${req.headers.host || 'localhost'}`).replace(/\/$/, '');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/</loc></url><url><loc>${base}/game.html</loc></url></urlset>`;
    return sendHttp(res, 200, 'application/xml; charset=utf-8', xml);
  }

  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return sendHttp(res, 400, 'text/plain; charset=utf-8', 'Bad request'); }
  if (pathname === '/') pathname = '/index.html';
  const target = path.resolve(ROOT, `.${pathname}`);
  if (!target.startsWith(ROOT + path.sep) && target !== path.join(ROOT, 'index.html')) {
    return sendHttp(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return sendHttp(res, 404, 'text/plain; charset=utf-8', 'Not found');
    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': st.size,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': type.startsWith('text/html') ? 'no-store' : 'public, max-age=300',
    });
    fs.createReadStream(target).pipe(res);
  });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy(); return;
  }
  if (clients.size >= MAX_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy(); return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || !req.headers['sec-websocket-version'] || req.headers['sec-websocket-version'] !== '13') {
    socket.destroy(); return;
  }
  const room = cleanText(url.searchParams.get('room') || 'main', 24, 'main').replace(/[^a-zA-Z0-9_-]/g, '') || 'main';
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'));

  const peer = {
    id: crypto.randomUUID(), socket, room, buffer: Buffer.alloc(0), closed: false,
    ready: false, lastStateAt: 0, lastPositionAt: 0, lastEmoteAt: 0, lastPongAt: Date.now(),
    state: { x: 1500, y: 1800, dir: -Math.PI / 2, moving: false, name: '모험가', job: '무직', level: 1, title: '', zone: 'lobby', emote: '', emoteUntil: 0 },
  };
  clients.add(peer);
  roomSet(room).add(peer);
  socket.setNoDelay(true);
  socket.on('data', data => parseFrames(peer, data));
  socket.on('close', () => closePeer(peer));
  socket.on('error', () => closePeer(peer));
  socket.on('end', () => closePeer(peer));
  if (head && head.length) parseFrames(peer, head);
});

const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const peer of clients) {
    if (peer.closed) continue;
    if (now - peer.lastPongAt > 70000) { closePeer(peer); continue; }
    sendFrame(peer, 0x9, Buffer.from('arden'));
  }
}, 30000);

server.listen(PORT, HOST, () => {
  console.log(`Arden Adventure server listening on ${HOST}:${PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const peer of [...clients]) {
    try { sendFrame(peer, 0x8, Buffer.alloc(0)); } catch {}
    closePeer(peer);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
