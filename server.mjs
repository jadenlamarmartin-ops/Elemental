#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
//  ELEMENTAL — multiplayer game server with cloud-sourced city map
// ───────────────────────────────────────────────────────────────────────────────
//  • On startup, dynamically fetches the Modern City map (GLTF, ~548 MB) from
//    the GitHub release below into ./cache/ — resumable (Range), SHA-256
//    verified, retried with backoff. The game stays playable while it runs.
//  • Serves the game client HTML at / so every player boots from this origin.
//  • Streams the cached map to every connected client at
//    /map/Modern.City.Map.gltf (Range + ETag/304 support). Host and guests all
//    pull the identical city from the cloud — multiplayer "just works".
//  • Fetch errors are graceful: the server still boots and serves the game,
//    clients get a clean JSON 503 + Retry-After on the map endpoint, live
//    status at /api/map/status, and the download keeps retrying in background.
//
//  Run:      node server.mjs
//  Configure (optional environment variables):
//      PORT=3000  HOST=0.0.0.0
//      MAP_URL=https://github.com/jadenlamarmartin-ops/Elemental/releases/download/Map/Modern.City.Map.gltf
//      MAP_SHA256=06482388e23035c95d4d51251066023140b405eaf07f9789c665fe45c4c432eb
//                 (digest of the release asset; set to "skip" to disable the check)
//      CLIENT_HTML=./index.html     (the game file to serve at /)
//      CACHE_DIR=./cache
//      MAP_PRELOAD=0        (skip the startup download)
//      MAP_ATTEMPTS / MAP_TIMEOUT_MS / MAP_RETRY_MS / MAP_BACKOFF_MS
//  Check:    curl -s localhost:3000/api/map/status
//            curl -sI localhost:3000/map/Modern.City.Map.gltf
// ═══════════════════════════════════════════════════════════════════════════════

import { createServer } from 'node:http';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { stat, mkdir, rename, unlink, readFile, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ─── configuration ─────────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));

const MAP_URL = process.env.MAP_URL
  || 'https://github.com/jadenlamarmartin-ops/Elemental/releases/download/Map/Modern.City.Map.gltf';

const MAP_NAME = decodeURIComponent(new URL(MAP_URL).pathname.split('/').pop() || 'Modern.City.Map.gltf');
const MAP_SHA256 = (process.env.MAP_SHA256
  || '06482388e23035c95d4d51251066023140b405eaf07f9789c665fe45c4c432eb').trim().toLowerCase();
const VERIFY = MAP_SHA256 !== 'skip' && /^[0-9a-f]{64}$/.test(MAP_SHA256);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';          // reachable by LAN clients
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(HERE, 'cache'));
const MAP_PATH = path.join(CACHE_DIR, MAP_NAME);
const PART_PATH = MAP_PATH + '.part';                // in-flight download (resumable)
const SIDECAR_PATH = MAP_PATH + '.sha256';           // "<sha256>  <size>" of a verified cache
const PRELOAD = process.env.MAP_PRELOAD !== '0';

const DL_ATTEMPTS = Number(process.env.MAP_ATTEMPTS || 5);
const DL_TIMEOUT_MS = Number(process.env.MAP_TIMEOUT_MS || 30 * 60_000);   // whole-download cap
const RETRY_MS = Number(process.env.MAP_RETRY_MS || 5 * 60_000);           // background re-try gap
const DL_BACKOFF_MS = (process.env.MAP_BACKOFF_MS || '2000,5000,15000,30000,60000')
  .split(',').map((s) => Number(s.trim()) || 5000);

const CLIENT_HTML = findClientHtml();

// ─── logging helpers ───────────────────────────────────────────────────────────
const ts = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(`[${ts()}]`, ...a);
const logErr = (...a) => console.error(`[${ts()}]`, ...a);
const fmtBytes = (n) => n >= (1 << 30) ? (n / (1 << 30)).toFixed(2) + ' GiB'
  : n >= (1 << 20) ? (n / (1 << 20)).toFixed(1) + ' MiB'
  : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findClientHtml() {
  // index.html is the one and only game filename (matches the Elemental repo on GitHub);
  // CLIENT_HTML env can still point somewhere else if you ever need to.
  const candidates = [
    process.env.CLIENT_HTML,
    path.join(HERE, 'index.html'),
  ].filter(Boolean);
  for (const c of candidates) { try { if (statSync(c).isFile()) return c; } catch { /* keep looking */ } }
  return null;
}

// ─── map state (visible at /api/map/status) ────────────────────────────────────
const mapState = {
  status: 'idle',          // idle | downloading | ready | error
  note: null,              // e.g. "verifying cache"
  bytes: 0,
  total: 0,
  attempts: 0,
  error: null,
  sha256: null,
  startedAt: null,
  readyAt: null,
};
const setPatch = (p) => Object.assign(mapState, p);

function publicState() {
  return {
    map: MAP_NAME,
    mapUrl: MAP_URL,
    servePath: `/map/${MAP_NAME}`,
    status: mapState.status,
    note: mapState.note,
    bytes: mapState.bytes,
    total: mapState.total,
    progress: mapState.total ? Math.min(1, mapState.bytes / mapState.total) : null,
    attempts: mapState.attempts,
    error: mapState.error,
    sha256: mapState.sha256,
    clientHtml: CLIENT_HTML ? path.basename(CLIENT_HTML) : null,
    readyAt: mapState.readyAt,
  };
}

// ─── small fs helpers ──────────────────────────────────────────────────────────
const safeStat = (p) => stat(p).catch(() => null);
const safeRead = (p) => readFile(p, 'utf8').catch(() => null);
async function forceUnlink(p) { try { await unlink(p); } catch { /* already gone */ } }

class HashTap extends Transform {
  constructor() { super(); this.hash = crypto.createHash('sha256'); }
  _transform(chunk, _enc, cb) { this.hash.update(chunk); cb(null, chunk); }
}
async function sha256File(p) {
  const tap = new HashTap();
  await pipeline(createReadStream(p), tap);
  return tap.hash.digest('hex');
}

// ─── shutdown plumbing ─────────────────────────────────────────────────────────
const shutdown = { controller: new AbortController(), closing: false };

// ─── map acquisition: cache check → resumable download → retries ──────────────
let ensuring = null;
let retryTimer = null;

function scheduleRetry(why) {
  if (shutdown.closing) return;
  logErr(`[map] background retry in ${Math.round(RETRY_MS / 1000)}s (${why})`);
  retryTimer = setTimeout(() => { retryTimer = null; runEnsure(); }, RETRY_MS);
  retryTimer.unref?.();
}

function runEnsure() {
  if (ensuring) return ensuring;                    // single-flight
  ensuring = ensureMapOnce()
    .catch((err) => {                               // surprises before/around the download loop
      setPatch({ status: 'error', error: String((err && err.message) || err) });
      logErr('[map] ensure failed:', (err && err.stack) || err);
      scheduleRetry('ensure failed');
    })
    .finally(() => { ensuring = null; });
  return ensuring;
}

async function ensureMapOnce() {
  const expectedSha = VERIFY ? MAP_SHA256 : null;

  // 1) already cached?
  const st = await safeStat(MAP_PATH);
  if (st && st.size > 0) {
    const side = String(await safeRead(SIDECAR_PATH) || '').trim().split(/\s+/); // ["<sha>", "<size>"]
    const sideSha = side[0] || null;
    const sideSize = Number(side[1]) || 0;
    if (sideSha && sideSize === st.size && (!expectedSha || sideSha === expectedSha)) {
      setPatch({ status: 'ready', note: null, bytes: st.size, total: st.size, sha256: sideSha, error: null, readyAt: Date.now() });
      log(`[map] ready from cache: ${MAP_PATH} (${fmtBytes(st.size)})`);
      return;
    }
    // cache exists but was never verified — hash it once and record the sidecar
    setPatch({ status: 'downloading', note: 'verifying cache', bytes: 0, total: st.size });
    log(`[map] verifying cached map (${fmtBytes(st.size)})…`);
    const sha = await sha256File(MAP_PATH);
    if (!expectedSha || sha === expectedSha) {
      await writeFile(SIDECAR_PATH, `${sha}  ${st.size}\n`, 'utf8');
      setPatch({ status: 'ready', note: null, bytes: st.size, total: st.size, sha256: sha, error: null, readyAt: Date.now() });
      log(`[map] cache verified — sha256=${sha.slice(0, 12)}…`);
      return;
    }
    logErr('[map] cached map FAILED the SHA-256 integrity check — deleting and redownloading.');
    logErr(`[map]   got      ${sha}`);
    logErr(`[map]   expected ${expectedSha}`);
    logErr('[map]   (if you replaced the release asset, set MAP_SHA256=<new digest> or MAP_SHA256=skip)');
    await forceUnlink(MAP_PATH);
    await forceUnlink(SIDECAR_PATH);
  }

  // 2) download it (start-up fetch; retries inside)
  await downloadMap(expectedSha);
}

async function downloadMap(expectedSha) {
  await mkdir(CACHE_DIR, { recursive: true });
  if (!mapState.startedAt) setPatch({ startedAt: Date.now() });

  let lastErr = null;
  for (let attempt = 1; attempt <= DL_ATTEMPTS; attempt++) {
    setPatch({ status: 'downloading', note: 'fetching from GitHub', attempts: attempt, error: null });
    log(`[map] fetch attempt ${attempt}/${DL_ATTEMPTS}: ${MAP_URL}`);
    try {
      const { size, sha } = await downloadAttempt(expectedSha);
      await rename(PART_PATH, MAP_PATH);                       // atomic publish
      await writeFile(SIDECAR_PATH, `${sha}  ${size}\n`, 'utf8');
      setPatch({ status: 'ready', note: null, bytes: size, total: size, sha256: sha, error: null, readyAt: Date.now() });
      log(`[map] ✔ ${MAP_NAME} ready: ${fmtBytes(size)}  sha256=${sha.slice(0, 12)}…`);
      log(`[map]   now serving every connected client at /map/${MAP_NAME}`);
      return;
    } catch (err) {
      lastErr = err;
      logErr(`[map] attempt ${attempt} failed: ${(err && err.message) || err}`);
      if (shutdown.closing) { logErr('[map] shutdown — stopping retries.'); break; }
      if (attempt < DL_ATTEMPTS) {
        const wait = DL_BACKOFF_MS[Math.min(attempt - 1, DL_BACKOFF_MS.length - 1)];
        log(`[map] retrying in ${Math.round(wait / 1000)}s…`);
        await sleep(wait);
        if (shutdown.closing) break;
      }
    }
  }

  // graceful degradation: the game keeps running, the map endpoint says 503
  setPatch({ status: 'error', error: String((lastErr && lastErr.message) || lastErr) });
  logErr(`[map] ✖ could not fetch ${MAP_NAME} after ${DL_ATTEMPTS} attempts: ${mapState.error}`);
  logErr('[map]   the game is still served — /map/' + MAP_NAME + ' answers 503 until the download succeeds.');
  scheduleRetry('map still missing');
}

async function downloadAttempt(expectedSha) {
  const part = await safeStat(PART_PATH);
  const resumeBytes = part && part.size > 0 ? part.size : 0;

  const signal = AbortSignal.any([shutdown.controller.signal, AbortSignal.timeout(DL_TIMEOUT_MS)]);
  const headers = { 'user-agent': 'elemental-map-server/3.3 (+node)' };
  if (resumeBytes > 0) headers.range = `bytes=${resumeBytes}-`;
  log(`[map]   ${resumeBytes > 0 ? `resuming from ${fmtBytes(resumeBytes)}` : 'fresh download'}`);

  const res = await fetch(MAP_URL, { headers, redirect: 'follow', signal });

  // GitHub ignored our Range and would restart from zero → truncate the part
  const mode = res.status === 200 && resumeBytes > 0 ? 'truncate' : (resumeBytes > 0 ? 'append' : 'fresh');

  if (res.status === 416) {
    // the .part is at/after the end of the remote resource — maybe it IS complete
    const head = await fetch(MAP_URL, { method: 'HEAD', redirect: 'follow', signal });
    const total = Number(head.headers.get('content-length') || 0);
    if (total && resumeBytes === total) {
      log('[map]   .part already complete — verifying instead of redownloading');
      const sha = await sha256File(PART_PATH);
      if (expectedSha && sha !== expectedSha) throw new Error('resumed part failed SHA-256 check');
      return { size: resumeBytes, sha };
    }
    await forceUnlink(PART_PATH);
    throw new Error(`HTTP 416 (local part ${resumeBytes}B vs remote ${total || '?'}B) — restarting`);
  }
  if (res.status !== 200 && res.status !== 206) {
    throw new Error(`HTTP ${res.status} ${res.statusText} from ${res.url || MAP_URL}`);
  }

  const total = res.status === 206
    ? Number(String(res.headers.get('content-range') || '').split('/')[1]) || 0
    : Number(res.headers.get('content-length') || 0);

  const ws = createWriteStream(PART_PATH, { flags: mode === 'append' ? 'a' : 'w' });
  const hash = crypto.createHash('sha256');
  if (mode === 'append') {
    // seed the digest with the already-downloaded prefix so the final hash
    // covers the WHOLE file — otherwise every resume would fail the sha check
    await new Promise((resolve, reject) => {
      const prefix = createReadStream(PART_PATH);
      prefix.on('data', (c) => hash.update(c));
      prefix.on('error', reject);
      prefix.on('end', resolve);
    });
  }
  let n = 0;                                            // bytes received this attempt
  let nextMark = 64 << 20;                              // progress log every 64 MiB
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      n += chunk.length;
      if (n >= nextMark) {
        nextMark += 64 << 20;
        const done = mode === 'append' ? resumeBytes + n : n;
        log(`[map]   ${fmtBytes(done)}${total ? ' / ' + fmtBytes(total) : ''} (${Math.round((done / (total || done)) * 100)}%)`);
        setPatch({ bytes: done, total: total || done });
      }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(res.body), tap, ws);
  } catch (err) {
    // keep the .part file — the next attempt resumes from where we stopped
    logErr(`[map]   stream interrupted at ${fmtBytes(mode === 'append' ? resumeBytes + n : n)} — .part kept for resume`);
    throw err;
  }

  const finalSize = mode === 'append' ? resumeBytes + n : n;
  if (total && finalSize !== total) throw new Error(`size mismatch: got ${finalSize}B, expected ${total}B`);
  const sha = hash.digest('hex');
  if (expectedSha && sha !== expectedSha) {
    await forceUnlink(PART_PATH);
    throw new Error(`SHA-256 mismatch: got ${sha}, expected ${expectedSha}`);
  }
  setPatch({ bytes: finalSize, total: total || finalSize });
  return { size: finalSize, sha };
}

// ─── HTTP plumbing ─────────────────────────────────────────────────────────────
function json(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start;
  let end;
  if (m[1] === '') {                                   // suffix range: last N bytes
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) return 'invalid';
  return { start, end };
}

async function route(req, res) {
  const p = new URL(req.url, 'http://x').pathname;

  // CORS — the map is cloud content for every connected client, whatever origin
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, X-Map-State, Retry-After');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return; }

  if (p === '/' || p === '/index.html') return serveGame(req, res);
  if (p === '/healthz') return json(res, 200, { ok: true, map: publicState() });
  if (p === '/api/servers') return json(res, 200, serversPublicState());
  if (p === '/api/join-random') return json(res, 200, joinRandomRoom());
  if (p === '/api/map/status') return json(res, 200, publicState());
  if (p === '/map') { res.writeHead(302, { Location: `/map/${MAP_NAME}` }); res.end(); return; }
  if (p === `/map/${MAP_NAME}`) return serveMap(req, res);
  json(res, 404, { error: 'not found', endpoints: { game: '/', map: `/map/${MAP_NAME}`, status: '/api/map/status' } });
}

async function serveGame(req, res) {
  if (!CLIENT_HTML) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>ELEMENTAL server</title>
<body style="background:#0b0d12;color:#cfd6e4;font-family:system-ui;padding:2rem;line-height:1.6">
<h1>ELEMENTAL server is running</h1>
<p>Map endpoint: <code>/map/${MAP_NAME}</code> — status: <code>/api/map/status</code></p>
<p>No game client found. Drop <code>index.html</code> next to <code>server.mjs</code>
(or start with <code>CLIENT_HTML=/path/to/game.html node server.mjs</code>).</p></body>`);
    return;
  }
  const st = await stat(CLIENT_HTML);
  const etag = `W/"${st.size.toString(16)}-${Number(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',                       // game updates reach players immediately
    ETag: etag,
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(CLIENT_HTML).on('error', () => res.destroy()).pipe(res);
}

async function serveMap(req, res) {
  // graceful degradation while the cloud map is not ready (or is being re-fetched)
  if (mapState.status !== 'ready') {
    json(res, 503, publicState(), {
      'Retry-After': String(Math.max(5, Math.ceil(RETRY_MS / 1000))),
      'X-Map-State': mapState.status,
    });
    return;
  }
  let st;
  try { st = await stat(MAP_PATH); }
  catch {
    logErr('[map] cache file vanished — refetching from GitHub');
    setPatch({ status: 'idle', readyAt: null, sha256: null });
    runEnsure();
    json(res, 503, publicState(), { 'Retry-After': '5', 'X-Map-State': 'refetching' });
    return;
  }

  const etag = `"${mapState.sha256 || `${st.size.toString(16)}-${Number(st.mtimeMs).toString(16)}`}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return; }

  const base = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=604800, immutable',
    ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
    'Content-Disposition': `inline; filename="${MAP_NAME}"`,
    'X-Map-State': 'ready',
  };
  const range = parseRange(req.headers.range, st.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Accept-Ranges': 'bytes' });
    res.end();
    return;
  }
  if (range) {
    const { start, end } = range;
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') { res.end(); return; }
    const rs = createReadStream(MAP_PATH, { start, end }).on('error', () => res.destroy());
    rs.pipe(res);
    return;
  }
  res.writeHead(200, { ...base, 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return; }
  const rs = createReadStream(MAP_PATH).on('error', () => res.destroy());
  rs.pipe(res);
}


// ─── public "cloud servers": built-in MQTT broker + room authority ─────────────
// The game client already ships an MQTT-over-WebSocket relay transport
// (OnlineSession). Instead of pointing it at a public broker, public servers
// point it HERE: server.mjs hosts the rooms, owns the roster (names, teams,
// drones), assigns the match "brain" (the client that simulates bots + drives
// rounds) and re-syncs everyone with lobby + start broadcasts. Nobody owns a
// room — joining is server-mediated, rooms persist across players.
// Wire format is minimal MQTT 3.1.1 (QoS 0): CONNECT/CONNACK, SUBSCRIBE/SUBACK,
// PUBLISH routing, PINGREQ/PINGRESP, DISCONNECT.

const PUB_ROOM_COUNT = 8;
const PUB_ROOM_CAP = 18;
const PUB_BO = 7;                       // score resets before "match end" — rooms never close
const WS_MAX_FRAME = 512 * 1024;        // avatar chunks ride in ~64 KB publishes
const MAX_SUBS_PER_CONN = 2;
const MAX_SUBS_PER_TOPIC = PUB_ROOM_CAP + 8;

const rooms = new Map();                // room id → room
const PUB_TOPICS = new Map();           // mqtt topic → room
const topicSubs = new Map();            // mqtt topic → Set(wsConn)
const wsConns = new Set();

for (let i = 1; i <= PUB_ROOM_COUNT; i++) {
  const id = 'city-' + String(i).padStart(2, '0');
  const topic = 'elem-v1/r/' + id;
  const room = { id, topic, name: 'Modern City ' + String(i).padStart(2, '0'),
    players: new Map(), orderSeq: 0, botSeq: 0 };
  rooms.set(id, room);
  PUB_TOPICS.set(topic, room);
}

let roomSeq = PUB_ROOM_COUNT;           // city-01..08 pre-created; more open on demand
// FIRST-COME-FIRST-SERVED + AUTO-CREATE: join-random hands back the first room
// with a free seat (oldest first). When EVERY room is at the cap, a fresh room
// opens instead of turning joiners away. Node's single event loop serializes
// concurrent requests and hellos, so placement order == arrival order and a
// burst of joiners can never error out.
function createRoom() {
  const n = ++roomSeq;
  const id = 'city-' + String(n).padStart(2, '0');
  const topic = 'elem-v1/r/' + id;
  const room = { id, topic, name: 'Modern City ' + String(n).padStart(2, '0'),
    players: new Map(), orderSeq: 0, botSeq: 0 };
  rooms.set(id, room);
  PUB_TOPICS.set(topic, room);
  log(`[room] opened ${room.name} — all existing rooms were full`);
  return room;
}
function firstRoomWithSeat() {
  for (const room of rooms.values()) if (room.players.size < PUB_ROOM_CAP) return room;
  return createRoom();
}
function joinRandomRoom() {
  const room = firstRoomWithSeat();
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
    // body = [lenHi, lenLo, 'M','Q','T','T', level, flags, keepHi, keepLo, clientId…]
    if (body.length < 10 || body[2] !== 0x4d || body[3] !== 0x51 || body[4] !== 0x54 || body[5] !== 0x54) { wsCleanup(st); return; }
    wsSend(st, wsEncode(2, Buffer.from([0x20, 0x02, 0x00, 0x00])));  // WS frame carrying full MQTT CONNACK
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
    const payload = body.subarray(2 + tl);
    const set = topicSubs.get(topic);
    if (set && set.size) {
      const frame = wsEncode(2, mqttPublishFrame(topic, payload.toString('utf8')));
      for (const s of set) if (s !== st) wsSend(s, frame);   // no self-echo: the client skips its own src anyway
    }
    if (PUB_TOPICS.has(topic)) roomSniff(st, topic, payload.toString('utf8'));
    return;
  }
  if (type === 12) { wsSend(st, wsEncode(2, Buffer.from([0xd0, 0x00]))); return; }  // PINGREQ → PINGRESP
  if (type === 14) { wsCleanup(st); return; }                          // DISCONNECT
  // everything else (ACKs etc.) — not needed for QoS 0, ignore
}

// ── room authority ──────────────────────────────────────────────────────────────
function roomBroadcast(room, obj) {
  const set = topicSubs.get(room.topic);
  if (!set || !set.size) return;
  const frame = wsEncode(2, mqttPublishFrame(room.topic, JSON.stringify(obj)));
  for (const s of set) wsSend(s, frame);
}

function roomSniff(st, topic, payloadStr) {
  const room = PUB_TOPICS.get(topic);
  if (!room) return;
  let m;
  try { m = JSON.parse(payloadStr); } catch { return; }
  if (m && m.t === 'hello' && m.id) {
    const known = room.players.get(m.id);
    if (!known) {
      if (room.players.size >= PUB_ROOM_CAP) {
        if (m.auto) {
          // RANDOM JOIN on a room that filled between /api/join-random and this
          // hello. No error: place the joiner in the first room with a free
          // seat (or open a new one) and move their socket subscription there.
          const target = firstRoomWithSeat();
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
            avatar: typeof m.avatar === 'string' ? m.avatar : null, bot: false, team: null,
            order: target.orderSeq++, lastSeen: Date.now() });
          wsSend(st, wsEncode(2, mqttPublishFrame(topic, JSON.stringify({ t: 'reassign', room: target.id, name: target.name }))));
          log(`[room] ${room.name}: ${String(m.name || m.id).slice(0, 14)} redirected to ${target.name} (full)`);
          roomEmit(target);
          return;
        }
        wsSend(st, wsEncode(2, mqttPublishFrame(topic, JSON.stringify({ t: 'roomfull' }))));
        return;                                           // explicit pick on a full room — inform + relay only
      }
      room.players.set(m.id, { id: m.id, name: String(m.name || 'Bender').slice(0, 14),
        avatar: typeof m.avatar === 'string' ? m.avatar : null, bot: false, team: null,
        order: room.orderSeq++, lastSeen: Date.now() });
      log(`[room] ${room.name}: +${String(m.name || m.id).slice(0, 14)} (${room.players.size} in room)`);
    } else {
      known.name = String(m.name || known.name).slice(0, 14);
      if (typeof m.avatar === 'string' && m.avatar) known.avatar = m.avatar;
      known.lastSeen = Date.now();
    }
    st.playerId = m.id;
    st.roomId = room.id;
    roomEmit(room);
  } else if (m && m.t === 'leave' && m.id) {
    if (room.players.delete(m.id)) {
      log(`[room] ${room.name}: -${String(m.id).slice(0, 14)} (${room.players.size} in room)`);
      roomEmit(room);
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
  // 3) the "brain" = earliest human still present — it simulates drones and
  //    drives rounds; migrates automatically when it leaves
  const roster = [...room.players.values()].sort((a, b) => a.order - b.order)
    .map((p) => ({ id: p.id, name: p.name, team: p.team, bot: !!p.bot,
      botElem: p.botElem || 'random', botDiff: p.botDiff || 2, avatar: p.avatar || null }));
  const hostId = humans.length ? humans[0].id : '';
  const lobby = { hostId, players: roster, mode: Math.max(2, roster.length), bo: PUB_BO,
    fillBots: false, code: room.id, public: true };
  roomBroadcast(room, { t: 'lobby', lobby });
  roomBroadcast(room, { t: 'start', roster, mode: lobby.mode, bo: PUB_BO, hostId });
}

function roomPrune() {
  const cutoff = Date.now() - 45000;
  for (const room of rooms.values()) {
    let changed = false;
    for (const [id, p] of room.players) {
      if (!p.bot && p.lastSeen < cutoff) { room.players.delete(id); changed = true; }
    }
    if (changed) roomEmit(room);
  }
}

function wsUpgrade(req, socket) {
  const pathname = (() => { try { return new URL(req.url, 'http://x').pathname; } catch { return '/'; } })();
  const key = req.headers['sec-websocket-key'];
  if (pathname !== '/mqtt' || !key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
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
    if (room && room.players.delete(st.playerId)) {
      log(`[room] ${room.name}: -${String(st.playerId).slice(0, 14)} left (socket closed, ${room.players.size} in room)`);
      roomEmit(room);
    }
  }
  wsConns.delete(st);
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
setInterval(roomPrune, 10000).unref();                // drop silent public players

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
  log(' ELEMENTAL — multiplayer server, cloud map edition');
  log(`   game client  : ${bases.map((b) => b + '/').join('   ')}`);
  log(`   city map     : ${bases.map((b) => b + '/map/' + MAP_NAME).join('   ')}`);
  log(`   map status   : ${bases[0]}/api/map/status`);
  log(`   cache file   : ${MAP_PATH}`);
  log(`   upstream     : ${MAP_URL}`);
  log(`   public servers: ${bases[0]}/api/servers  (${PUB_ROOM_COUNT} base rooms, cap ${PUB_ROOM_CAP}, more open automatically when full)`);
  log(`   integrity    : ${VERIFY ? 'sha256 ' + MAP_SHA256.slice(0, 12) + '…' : 'skipped'}`);
  if (!CLIENT_HTML) logErr('   ⚠ no game client HTML found — drop index.html next to server.mjs or set CLIENT_HTML');
  log('─────────────────────────────────────────────────────────────');
  if (PRELOAD) runEnsure();                            // fetch the map on startup
  else log('[map] MAP_PRELOAD=0 — startup download skipped (serve endpoints stay 503)');
});

function shutdownNow(sig) {
  if (shutdown.closing) return;
  shutdown.closing = true;
  log(`${sig} — closing server, aborting any map download…`);
  shutdown.controller.abort(new Error('shutdown'));
  if (retryTimer) clearTimeout(retryTimer);
  for (const st of wsConns) { try { st.socket.destroy(); } catch { /* already gone */ } }
  server.closeAllConnections?.();                      // drop idle keep-alive sockets (incl. upstream pool)
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdownNow('SIGINT'));
process.on('SIGTERM', () => shutdownNow('SIGTERM'));
process.on('unhandledRejection', (err) => logErr('[proc] unhandled rejection:', (err && err.stack) || err));
process.on('uncaughtException', (err) => { logErr('[proc] uncaught exception:', (err && err.stack) || err); process.exit(1); });
