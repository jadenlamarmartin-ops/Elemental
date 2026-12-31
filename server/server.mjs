#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
//  ELEMENTAL — multiplayer relay server (backend-only edition)
// ───────────────────────────────────────────────────────────────────────────────
//  This is the BACKEND half of the split deployment. Deploy it to Railway and
//  point a Vercel static deployment of ../client at it. The game client itself
//  (index.html, city kit) lives on Vercel; this server holds ONLY:
//
//    • an embedded MQTT 3.1.1 (QoS 0) broker over WebSocket at /mqtt
//      — the wire protocol is identical to the old monolith server, so the
//        existing client connects unchanged;
//    • room authority: roster (names/teams/order), the match "brain" election,
//      drone fill-in, reconnect grace, server-side chat masking + 11-line
//      history, and the 45 s silent-player prune;
//    • tiny JSON APIs: /api/health, /api/servers, /api/join-random and the
//      /api/translate DeepL proxy (the DeepL key stays on the server side).
//
//  What this server deliberately does NOT do (free-tier RAM/CPU discipline):
//    • it never loads 3D meshes, textures or .glb/.gltf files — visual assets
//      are fetched by the browser straight from Vercel / the GitHub release CDN;
//    • it has NO simulation tick — clients publish their own state (already
//      quantized, 6–14 Hz adaptive) and this server is a pure relay;
//    • it never proxies big binaries — legacy /map/* requests 302-redirect to
//      the GitHub release URL so the 500+ MB map never touches Railway;
//    • it serves NO static files — GET / redirects to the frontend URL.
//
//  Run:      node --max-old-space-size=350 server.mjs
//  Configure (environment variables):
//      PORT=3000  HOST=0.0.0.0
//      FRONTEND_URL=https://elemental.vercel.app     (GET / redirects there)
//      ORIGIN_ALLOWLIST=                             (comma list; empty = allow all)
//      TRANSLATE_URL=                                (Python DeepL proxy service)
//      MQTT_RC_GRACE_MS=90000    PUB_ROOM_CAP=18    PUB_ROOM_COUNT=8    MAX_ROOMS=16
//  Check:    curl -s localhost:3000/api/health
// ═══════════════════════════════════════════════════════════════════════════════

import { createServer } from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── configuration ─────────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const FRONTEND_URL = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
const ORIGIN_ALLOWLIST = String(process.env.ORIGIN_ALLOWLIST || '')
  .split(',').map((s) => s.trim()).filter(Boolean);       // empty → allow every origin
const MAP_CDN_URL = process.env.MAP_CDN_URL
  || 'https://github.com/jadenlamarmartin-ops/Elemental/releases/download/Map/Modern.City.Map.gltf';

const RC_GRACE_MS   = Number(process.env.MQTT_RC_GRACE_MS || 90000);
const PUB_ROOM_CAP  = Math.max(2, Number(process.env.PUB_ROOM_CAP || 18));
const PUB_ROOM_COUNT= Math.max(1, Number(process.env.PUB_ROOM_COUNT || 8));
const MAX_ROOMS     = Math.max(PUB_ROOM_COUNT, Number(process.env.MAX_ROOMS || 16));
const PUB_BO        = 7;                    // score resets before "match end" — rooms never close
const WS_MAX_FRAME  = 512 * 1024;           // avatar chunks ride in ~64 KB publishes
const MAX_SUBS_PER_CONN  = 2;
const MAX_SUBS_PER_TOPIC = PUB_ROOM_CAP + 8;

// Relay CPU guard: only SMALL room messages are JSON-parsed (chat/heartbeat/
// hello/leave — all well under 2 KB). The high-frequency `st` snapshots and
// 64 KB avatar chunks are relayed as opaque bytes; parsing them on a 1 vCPU
// box was the single hottest code path in the old server.
const PARSE_MAX_BYTES = 2048;
// Roster hygiene: an avatar reference is a short URL/id, never raw image data.
const MAX_AVATAR_CHARS = 2048;

// ─── logging: startup, room lifecycle and errors ONLY — nothing inside the
// ─── relay hot path, so a busy room can never flood the log buffer.
const ts = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(`[${ts()}]`, ...a);
const logErr = (...a) => console.error(`[${ts()}]`, ...a);
const fmtBytes = (n) => n >= (1 << 20) ? (n / (1 << 20)).toFixed(1) + ' MiB'
  : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B';

// ─── rooms ─────────────────────────────────────────────────────────────────────
const rooms = new Map();                // room id → room
const PUB_TOPICS = new Map();           // mqtt topic → room
const topicSubs = new Map();            // mqtt topic → Set(wsConn)
const wsConns = new Set();

function makeRoom(id) {
  const topic = 'elem-v1/r/' + id;
  const room = { id, topic, name: 'Modern City ' + id.slice(5),
    players: new Map(), orderSeq: 0, botSeq: 0, chatLog: null };
  rooms.set(id, room);
  PUB_TOPICS.set(topic, room);
  return room;
}

for (let i = 1; i <= PUB_ROOM_COUNT; i++) makeRoom('city-' + String(i).padStart(2, '0'));

let roomSeq = PUB_ROOM_COUNT;           // city-01..08 pre-created; more open on demand
// FIRST-COME-FIRST-SERVED + bounded auto-create: join-random hands back the
// first room with a free seat (oldest first). When EVERY room is at the cap a
// fresh room opens — but only up to MAX_ROOMS, after which joiners get
// { full: true } instead of the server growing without bound.
function createRoom() {
  if (rooms.size >= MAX_ROOMS) return null;
  const n = ++roomSeq;
  const room = makeRoom('city-' + String(n).padStart(2, '0'));
  log(`[room] opened ${room.name} — all existing rooms were full`);
  return room;
}
function firstRoomWithSeat() {
  for (const room of rooms.values()) if (room.players.size < PUB_ROOM_CAP) return room;
  return createRoom();
}
function joinRandomRoom() {
  const room = firstRoomWithSeat();
  if (!room) return { full: true, cap: PUB_ROOM_CAP,
    msg: 'Every public room is at its player cap right now — try again soon.' };
  return { id: room.id, name: room.name, players: room.players.size,
    cap: PUB_ROOM_CAP, full: false };
}

function serversPublicState() {
  const servers = [];
  for (const room of rooms.values()) {
    const humans = [...room.players.values()].filter((p) => !p.bot).length;
    servers.push({ id: room.id, name: room.name, players: humans,
      roster: room.players.size, cap: PUB_ROOM_CAP, full: room.players.size >= PUB_ROOM_CAP,
      map: 'Modern City (cloud)', region: 'this server' });
  }
  return { servers, ts: Date.now() };
}

// EMPTY-ROOM RESET ("destroy" without the ghost-join footgun): when the last
// player leaves, the roster, chat history and counters are wiped so the next
// match starts pristine and nothing accumulates between matches. The room
// OBJECT stays mapped — a client whose socket is still subscribed to the topic
// (e.g. mid-reconnect) must still hit a live room on its next hello, otherwise
// the join is silently dropped and the player hangs in "Finding a server…".
function resetRoomState(room) {
  room.players.clear();
  room.orderSeq = 0;
  room.botSeq = 0;
  room.chatLog = null;
}

// ── websocket framing (RFC 6455, server side) ──────────────────────────────────
function wsEncode(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
const wsSend = (st, buf) => { try { st.socket.write(buf); } catch { /* dying socket */ } };

function wsHandleData(st, chunk) {
  st.buf = Buffer.concat([st.buf, chunk]);
  for (;;) {
    if (st.buf.length < 2) return;
    const b0 = st.buf[0];
    const b1 = st.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) { if (st.buf.length < 4) return; len = st.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (st.buf.length < 10) return; const big = st.buf.readBigUInt64BE(2); if (big > BigInt(WS_MAX_FRAME)) { wsCleanup(st); return; } len = Number(big); off = 10; }
    if (len > WS_MAX_FRAME) { wsCleanup(st); return; }
    const maskLen = masked ? 4 : 0;
    if (st.buf.length < off + maskLen + len) return;
    let payload = st.buf.subarray(off + maskLen, off + maskLen + len);
    if (masked) {
      const mask = st.buf.subarray(off, off + 4);
      const un = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) un[i] = payload[i] ^ mask[i & 3];
      payload = un;
    }
    st.buf = st.buf.subarray(off + maskLen + len);
    if (opcode === 0) {                                  // continuation frame
      st.frags = st.frags ? Buffer.concat([st.frags, payload]) : payload;
      if (fin) { const op = st.fragsOpcode || 2; st.fragsOpcode = null; wsHandleFrame(st, op, st.frags); st.frags = null; }
      continue;
    }
    if (!fin) { st.frags = payload; st.fragsOpcode = opcode; continue; }
    wsHandleFrame(st, opcode, payload);
  }
}

function wsHandleFrame(st, opcode, payload) {
  if (opcode === 8) {                                    // close
    try { st.socket.write(wsEncode(8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0))); } catch { /* ignore */ }
    wsCleanup(st);
    return;
  }
  if (opcode === 9) { wsSend(st, wsEncode(10, payload)); return; }   // ping → pong
  if (opcode === 10) return;                             // pong
  if (opcode === 1 || opcode === 2) mqttHandle(st, payload);         // text/binary → MQTT
}

// ── minimal MQTT 3.1.1 (QoS 0) ─────────────────────────────────────────────────
function mqttVarint(len) {
  const out = [];
  do { let d = len % 128; len = (len / 128) | 0; if (len > 0) d |= 0x80; out.push(d); } while (len > 0);
  return Buffer.from(out);
}
function mqttPacket(type, body, flags = 0) {
  return Buffer.concat([Buffer.from([((type << 4) | (flags & 0x0f)) & 0xff]), mqttVarint(body.length), body]);
}
function mqttPublishFrame(topic, payloadStr) {
  const t = Buffer.from(topic, 'utf8');
  const tl = Buffer.alloc(2); tl.writeUInt16BE(t.length, 0);
  return mqttPacket(3, Buffer.concat([tl, t, Buffer.from(payloadStr, 'utf8')]));
}

function mqttHandle(st, data) {
  st.mbuf = st.mbuf ? Buffer.concat([st.mbuf, data]) : Buffer.from(data);
  let pos = 0;
  for (;;) {
    if (pos >= st.mbuf.length) break;
    const b0 = st.mbuf[pos];
    let rl = 0;
    let mult = 1;
    let i = pos + 1;
    let ok = false;
    for (; i < st.mbuf.length && i - pos < 5; i++) {
      const b = st.mbuf[i];
      rl += (b & 0x7f) * mult; mult *= 128;
      if (!(b & 0x80)) { ok = true; i++; break; }
    }
    if (!ok) break;
    if (st.mbuf.length < i + rl) break;
    try { mqttPacketIn(st, b0 >> 4, b0 & 0x0f, st.mbuf.subarray(i, i + rl)); }
    catch (err) { logErr('[mqtt] packet error:', (err && err.message) || err); }
    pos = i + rl;
  }
  st.mbuf = pos > 0 ? st.mbuf.subarray(pos) : st.mbuf;
}

function mqttPacketIn(st, type, flags, body) {
  if (type === 1) {                                      // CONNECT → CONNACK
    if (body.length < 10 || body[2] !== 0x4d || body[3] !== 0x51 || body[4] !== 0x54 || body[5] !== 0x54) { wsCleanup(st); return; }
    wsSend(st, wsEncode(2, Buffer.from([0x20, 0x02, 0x00, 0x00])));
    return;
  }
  if (type === 8) {                                      // SUBSCRIBE → SUBACK
    if (body.length < 5) return;
    const pid = body.subarray(0, 2);
    const grants = [pid[0], pid[1]];
    let pos = 2;
    while (pos + 2 <= body.length && st.subs.size < MAX_SUBS_PER_CONN) {
      const tl = body.readUInt16BE(pos); pos += 2;
      if (pos + tl > body.length) break;
      const topic = body.subarray(pos, pos + tl).toString('utf8'); pos += tl;
      const qos = pos < body.length ? body[pos] : 0; pos += 1;
      let set = topicSubs.get(topic);
      if (!set) { set = new Set(); topicSubs.set(topic, set); }
      if (set.size >= MAX_SUBS_PER_TOPIC) { grants.push(0x80); continue; }  // refuse: topic full
      set.add(st);
      st.subs.add(topic);
      if (PUB_TOPICS.has(topic)) st.roomId = PUB_TOPICS.get(topic).id;
      grants.push(0x00);                                 // granted QoS 0
    }
    wsSend(st, wsEncode(2, mqttPacket(9, Buffer.from(grants))));
    return;
  }
  if (type === 3) {                                      // PUBLISH → route to topic
    if (body.length < 2) return;
    const tl = body.readUInt16BE(0);
    if (2 + tl > body.length) return;
    const topic = body.subarray(2, 2 + tl).toString('utf8');
    let payload = body.subarray(2 + tl);
    // CHAT GUARD: profanity is masked at the relay — a hand-edited client cannot
    // sneak raw curse text past the room (the client masks too; this is the net).
    // Only runs for SMALL payloads: the 60+ KB avatar chunks and state snapshots
    // skip straight through without a JSON.parse.
    if (PUB_TOPICS.has(topic) && payload.length <= PARSE_MAX_BYTES) {
      try {
        const cm = JSON.parse(payload.toString('utf8'));
        if (cm && cm.t === 'chat' && typeof cm.txt === 'string' && cm.txt) {
          cm.txt = maskChat(cm.txt).slice(0, 120);
          payload = Buffer.from(JSON.stringify(cm));
          const r0 = PUB_TOPICS.get(topic);
          const p0 = st.playerId ? r0.players.get(st.playerId) : null;
          if (!r0.chatLog) r0.chatLog = [];
          r0.chatLog.push({ id: cm.id, name: (p0 && p0.name) || String(cm.id || '').slice(0, 6) || 'Bender',
            txt: cm.txt, lang: cm.lang || null, ts: Date.now() });
          while (r0.chatLog.length > 11) r0.chatLog.shift();
        }
      } catch {}
    }
    const set = topicSubs.get(topic);
    if (set && set.size) {
      const frame = wsEncode(2, mqttPublishFrame(topic, payload.toString('utf8')));
      for (const s of set) if (s !== st) wsSend(s, frame);   // no self-echo: the client skips its own src anyway
    }
    if (PUB_TOPICS.has(topic)) roomSniff(st, topic, payload);
    return;
  }
  if (type === 12) { wsSend(st, wsEncode(2, Buffer.from([0xd0, 0x00]))); return; }  // PINGREQ → PINGRESP
  if (type === 10) {                                     // UNSUBSCRIBE → UNSUBACK + drop the topic
    try {
      let pos = 2;                                       // skip packet id
      while (pos + 2 <= body.length) {
        const tl = body.readUInt16BE(pos); pos += 2;
        if (pos + tl > body.length) break;
        const topic = body.subarray(pos, pos + tl).toString('utf8'); pos += tl;
        st.subs.delete(topic);
        const set = topicSubs.get(topic);
        if (set) { set.delete(st); if (!set.size) topicSubs.delete(topic); }
      }
      wsSend(st, wsEncode(2, mqttPacket(11, Buffer.from([0x00, 0x01]))));
    } catch { /* malformed unsubscribe — ignore */ }
    return;
  }
  if (type === 14) { wsCleanup(st); return; }                          // DISCONNECT
  // everything else (ACKs etc.) — not needed for QoS 0, ignore
}

// ── room authority ──────────────────────────────────────────────────────────────
// ── chat profanity mask (server side) ──
const _PROF = ['fuck','fuk','fck','fux','shit','sh1t','sht','bitch','b1tch','bch','bastard','asshole','arsehole',
  'cunt','kunt','dick','dik','cock','pussy','pussi','twat','slut','whore','hoer','nigger','nigga','faggot','fag',
  'retard','rape','rapist','motherfucker','wanker','wank','prick','bollocks','kys','tramp','skank'];
const _PROFN = _PROF.map((w) => squishProf(w.replace(/[^a-z]/g, '')));
function squishProf(w) { return w.replace(/(.)\1{1,}/g, '$1'); }
function maskChat(raw) {
  // keep non-Latin scripts intact (CJK/Arabic/Cyrillic… chats are translated
  // live by the client) — strip only control chars and zero-width tricks
  let t = String(raw || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const MASK = '#$%&!';
  const out = [];
  for (const tok of t.split(' ')) {
    const norm = tok.toLowerCase()
      .replace(/0/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/[4@]/g, 'a')
      .replace(/[5$]/g, 's').replace(/7/g, 't').replace(/9/g, 'g')
      .replace(/[^a-z]/g, '');
    const squish = squishProf(norm);
    const bad = _PROFN.includes(norm) || _PROFN.includes(squish)
      || (norm.length >= 4 && _PROFN.some((p) => p === norm || p === squish || (p.length >= 4 && squish.includes(p))));
    if (bad) {
      const head = tok.replace(/[^A-Za-z]/g, '')[0] || tok[0];
      out.push(head + MASK.slice(0, Math.max(3, tok.length - 1)));
    } else out.push(tok);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function roomBroadcast(room, obj) {
  const set = topicSubs.get(room.topic);
  if (!set || !set.size) return;
  const frame = wsEncode(2, mqttPublishFrame(room.topic, JSON.stringify(obj)));
  for (const s of set) wsSend(s, frame);
}

function roomSniff(st, topic, payloadBuf) {
  const room = PUB_TOPICS.get(topic);
  if (!room) return;
  // ANY publish from a mapped socket proves that player is alive — refresh
  // lastSeen on EVERY room publish (before the parse gate, so snapshot spam
  // still keeps the roster warm). This used to happen only on 'hello', and the
  // hello loop stops once a match starts, so a 45 s prune silently deleted
  // EVERY player ~45 s into every public match once.
  if (st.playerId) {
    const p = room.players.get(st.playerId);
    if (p) { p.lastSeen = Date.now(); if (p.rc) p.rc = 0; }
  }
  // Relay CPU guard: skip the JSON.parse for anything bigger than a roster/
  // chat/heartbeat message (state snapshots, avatar chunks).
  if (payloadBuf.length > PARSE_MAX_BYTES) return;
  let m;
  try { m = JSON.parse(payloadBuf.toString('utf8')); } catch { return; }
  if (m && m.t === 'hb' && m.id) return;                 // heartbeat — touch handled above, nothing to broadcast
  if (m && m.t === 'hello' && m.id) {
    const known = room.players.get(m.id);
    if (!known) {
      if (room.players.size >= PUB_ROOM_CAP) {
        if (m.auto) {
          // RANDOM JOIN on a room that filled between /api/join-random and this
          // hello. No error: place the joiner in the first room with a free
          // seat (or open a new one) and move their socket subscription there.
          const target = firstRoomWithSeat();
          if (!target) {
            wsSend(st, wsEncode(2, mqttPublishFrame(topic, JSON.stringify({ t: 'roomfull' }))));
            return;
          }
          const oldSet = topicSubs.get(topic);
          if (oldSet) oldSet.delete(st);
          st.subs.delete(topic);
          let tset = topicSubs.get(target.topic);
          if (!tset) { tset = new Set(); topicSubs.set(target.topic, tset); }
          tset.add(st);
          st.subs.add(target.topic);
          st.roomId = target.id;
          st.playerId = m.id;
          target.players.set(m.id, { id: m.id, name: String(m.name || 'Bender').slice(0, 14),
            avatar: typeof m.avatar === 'string' ? m.avatar.slice(0, MAX_AVATAR_CHARS) : null, bot: false, team: null,
            elem: typeof m.elem === 'string' ? m.elem.slice(0, 16) : null,
            order: target.orderSeq++, lastSeen: Date.now(), rc: 0 });
          wsSend(st, wsEncode(2, mqttPublishFrame(topic, JSON.stringify({ t: 'reassign', room: target.id, name: target.name }))));
          log(`[room] ${room.name}: ${String(m.name || m.id).slice(0, 14)} redirected to ${target.name} (full)`);
          roomEmit(target);
          return;
        }
        wsSend(st, wsEncode(2, mqttPublishFrame(topic, JSON.stringify({ t: 'roomfull' }))));
        return;                                           // explicit pick on a full room — inform + relay only
      }
      room.players.set(m.id, { id: m.id, name: String(m.name || 'Bender').slice(0, 14),
        avatar: typeof m.avatar === 'string' ? m.avatar.slice(0, MAX_AVATAR_CHARS) : null, bot: false, team: null,
        elem: typeof m.elem === 'string' ? m.elem.slice(0, 16) : null,
        order: room.orderSeq++, lastSeen: Date.now(), rc: 0 });
      log(`[room] ${room.name}: +${String(m.name || m.id).slice(0, 14)} (${room.players.size} in room)`);
    } else {
      known.name = String(m.name || known.name).slice(0, 14);
      if (typeof m.avatar === 'string' && m.avatar) known.avatar = m.avatar.slice(0, MAX_AVATAR_CHARS);
      if (typeof m.elem === 'string' && m.elem) known.elem = m.elem.slice(0, 16);
      known.lastSeen = Date.now();
      if (known.rc) {
        known.rc = 0;
        log(`[room] ${room.name}: ${known.name} RECONNECTED — seat restored (team kept)`);
      }
    }
    st.playerId = m.id;
    st.roomId = room.id;
    roomEmit(room);
    // hand the joiner the room's chat history DIRECTLY (a private publish on
    // the room topic — no echo to the rest of the room)
    if (room.chatLog && room.chatLog.length) {
      wsSend(st, wsEncode(2, mqttPublishFrame(room.topic, JSON.stringify({ t: 'chat', hist: room.chatLog.slice(-11) }))));
    }
  } else if (m && m.t === 'leave' && m.id) {
    if (room.players.delete(m.id)) {
      log(`[room] ${room.name}: -${String(m.id).slice(0, 14)} (${room.players.size} in room)`);
      roomEmit(room);
      if (room.players.size === 0) {
        resetRoomState(room);
        log(`[room] ${room.name}: room emptied — state reset`);
      }
    }
  }
}

function roomEmit(room) {
  // 1) humans: balanced teams by join order (A, B, A, B …)
  const humans = [...room.players.values()].filter((p) => !p.bot).sort((a, b) => a.order - b.order);
  humans.forEach((p, i) => { p.team = i % 2; });
  // 2) drones: keep a lone bender company; removed as soon as rooms fill with humans
  const bots = [...room.players.values()].filter((p) => p.bot);
  if (humans.length >= 2 || humans.length === 0) {
    for (const b of bots) room.players.delete(b.id);
  } else {
    const bot = bots[0];
    if (!bot) {
      const id = 'drone-' + room.id + '-' + (++room.botSeq);
      room.players.set(id, { id, name: 'CITY DRONE ' + String(room.botSeq).padStart(2, '0'),
        bot: true, team: 1 - humans[0].team, botElem: 'random', botDiff: 2, avatar: null,
        order: room.orderSeq++, lastSeen: Date.now() });
    } else {
      bot.team = 1 - humans[0].team;
    }
  }
  // 3) the "brain" = earliest human still PRESENT — it simulates drones and
  //    drives rounds; migrates automatically when it leaves. Players in
  //    reconnect-grace (rc) never become the brain: their socket is gone.
  const roster = [...room.players.values()].sort((a, b) => a.order - b.order)
    .map((p) => ({ id: p.id, name: p.name, team: p.team, bot: !!p.bot,
      botElem: p.botElem || 'random', botDiff: p.botDiff || 2, avatar: p.avatar || null,
      elem: p.elem || null, rc: !!p.rc }));
  const hostId = humans.length ? (humans.find((h) => !h.rc) || humans[0]).id : '';
  const lobby = { hostId, players: roster, mode: Math.max(2, roster.length), bo: PUB_BO,
    fillBots: false, code: room.id, public: true };
  roomBroadcast(room, { t: 'lobby', lobby });
  roomBroadcast(room, { t: 'start', roster, mode: lobby.mode, bo: PUB_BO, hostId });
}

function roomPrune() {
  const now = Date.now();
  const cutoff = now - 45000;
  for (const room of rooms.values()) {
    let changed = false;
    for (const [id, p] of room.players) {
      if (p.bot) continue;
      // reconnect-grace seats expire on their own; live players expire by silence
      const dead = p.rc ? (now - p.rc > RC_GRACE_MS) : (p.lastSeen < cutoff);
      if (dead) {
        room.players.delete(id); changed = true;
        // tell the room explicitly — without this, peers kept the pruned
        // player's fighter as a permanent ghost statue in the city
        roomBroadcast(room, { t: 'leave', id });
        log(`[room] ${room.name}: pruned ${String(p.name || id).slice(0, 14)} (${p.rc ? 'reconnect grace expired' : 'silent 45s'})`);
      }
    }
    if (changed) roomEmit(room);
    if (room.players.size === 0 && room.chatLog) {
      resetRoomState(room);
      log(`[room] ${room.name}: room emptied — state reset`);
    }
  }
}

// ─── origin policy ─────────────────────────────────────────────────────────────
// Cross-origin WebSocket dials are not blocked by browsers, but a configured
// ORIGIN_ALLOWLIST lets you pin the broker to your Vercel domain. Empty list =
// accept everything (matches the old server; the protocol carries no secrets).
function originAllowed(req) {
  if (!ORIGIN_ALLOWLIST.length) return true;
  const origin = String(req.headers.origin || '');
  return ORIGIN_ALLOWLIST.some((a) => origin === a
    || (a.startsWith('*.') && origin.endsWith(a.slice(1))));
}

function wsUpgrade(req, socket) {
  const pathname = (() => { try { return new URL(req.url, 'http://x').pathname; } catch { return '/'; } })();
  const key = req.headers['sec-websocket-key'];
  if (pathname !== '/mqtt' || !key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !originAllowed(req)) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const st = { socket, buf: Buffer.alloc(0), mbuf: null, frags: null, fragsOpcode: null,
    subs: new Set(), playerId: null, roomId: null, closed: false };
  wsConns.add(st);
  socket.on('data', (chunk) => { try { wsHandleData(st, chunk); } catch (err) { logErr('[ws] frame error:', (err && err.stack) || err); wsCleanup(st); } });
  socket.on('close', () => wsCleanup(st));
  socket.on('error', (err) => { logErr('[ws] socket error:', (err && err.message) || err); wsCleanup(st); });
}

function wsCleanup(st) {
  if (st.closed) return;
  st.closed = true;
  try { st.socket.destroy(); } catch { /* already gone */ }
  for (const t of st.subs) {
    const set = topicSubs.get(t);
    if (set) { set.delete(st); if (!set.size) topicSubs.delete(t); }
  }
  st.subs.clear();
  if (st.roomId && st.playerId) {
    const room = rooms.get(st.roomId);
    const p = room && room.players.get(st.playerId);
    if (p) {
      // RECONNECT GRACE: a dropped socket no longer deletes the player. Their
      // seat (name, team, join order, drones) is HELD for RC_GRACE_MS so the
      // same session id can rejoin mid-match and keep fighting. Peers see the
      // roster flag (rc) and hold the fighter as a ghost meanwhile.
      if (!p.rc) {
        p.rc = Date.now();
        log(`[room] ${room.name}: ~${p.name} dropped — seat held ${Math.round(RC_GRACE_MS / 1000)}s for reconnect`);
        roomEmit(room);
      }
    }
  }
  wsConns.delete(st);
}

// ─── /api/translate — the SECURE DeepL proxy (kept from the monolith) ──────────
async function apiTranslate(req, res) {
  let body = '';
  let tooBig = false;
  req.on('data', (c) => {
    body += c;
    if (body.length > 65536) { tooBig = true; req.destroy(); }
  });
  req.on('end', async () => {
    if (tooBig) return;
    const upstream = process.env.TRANSLATE_URL || '';
    if (!upstream) {
      json(res, 503, { error: 'translation backend not configured — set TRANSLATE_URL' });
      return;
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { json(res, 400, { error: 'invalid JSON body' }); return; }
    const texts = Array.isArray(parsed.texts) ? parsed.texts
      : (typeof parsed.text === 'string' ? [parsed.text] : null);
    if (!texts || !texts.length || texts.length > 50) { json(res, 400, { error: 'text or texts (1..50) required' }); return; }
    const target = String(parsed.target_lang || 'EN-US').slice(0, 12);
    try {
      const ctrl = AbortSignal.timeout(20000);
      const r = await fetch(upstream.replace(/\/+$/, '') + '/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts, target_lang: target }),
        signal: ctrl,
      });
      const out = await r.text();
      res.writeHead(r.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(out);
    } catch (err) {
      json(res, 502, { error: 'translation upstream failed', detail: String((err && err.message) || err) });
    }
  });
}

// ─── HTTP routing (API only — no static files on the backend) ──────────────────
function json(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

async function route(req, res) {
  const p = new URL(req.url, 'http://x').pathname;

  // CORS — the Vercel frontend calls these APIs from another origin.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-None-Match, If-Modified-Since');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (p === '/api/health') {
    const m = process.memoryUsage();
    return json(res, 200, {
      ok: true,
      rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0),
      wsConnections: wsConns.size,
      rss: fmtBytes(m.rss), heapUsed: fmtBytes(m.heapUsed),
      limits: { roomCap: PUB_ROOM_CAP, maxRooms: MAX_ROOMS },
      ts: Date.now(),
    });
  }
  if (p === '/api/servers') return json(res, 200, serversPublicState());
  if (p === '/api/join-random') return json(res, 200, joinRandomRoom());
  if (p === '/api/translate' && req.method === 'POST') return apiTranslate(req, res);
  if (p === '/api/map/status') {
    return json(res, 200, { status: 'redirect', mapUrl: MAP_CDN_URL,
      note: 'the backend no longer proxies the legacy map — clients fetch it straight from the GitHub release CDN' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return; }

  // /  → the game lives on Vercel now
  if (p === '/' || p === '/index.html') {
    if (FRONTEND_URL) { res.writeHead(302, { Location: FRONTEND_URL }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>ELEMENTAL backend</title>'
      + '<body style="background:#0b0d12;color:#cfd6e4;font-family:system-ui;padding:2rem;line-height:1.6">'
      + '<h1>ELEMENTAL backend is running</h1><p>This is the multiplayer relay only.'
      + ' Set <code>FRONTEND_URL</code> to redirect visitors to the game, or check'
      + ' <code>/api/health</code>.</p></body>');
    return;
  }
  // legacy /map/* requests: 302 straight to the GitHub release CDN — the
  // 500+ MB file must never stream through a free-tier container.
  if (p === '/map' || p.startsWith('/map/')) {
    res.writeHead(302, { Location: MAP_CDN_URL, 'Cache-Control': 'public, max-age=3600' });
    res.end();
    return;
  }
  // the city kit is a frontend asset now — point old bookmarks at the CDN redirect too
  if (p.startsWith('/models/') || p.startsWith('/assets/')) {
    json(res, 404, { error: 'visual assets moved to the frontend (Vercel) deployment',
      note: 'the game client fetches them from its own origin' });
    return;
  }
  json(res, 404, { error: 'not found', endpoints: ['/api/health', '/api/servers', '/api/join-random', '/api/translate'] });
}

// ─── server ────────────────────────────────────────────────────────────────────
const server = createServer((req, res) => {
  route(req, res).catch((err) => {
    logErr('[http]', req.method, req.url, '→', (err && err.stack) || err);
    if (!res.headersSent) json(res, 500, { error: 'internal error', detail: String((err && err.message) || err) });
    else res.destroy();
  });
});
server.on('error', (err) => {
  logErr(`[server] cannot listen on ${HOST}:${PORT} — ${(err && err.message) || err}`);
  process.exit(1);
});
server.on('upgrade', wsUpgrade);                      // public-server MQTT broker
setInterval(roomPrune, 10000).unref();                // the only timer: drop silent players

function lanAddresses() {
  const out = [`http://localhost:${PORT}`];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
  }
  return out;
}

server.listen(PORT, HOST, () => {
  const bases = HOST === '0.0.0.0' ? lanAddresses() : [`http://${HOST}:${PORT}`];
  log('─────────────────────────────────────────────────────────────');
  log(' ELEMENTAL — multiplayer relay (backend-only edition)');
  log(`   relay api     : ${bases.map((b) => b + '/api/health').join('   ')}`);
  log(`   mqtt endpoint : ${bases[0].replace(/^http/, 'ws')}/mqtt`);
  log(`   frontend      : ${FRONTEND_URL || '(not set — GET / shows a status page)'}`);
  log(`   public servers: ${bases[0]}/api/servers  (${PUB_ROOM_COUNT} base rooms, cap ${PUB_ROOM_CAP}, max ${MAX_ROOMS})`);
  log(`   reconnect     : dropped players' seats held ${Math.round(RC_GRACE_MS / 1000)}s (MQTT_RC_GRACE_MS)`);
  log(`   origins       : ${ORIGIN_ALLOWLIST.length ? ORIGIN_ALLOWLIST.join(', ') : 'all (set ORIGIN_ALLOWLIST to pin)'}`);
  log('─────────────────────────────────────────────────────────────');
});

function shutdownNow(sig) {
  if (shutdown.closing) return;
  shutdown.closing = true;
  log(`${sig} — closing server…`);
  for (const st of wsConns) { try { st.socket.destroy(); } catch { /* already gone */ } }
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
const shutdown = { closing: false };
process.on('SIGINT', () => shutdownNow('SIGINT'));
process.on('SIGTERM', () => shutdownNow('SIGTERM'));
process.on('unhandledRejection', (err) => logErr('[proc] unhandled rejection:', (err && err.stack) || err));
process.on('uncaughtException', (err) => { logErr('[proc] uncaught exception:', (err && err.stack) || err); process.exit(1); });
