'use strict';
// pvpVC server (zero dependencies). Run: node server.js
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');

const PORT = +process.env.PORT || 8765;
const keyFile = path.join(__dirname, 'key.txt');
let KEY = process.env.VC_KEY || '';
if (!KEY) { try { KEY = fs.readFileSync(keyFile, 'utf8').trim(); } catch (e) {} }
if (!KEY) { KEY = crypto.randomBytes(5).toString('hex'); try { fs.writeFileSync(keyFile, KEY); } catch (e) {} }

let TOPIC = process.env.VC_TOPIC || '';
if (!TOPIC) { try { TOPIC = fs.readFileSync(path.join(__dirname, 'topic.txt'), 'utf8').trim(); } catch (e) {} }
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const BOOT = crypto.randomBytes(4).toString('hex');
let newLinks = [];   // events for the plugin: new links / removed links
const storeFile = path.join(__dirname, 'links.json');
let tokens = {}; // token -> player (lowercase)
try { tokens = JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch (e) {}
function save() { try { fs.writeFileSync(storeFile, JSON.stringify(tokens)); } catch (e) {} }

const codes = new Map();    // pin -> {player, exp}
const pos = new Map();      // player -> [x,y,z]
const world = new Map();    // player -> world name
const byPlayer = new Map(); // player -> session
const hearAll = new Set();
let events = [];
let range = 20;
let nextId = 1;

// ---------- websocket helpers ----------
function frame(op, data) {
  const len = data.length;
  let h;
  if (len < 126) { h = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([h, data]);
}

class Session {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.player = null;
    this.mode = 0; this.level = 0; this.levelAt = 0; this.closed = false;
    this.frag = null; this.fragOp = 0;
    this.id = (nextId++ % 250) + 1;
  }
  send(op, data, droppable) {
    if (this.closed) return;
    if (droppable && this.sock.writableLength > 200000) return; // slow client: drop audio
    try { this.sock.write(frame(op, data)); } catch (e) { this.close(); }
  }
  text(t) { this.send(1, Buffer.from(t, 'utf8'), false); }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.sock.destroy(); } catch (e) {}
    if (this.player && byPlayer.get(this.player) === this) byPlayer.delete(this.player);
  }
}

function onData(s, chunk) {
  s.buf = Buffer.concat([s.buf, chunk]);
  for (;;) {
    const b = s.buf;
    if (b.length < 2) return;
    const fin = !!(b[0] & 0x80), op = b[0] & 15, masked = !!(b[1] & 0x80);
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 1048576) { s.close(); return; }
    const need = off + (masked ? 4 : 0) + len;
    if (b.length < need) return;
    const data = Buffer.from(b.slice(off + (masked ? 4 : 0), need));
    if (masked) { const m = b.slice(off, off + 4); for (let i = 0; i < data.length; i++) data[i] ^= m[i & 3]; }
    s.buf = b.slice(need);
    handleFrame(s, fin, op, data);
  }
}

function handleFrame(s, fin, op, data) {
  if (op === 8) { s.close(); return; }
  if (op === 9) { s.send(10, data, false); return; }
  if (op === 10) return;
  if (op === 1 || op === 2) {
    if (!fin) { s.frag = [data]; s.fragOp = op; return; }
  } else if (op === 0) {
    if (!s.frag) return;
    s.frag.push(data);
    if (!fin) return;
    data = Buffer.concat(s.frag); op = s.fragOp; s.frag = null;
  } else return;
  if (op === 1) onText(s, data.toString('utf8')); else onAudio(s, data);
}

// ---------- session logic ----------
function bind(s, pl) {
  const old = byPlayer.get(pl);
  if (old && old !== s) old.player = null;
  byPlayer.set(pl, s); s.player = pl;
  s.text('ok|' + pl);
  s.text('mode|' + s.mode);
}

function unlinkPlayer(pl, notify) {
  for (const t of Object.keys(tokens)) if (tokens[t] === pl) delete tokens[t];
  newLinks.push('dellink|' + pl);
  save();
  const s = byPlayer.get(pl);
  byPlayer.delete(pl);
  if (s) { s.player = null; if (notify) s.text('need'); }
}

function onText(s, t) {
  const p = t.split('|');
  if (p[0] === 'hello' && p.length >= 2) {
    const pl = tokens[p[1]];
    if (pl) bind(s, pl); else s.text('need');
  } else if (p[0] === 'link' && p.length >= 3) {
    const pin = p[1].trim(), e = codes.get(pin);
    if (e && e.exp >= Date.now()) {
      codes.delete(pin);
      tokens[p[2]] = e.player; save();
      newLinks.push('newlink|' + p[2] + '|' + e.player);
      bind(s, e.player);
      events.push('ev|' + e.player + '|\u00a7aVC linked! Use /vcn /vcf /vcaf in game.');
    } else s.text('bad');
  } else if (p[0] === 'unlink') {
    if (s.player) {
      const pl = s.player;
      events.push('ev|' + pl + '|\u00a7eVC unlinked.');
      unlinkPlayer(pl, true);
    }
  } else if (p[0] === 'mode' && p.length >= 2) {
    const m = parseInt(p[1], 10);
    if (m >= 0 && m <= 2) s.mode = m;
  }
}

function onAudio(a, d) {
  if (!a.player || a.mode !== 0 || d.length < 2) return;
  const n = d.length >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) { const v = d.readInt16LE(2 * i); sum += v * v; }
  const rms = Math.sqrt(sum / n) / 32768;
  a.level = rms > 0.25 ? 5 : rms > 0.15 ? 4 : rms > 0.08 ? 3 : rms > 0.04 ? 2 : rms > 0.015 ? 1 : 0;
  a.levelAt = Date.now();
  const all = hearAll.has(a.player), pa = pos.get(a.player);
  for (const b of byPlayer.values()) {
    if (b === a || b.mode === 2) continue;
    let vol;
    if (all) vol = 1;
    else {
      const pb = pos.get(b.player);
      if (!pa || !pb) continue;
      if (!world.get(a.player) || world.get(a.player) !== world.get(b.player)) continue;
      const dist = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
      if (dist >= range) continue;
      vol = Math.pow(1 - dist / range, 1.5);
    }
    const v = Math.round(vol * 255);
    if (v < 3) continue;
    b.send(2, Buffer.concat([Buffer.from([a.id, v]), d]), true);
  }
}

// ---------- plugin API ----------
function api(body) {
  const now = Date.now();
  const acks = [];
  let wantAll = false, restored = false;
  for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
  for (let line of body.split('\n')) {
    line = line.trim(); if (!line) continue;
    const p = line.split('|'), c = p[0];
    try {
      if (c === 'code' && p.length >= 3) { codes.set(p[2], { player: p[1].toLowerCase(), exp: now + 300000 }); acks.push('codeok|' + p[2]); }
      else if (c === 'unlink' && p.length >= 2) unlinkPlayer(p[1].toLowerCase(), true);
      else if (c === 'mode' && p.length >= 3) {
        const pl = p[1].toLowerCase(), s = byPlayer.get(pl);
        if (s) { s.mode = parseInt(p[2], 10); s.text('mode|' + s.mode); }
        else events.push('ev|' + pl + '|\u00a7cYou are not linked to VC. Type /vc and enter the code in the pvpVC app.');
      } else if (c === 'all' && p.length >= 3) {
        if (p[2] === '1') hearAll.add(p[1].toLowerCase()); else hearAll.delete(p[1].toLowerCase());
      } else if (c === 'pos' && p.length >= 6) {
        const pl = p[1].toLowerCase();
        pos.set(pl, [parseFloat(p[2]), parseFloat(p[3]), parseFloat(p[4])]); world.set(pl, p[5]);
      } else if (c === 'range' && p.length >= 2) range = Math.max(1, parseFloat(p[1]));
      else if (c === 'restore' && p.length >= 3) { if (/^[a-z0-9]+$/i.test(p[1])) { tokens[p[1]] = p[2].toLowerCase(); restored = true; } }
      else if (c === 'syncreq') wantAll = true;
    } catch (e) {}
  }
  if (restored) save();
  let out = 'boot|' + BOOT + '\n';
  out += acks.join('\n'); if (acks.length) out += '\n';
  out += newLinks.join('\n'); if (newLinks.length) out += '\n';
  newLinks = [];
  if (wantAll) out += 'alllinks|' + Object.keys(tokens).map(t => t + ':' + tokens[t]).join(',') + '\n';
  out += events.join('\n'); if (events.length) out += '\n';
  events = [];
  out += 'linked|' + Array.from(byPlayer.keys()).join(',') + '\n';
  for (const [pl, s] of byPlayer) if (s.level > 0 && now - s.levelAt < 500 && s.mode === 0) out += 'lvl|' + pl + '|' + s.level + '\n';
  return out;
}

// ---------- http ----------
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.startsWith('/api')) {
    if (req.headers['x-key'] !== KEY) { res.writeHead(403); res.end('forbidden'); return; }
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size < 262144) chunks.push(c); });
    req.on('end', () => {
      const out = api(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(out);
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('pvpVC server OK');
});

server.on('upgrade', (req, sock) => {
  const k = req.headers['sec-websocket-key'];
  if (!k) { sock.destroy(); return; }
  const acc = crypto.createHash('sha1').update(k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);
  const s = new Session(sock);
  sock.on('data', d => { try { onData(s, d); } catch (e) { s.close(); } });
  sock.on('close', () => s.close());
  sock.on('error', () => s.close());
});

function publishSelf() {
  if (!PUBLIC_URL || !TOPIC) return;
  try { fetch('https://ntfy.sh/' + TOPIC, { method: 'POST', body: PUBLIC_URL }).catch(() => {}); } catch (e) {}
}
if (PUBLIC_URL) { setTimeout(publishSelf, 3000); setInterval(publishSelf, 20 * 60 * 1000); }

server.listen(PORT, () => {
  console.log('pvpVC server listening on port ' + PORT);
  console.log('Plugin key: ' + KEY);
});
