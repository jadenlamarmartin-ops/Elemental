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
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdownNow('SIGINT'));
process.on('SIGTERM', () => shutdownNow('SIGTERM'));
process.on('unhandledRejection', (err) => logErr('[proc] unhandled rejection:', (err && err.stack) || err));
process.on('uncaughtException', (err) => { logErr('[proc] uncaught exception:', (err && err.stack) || err); process.exit(1); });
