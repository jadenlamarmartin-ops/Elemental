#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
//  ELEMENTAL — multiplayer game server with cloud-sourced city map
// ───────────────────────────────────────────────────────────────────────────────
//  • On startup, dynamically fetches the Modern City map (GLTF, ~548 MB) from
//    the GitHub release below into ./cache/ — resumable (Range), SHA-256
//    verified, retried with backoff. The game stays playable while it runs.
//  • CONVERTS the map into a binary .glb once (streaming, low-memory): the
//    JSON .gltf embeds everything as base64 and browsers cannot parse it —
//    the >500 MB string + JSON.parse spikes killed the tab and the Modern City
//    "never loaded". Both /map/Modern.City.Map.glb and the legacy
//    /map/Modern.City.Map.gltf URL serve whichever binary is ready.
//  • Serves the game client HTML at / so every player boots from this origin.
//    A CLIENT HOT-PATCH LAYER (client-patch.diff, verified hunks) applies the
//    client fixes as the file is served — every player boots from this origin,
//    so everyone gets the fixed client. If the file drifts, the patch is
//    skipped WHOLESALE and the unpatched game is served (never a half-patch).
//  • Streams the cached map to every connected client with Range + ETag/304.
//  • Fetch errors are graceful: the server still boots and serves the game,
//    clients get a clean JSON 503 + Retry-After on the map endpoint, live
//    status at /api/map/status, and the download keeps retrying in background.
//  • Multiplayer reconnect support: a dropped socket no longer deletes the
//    player — the seat is HELD for MQTT_RC_GRACE_MS (default 90 s) with an
//    `rc` roster flag peers can see; lastSeen refreshes on EVERY publish so
//    nobody is silently pruned mid-match anymore; the match "brain" migrates
//    to a player who is actually connected.
//
//  Run:      node server.mjs
//  Configure (optional environment variables):
//      PORT=3000  HOST=0.0.0.0
//      MAP_URL=https://github.com/jadenlamarmartin-ops/Elemental/releases/download/Map/Modern.City.Map.gltf
//      MAP_SHA256=aea4253805ef759c8891a99149fa670a5826accac62961d9cfa0d4a31adf5035
//                 (digest of the release asset; set to "skip" to disable the check)
//      CLIENT_HTML=./index.html     (the game file to serve at /)
//      CACHE_DIR=./cache
//      MAP_PRELOAD=1        (opt in to the legacy 522 MiB map download; off by default)
//      MAP_ATTEMPTS / MAP_TIMEOUT_MS / MAP_RETRY_MS / MAP_BACKOFF_MS
//      MAP_KEEP_GLTF=1      (keep the 548 MB JSON source after conversion)
//      MQTT_RC_GRACE_MS=90000
//      CLIENT_PATCH=0       (skip the client hot-patch layer)
//  Check:    curl -s localhost:3000/api/map/status
//            curl -sI localhost:3000/map/Modern.City.Map.glb
// ═══════════════════════════════════════════════════════════════════════════════

import { createServer } from 'node:http';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { stat, mkdir, rename, unlink, readFile, writeFile, statfs } from 'node:fs/promises';
import zlib from 'node:zlib';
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
  || 'aea4253805ef759c8891a99149fa670a5826accac62961d9cfa0d4a31adf5035').trim().toLowerCase();
const VERIFY = MAP_SHA256 !== 'skip' && /^[0-9a-f]{64}$/.test(MAP_SHA256);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';          // reachable by LAN clients
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(HERE, 'cache'));
const MAP_PATH = path.join(CACHE_DIR, MAP_NAME);
const PART_PATH = MAP_PATH + '.part';                // in-flight download (resumable)
const SIDECAR_PATH = MAP_PATH + '.sha256';           // "<sha256>  <size>" of a verified cache
// The client no longer requests /map/* — Meridian Bay is built procedurally from
// models/city-kit.glb. The legacy 522 MiB download is opt-in so a normal boot
// doesn't pull half a gigabyte nothing reads.
const PRELOAD = process.env.MAP_PRELOAD === '1';

// ── the browser-friendly GLB twin ──
// The GitHub asset is a ~548 MB JSON .gltf with EVERYTHING (vertex buffers,
// 288 textures) embedded as base64 data-URIs. Browsers cannot parse it: the
// loader must build a >500 MB string, JSON.parse it, then base64-decode every
// blob — multi-GB memory spikes that kill the tab and made the Modern City
// "never load" for players. server.mjs converts the verified source ONCE into
// a binary .glb (no base64, no giant JSON) and serves that to every client;
// the .gltf URLs keep answering too (both names serve whichever file exists).
const SRC_IS_GLTF = /\.glb$/i.test(MAP_NAME);
const GLB_NAME = SRC_IS_GLTF ? MAP_NAME : MAP_NAME.replace(/\.gltf$/i, '.glb');
const GLB_PATH = path.join(CACHE_DIR, GLB_NAME);
const GLB_SIDECAR_PATH = GLB_PATH + '.sha256';
const KEEP_GLTF = process.env.MAP_KEEP_GLTF === '1';    // keep the 548 MB source after conversion
const CONV_TMP_JSON = path.join(CACHE_DIR, '.glb-json.tmp');
const CONV_TMP_BIN = path.join(CACHE_DIR, '.glb-bin.tmp');

// multiplayer reconnect grace: a dropped socket no longer deletes the player —
// their seat (name, team, join order) is HELD for this long so the same session
// id can rejoin and continue the fight
const RC_GRACE_MS = Number(process.env.MQTT_RC_GRACE_MS || 90000);

// ── STORAGE GUARD (Railway hard cap) ─────────────────────────────────────────
// The service may use AT MOST (provided storage − 100 MB). The moment free
// space would drop below the reserve, EVERY write path refuses: the 548 MB map
// download is refused/aborted, GLB conversions are refused, sidecars are not
// written. Nothing gets through, so the platform never runs out of disk and
// the service is never charged or shut down for storage.
//   STORAGE_RESERVE_MB  (default 100)
const STORAGE_RESERVE_BYTES = Math.max(0, Number(process.env.STORAGE_RESERVE_MB ?? 100)) * 1024 * 1024;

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

// ─── storage guard: statfs-backed hard cap ─────────────────────────────────────
class StorageGuardError extends Error {
  constructor(msg) { super(msg); this.storageBlocked = true; }
}

let _fsCache = { t: 0, free: null, total: null };
async function storageInfo() {
  // small cache so a burst of requests does not hammer statfs
  if (Date.now() - _fsCache.t < 1500) return _fsCache;
  try {
    try { await mkdir(CACHE_DIR, { recursive: true }); } catch { /* exists */ }
    const s = await statfs(CACHE_DIR);
    _fsCache = { t: Date.now(), free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch (e) {
    _fsCache = { t: Date.now(), free: null, total: null };   // unknown — fail OPEN with a log
    logErr('[storage] statfs failed:', (e && e.message) || e);
  }
  return _fsCache;
}

async function storageState() {
  const { free, total } = await storageInfo();
  const blocked = free !== null ? (free <= STORAGE_RESERVE_BYTES) : false;
  return {
    free, total,
    reserveBytes: STORAGE_RESERVE_BYTES,
    reserveHuman: fmtBytes(STORAGE_RESERVE_BYTES),
    usableBytes: free === null ? null : Math.max(0, free - STORAGE_RESERVE_BYTES),
    blocked,
    policy: 'max usage = provided storage − 100 MB reserve',
  };
}

// Throws StorageGuardError when writing `need` bytes would cross the reserve.
async function assertWritable(need = 0, what = 'write') {
  const st = await storageState();
  if (st.free === null) return;                               // cannot know — fail open
  if (st.free - need < STORAGE_RESERVE_BYTES) {
    throw new StorageGuardError(`storage guard: ${fmtBytes(st.free)} free, reserve ${fmtBytes(STORAGE_RESERVE_BYTES)} — ${what} of ${fmtBytes(need)} refused (max usage = provided − 100 MB)`);
  }
}

// Safety valve: when the reserve is crossed and nothing is running, drop the
// resumable .part and the converter temp files — they are the only multi-
// hundred-MB things this server ever writes, and clearing them restores the
// headroom the guard needs to ever run again.
async function cleanupWhenBlocked() {
  if (ensuring) return;
  for (const p of [PART_PATH, CONV_TMP_JSON, CONV_TMP_BIN]) {
    try {
      const s = await stat(p);
      if (s.size > 0) { await unlink(p); log(`[storage] cleared ${path.basename(p)} (${fmtBytes(s.size)}) to restore the reserve`); }
    } catch { /* already gone */ }
  }
}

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
  shaFile: null,           // which cached file the sha256 belongs to
  startedAt: null,
  readyAt: null,
};
const setPatch = (p) => Object.assign(mapState, p);

function publicState() {
  return {
    map: MAP_NAME,
    mapUrl: MAP_URL,
    servePath: `/map/${MAP_NAME}`,
    glb: GLB_NAME,
    glbServePath: `/map/${GLB_NAME}`,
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

  // STORAGE GUARD (pre-flight): the pipeline (548 MB source + GLB twin + temp
  // files) needs real headroom — refuse BEFORE the first byte when the reserve
  // is tight, clear stale temp files, and retry later from the background loop
  {
    const st = await storageState();
    if (st.blocked) {
      await cleanupWhenBlocked();
      setPatch({ status: 'error', error: `storage guard: below the ${fmtBytes(STORAGE_RESERVE_BYTES)} reserve — writes blocked until space frees` });
      logErr(`[map] ✖ storage guard: ${fmtBytes(st.free)} free < reserve ${fmtBytes(STORAGE_RESERVE_BYTES)} — download/conversion refused (nothing gets through)`);
      scheduleRetry('storage guard blocked');
      return;
    }
  }

  if (SRC_IS_GLTF) {
    // the configured asset is already binary — original flow, byte for byte
    const st0 = await safeStat(MAP_PATH);
    if (st0 && st0.size > 0) {
      const side = String(await safeRead(SIDECAR_PATH) || '').trim().split(/\s+/);
      const sideSha = side[0] || null;
      const sideSize = Number(side[1]) || 0;
      if (sideSha && sideSize === st0.size && (!expectedSha || sideSha === expectedSha)) {
        setPatch({ status: 'ready', note: null, bytes: st0.size, total: st0.size, sha256: sideSha, shaFile: path.basename(MAP_PATH), error: null, readyAt: Date.now() });
        log(`[map] ready from cache: ${MAP_PATH} (${fmtBytes(st0.size)})`);
        return;
      }
      setPatch({ status: 'downloading', note: 'verifying cache', bytes: 0, total: st0.size });
      log(`[map] verifying cached map (${fmtBytes(st0.size)})…`);
      const sha = await sha256File(MAP_PATH);
      if (!expectedSha || sha === expectedSha) {
        await assertWritable(64, 'map sidecar');
        await writeFile(SIDECAR_PATH, `${sha}  ${st0.size}\n`, 'utf8');
        setPatch({ status: 'ready', note: null, bytes: st0.size, total: st0.size, sha256: sha, shaFile: path.basename(MAP_PATH), error: null, readyAt: Date.now() });
        log(`[map] cache verified — sha256=${sha.slice(0, 12)}…`);
        return;
      }
      logErr('[map] cached map FAILED the SHA-256 integrity check — deleting and redownloading.');
      await forceUnlink(MAP_PATH);
      await forceUnlink(SIDECAR_PATH);
    }
    await downloadMap(expectedSha);
    return;
  }

  // ── JSON .gltf source → verified source → publish the browser-friendly .glb ──

  // 0) an already-converted, sidecar-verified .glb short-circuits everything
  const gst = await safeStat(GLB_PATH);
  if (gst && gst.size > 0) {
    const gside = String(await safeRead(GLB_SIDECAR_PATH) || '').trim().split(/\s+/);
    if (gside[0] && Number(gside[1]) === gst.size) {
      setPatch({ status: 'ready', note: null, bytes: gst.size, total: gst.size, sha256: gside[0], shaFile: GLB_NAME, error: null, readyAt: Date.now() });
      log(`[map] ready from cache: ${GLB_PATH} (${fmtBytes(gst.size)})`);
      return;
    }
  }

  // 1) the source .gltf: verify what is cached, download what is missing
  let haveSource = false;
  const st = await safeStat(MAP_PATH);
  if (st && st.size > 0) {
    const side = String(await safeRead(SIDECAR_PATH) || '').trim().split(/\s+/); // ["<sha>", "<size>"]
    const sideSha = side[0] || null;
    const sideSize = Number(side[1]) || 0;
    if (sideSha && sideSize === st.size && (!expectedSha || sideSha === expectedSha)) {
      haveSource = true;
      log(`[map] source verified from cache: ${MAP_PATH} (${fmtBytes(st.size)})`);
    } else {
      // cache exists but was never verified — hash it once and record the sidecar
      setPatch({ status: 'downloading', note: 'verifying cache', bytes: 0, total: st.size });
      log(`[map] verifying cached map (${fmtBytes(st.size)})…`);
      const sha = await sha256File(MAP_PATH);
      if (!expectedSha || sha === expectedSha) {
        await assertWritable(64, 'map sidecar');
        await writeFile(SIDECAR_PATH, `${sha}  ${st.size}\n`, 'utf8');
        haveSource = true;
        log(`[map] cache verified — sha256=${sha.slice(0, 12)}…`);
      } else {
        logErr('[map] cached map FAILED the SHA-256 integrity check — deleting and redownloading.');
        logErr(`[map]   got      ${sha}`);
        logErr(`[map]   expected ${expectedSha}`);
        logErr('[map]   (if you replaced the release asset, set MAP_SHA256=<new digest> or MAP_SHA256=skip)');
        await forceUnlink(MAP_PATH);
        await forceUnlink(SIDECAR_PATH);
      }
    }
  }
  if (!haveSource) {
    await downloadMap(expectedSha);                  // start-up fetch; retries inside
  }

  // 2) publish the .glb twin (the ONLY format browsers can parse at this size)
  let glbOk = false;
  try {
    await convertAndPublish();
    glbOk = true;
  } catch (err) {
    // graceful degradation: serve the JSON source as before (better than nothing)
    logErr('[map] GLB conversion failed — falling back to serving the JSON source:', (err && err.message) || err);
    const src = await safeStat(MAP_PATH);
    if (src && src.size > 0) {
      const side = String(await safeRead(SIDECAR_PATH) || '').trim().split(/\s+/);
      setPatch({ status: 'ready', note: 'GLB conversion failed — serving the JSON source', bytes: src.size, total: src.size,
        sha256: side[0] || null, shaFile: path.basename(MAP_PATH), error: null, readyAt: Date.now() });
    }
  }

  // 3) free the 548 MB source after a successful conversion — the GLB is what
  //    every client loads now. MAP_KEEP_GLTF=1 keeps it anyway.
  if (glbOk && !KEEP_GLTF) {
    await forceUnlink(MAP_PATH);
    await forceUnlink(SIDECAR_PATH);
    log('[map] removed the 548 MB JSON source (set MAP_KEEP_GLTF=1 to keep it)');
  }
}

// ── GLB publisher ────────────────────────────────────────────────────────────
async function convertAndPublish() {
  const gst = await safeStat(GLB_PATH);
  const gside = String(await safeRead(GLB_SIDECAR_PATH) || '').trim().split(/\s+/);
  if (gst && gst.size > 0 && gside[0] && Number(gside[1]) === gst.size) {
    setPatch({ status: 'ready', note: null, bytes: gst.size, total: gst.size, sha256: gside[0], shaFile: GLB_NAME, error: null, readyAt: Date.now() });
    return;
  }
  // STORAGE GUARD: conversion streams source → tmp JSON + tmp BIN + final GLB;
  // refuse to start when the reserve would be crossed mid-way
  const srcSt = await safeStat(MAP_PATH);
  await assertWritable(srcSt ? srcSt.size * 1.1 : 0, 'GLB conversion');
  setPatch({ status: 'downloading', note: 'converting the Modern City to the browser-friendly GLB', bytes: 0, total: 0 });
  log(`[map] converting the JSON .gltf into the binary .glb (streaming, one-time)…`);
  const t0 = Date.now();
  const res = await convertGltfToGlb(MAP_PATH, GLB_PATH, CONV_TMP_JSON, CONV_TMP_BIN);
  setPatch({ note: 'hashing the GLB' });
  const sha = await sha256File(GLB_PATH);
  await assertWritable(64, 'GLB sidecar');
  await writeFile(GLB_SIDECAR_PATH, `${sha}  ${res.size}\n`, 'utf8');
  setPatch({ status: 'ready', note: null, bytes: res.size, total: res.size, sha256: sha, shaFile: GLB_NAME, error: null, readyAt: Date.now() });
  log(`[map] ✔ GLB published: ${fmtBytes(res.size)} in ${((Date.now() - t0) / 1000).toFixed(1)}s — clients stream /map/${GLB_NAME}`);
}

// ── streaming glTF (JSON, base64-embedded) → GLB (binary) converter ───────────
// Memory-bounded (~tens of MB regardless of input size) — Render free gives us
// 512 MB. The BIN chunk = every embedded buffer (array order, 4-byte aligned)
// + every image payload; the JSON chunk = bufferViews rewritten to buffer:0
// (+ base offsets), "buffers" collapsed to one GLB buffer, image data-URIs
// replaced by { bufferView, mimeType }.
async function convertGltfToGlb(IN, OUT, JSON_OUT, BIN_OUT) {
  const ALIGN = 4;
  const CHUNK = 1 << 20;
  const KEEP = 1024;
  const align4 = (n) => (ALIGN - (n % ALIGN)) % ALIGN;

  // pass A: scan `"uri": "data:<mime>;base64,<payload>"` spans while streaming
  // every payload straight into BIN_OUT (base64-decoded, 4-byte aligned)
  async function scanAndDecode() {
    const bin = createWriteStream(BIN_OUT);
    const spans = [];
    let binOff = 0;
    const rs = createReadStream(IN, { highWaterMark: CHUNK });
    let buf = Buffer.alloc(0);
    let base = 0;
    let consumed = 0;
    let st = 0;                       // 0 idle · 1 uri matched, mime split · 2 payload
    let spanStart = -1;
    let mime = '';
    let spanKind = 'buf';
    let b64carry = Buffer.alloc(0);
    let realLen = 0;
    const writeB64 = (piece, final) => {
      const all = b64carry.length ? Buffer.concat([b64carry, piece]) : piece;
      if (final && all.length % 4 !== 0) throw new Error('base64 payload not quad-aligned');
      const quads = all.length - (all.length % 4);
      if (quads > 0) {
        const dec = Buffer.from(all.subarray(0, quads).toString('utf8'), 'base64');
        bin.write(dec);
        realLen += dec.length;
        b64carry = Buffer.from(all.subarray(quads));
      } else {
        b64carry = Buffer.from(all);
      }
    };
    for await (const chunk of rs) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let i = consumed;
      let guard = 0;
      for (;;) {
        if (++guard > 1000000) throw new Error('scanner stuck');
        if (st === 0) {
          const m = buf.indexOf('"uri": "data:', i);
          if (m < 0) break;
          spanStart = base + m;
          const semi = buf.indexOf(';base64,', m + 13);
          if (semi < 0 || semi - m > 40) {
            if (m > buf.length - 128) { st = 1; i = m; break; }
            i = m + 13; continue;
          }
          mime = buf.subarray(m + 13, semi).toString('utf8');
          spanKind = mime === 'application/octet-stream' ? 'buf' : 'img';
          st = 2; i = semi + 8;
          b64carry = Buffer.alloc(0); realLen = 0;
          continue;
        }
        if (st === 1) {
          const m = buf.indexOf('"uri": "data:', i);
          const semi = m < 0 ? -1 : buf.indexOf(';base64,', m + 13);
          if (m < 0 || semi < 0 || semi - m > 40) break;
          spanStart = base + m;
          mime = buf.subarray(m + 13, semi).toString('utf8');
          spanKind = mime === 'application/octet-stream' ? 'buf' : 'img';
          st = 2; i = semi + 8;
          b64carry = Buffer.alloc(0); realLen = 0;
          continue;
        }
        const q = buf.indexOf(0x22, i);          // '"' ends the payload
        if (q < 0) { writeB64(buf.subarray(i), false); i = buf.length; break; }
        writeB64(buf.subarray(i, q), true);
        const pad = align4(binOff + realLen);
        if (pad) bin.write(Buffer.alloc(pad));
        spans.push({ kind: spanKind, start: spanStart, end: base + q + 1, mime, off: binOff, len: realLen });
        binOff += realLen + pad;
        st = 0; i = q + 1;
      }
      consumed = (st === 2) ? buf.length : i;
      if (consumed > 0) { base += consumed; buf = Buffer.from(buf.subarray(consumed)); consumed = 0; }
    }
    await new Promise((r) => bin.end(r));
    return { spans, binSize: binOff };
  }

  async function readRange(start, end) {
    const chunks = [];
    const rs = createReadStream(IN, { start, end: end - 1, highWaterMark: CHUNK });
    for await (const c of rs) chunks.push(c);
    return Buffer.concat(chunks);
  }

  // the buffers array: opens at the first '[' after the "buffers": key and
  // closes at the first ']' AFTER the last buffer payload (entries are flat)
  async function buffersRegion(bufSpans) {
    const pat = Buffer.from('"buffers":');
    const rs = createReadStream(IN, { highWaterMark: CHUNK });
    let buf = Buffer.alloc(0);
    let base = 0;
    let keyAt = -1;
    for await (const chunk of rs) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const m = buf.indexOf(pat);
      if (m >= 0) { keyAt = base + m; break; }
      const tail = Math.max(0, buf.length - pat.length - 1);
      base += tail;
      buf = Buffer.from(buf.subarray(tail));
    }
    if (keyAt < 0) throw new Error('buffers key not found');
    const probe = await readRange(keyAt, Math.min(bufSpans[0].start + 8, keyAt + (1 << 20)));
    const openRel = probe.indexOf(0x5b);
    if (openRel < 0) throw new Error('buffers array opener not found');
    const openAt = keyAt + openRel;
    if (openAt > bufSpans[0].start) throw new Error('buffers array opener after first payload');
    const last = bufSpans[bufSpans.length - 1];
    const tail = await readRange(last.end, last.end + 512);
    const closeRel = tail.indexOf(0x5d);
    if (closeRel < 0) throw new Error('buffers array closer not found');
    return { openAt, closeAt: last.end + closeRel + 1 };
  }

  // top-level array region locator (used for bufferViews — a few MB at most)
  async function findArrayRegion(key) {
    const pat = Buffer.from('"' + key + '"');
    const rs = createReadStream(IN, { highWaterMark: CHUNK });
    let buf = Buffer.alloc(0);
    let base = 0;
    let phase = 0;
    let j = -1;
    let depth = 0;
    let inStr = false;
    let openAt = -1;
    for await (const chunk of rs) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (phase === 0) {
        const m = buf.indexOf(pat);
        if (m < 0) {
          const tail = Math.max(0, buf.length - KEEP);
          base += tail; buf = Buffer.from(buf.subarray(tail));
          continue;
        }
        j = m + pat.length;
        phase = 1;
      }
      for (; j < buf.length; j++) {
        const c = buf[j];
        if (inStr) { if (c === 0x5c) { j++; continue; } if (c === 0x22) inStr = false; continue; }
        if (c === 0x22) { inStr = true; continue; }
        if (c === 0x5b) { if (depth === 0) openAt = base + j; depth++; continue; }
        if (c === 0x5d) {
          depth--;
          if (depth === 0 && openAt >= 0) return { openAt, closeAt: base + j + 1 };
          continue;
        }
      }
      j = buf.length;
      const tail = Math.max(0, buf.length - KEEP);
      base += tail; buf = Buffer.from(buf.subarray(tail));
      j -= tail;
    }
    return null;
  }

  // pass B: emit the rewritten JSON chunk
  async function emitJson(spans, totalBin) {
    const bufSpans = spans.filter((s) => s.kind === 'buf');
    const imgSpans = spans.filter((s) => s.kind === 'img');
    if (!bufSpans.length) throw new Error('no embedded buffers found — not a base64 glTF?');

    const bvRegion = await findArrayRegion('bufferViews');
    if (!bvRegion) throw new Error('bufferViews region not found');
    const bvText = (await readRange(bvRegion.openAt, bvRegion.closeAt)).toString('utf8');
    const bvArr = JSON.parse(bvText);
    const bvCount = bvArr.length;
    for (const bv of bvArr) {
      const k = bv.buffer | 0;
      if (k < 0 || k >= bufSpans.length) throw new Error(`bufferView references buffer ${k} but only ${bufSpans.length} payloads found`);
      bv.buffer = 0;
      bv.byteOffset = (bv.byteOffset || 0) + bufSpans[k].off;
    }
    for (const s of imgSpans) bvArr.push({ buffer: 0, byteOffset: s.off, byteLength: s.len });
    const bvJson = JSON.stringify(bvArr);

    const bufRegion = await buffersRegion(bufSpans);
    const glbBuffer = JSON.stringify([{ byteLength: totalBin }]);

    const events = [];
    for (let n = 0; n < imgSpans.length; n++) {
      const s = imgSpans[n];
      events.push({ at: s.start, end: s.end, rep: `"bufferView": ${bvCount + n}, "mimeType": "${s.mime}"` });
    }
    events.push({ at: bvRegion.openAt, end: bvRegion.closeAt, rep: bvJson });
    events.push({ at: bufRegion.openAt, end: bufRegion.closeAt, rep: glbBuffer });
    events.sort((a, b) => a.at - b.at);
    for (let x = 1; x < events.length; x++) {
      if (events[x].at < events[x - 1].end) throw new Error('overlapping splices');
    }

    const out = createWriteStream(JSON_OUT);
    const drain = () => new Promise((r) => out.once('drain', r));
    const rs = createReadStream(IN, { highWaterMark: CHUNK });
    const rsIter = rs[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    let readPos = 0;
    const nextBytes = async (n) => {
      while (pending.length < n) {
        const { value, done } = await rsIter.next();
        if (done) break;
        pending = pending.length ? Buffer.concat([pending, value]) : value;
      }
      const part = pending.subarray(0, Math.min(n, pending.length));
      pending = pending.subarray(part.length);
      readPos += part.length;
      return part;
    };
    const copyTo = async (target) => {
      while (readPos < target) {
        const b = await nextBytes(Math.min(CHUNK, target - readPos));
        if (!b.length) throw new Error('unexpected EOF while emitting JSON');
        if (!out.write(b)) await drain();
      }
    };
    const skipTo = async (target) => {
      while (readPos < target) {
        const b = await nextBytes(Math.min(CHUNK, target - readPos));
        if (!b.length) throw new Error('unexpected EOF while skipping span');
      }
    };
    let cursor = 0;
    for (const ev of events) {
      if (ev.at < cursor) throw new Error('event ordering bug');
      await copyTo(ev.at);
      if (!out.write(Buffer.from(ev.rep, 'utf8'))) await drain();
      await skipTo(ev.end);
      cursor = ev.end;
    }
    const inStat = await stat(IN);
    await copyTo(inStat.size);
    await new Promise((r) => out.end(r));
    return { jsonSize: (await stat(JSON_OUT)).size, bvCount };
  }

  // assemble: GLB header + JSON chunk (space-padded) + BIN chunk (zero-padded)
  async function assemble(jsonSize, binSize) {
    const jsonPad = align4(jsonSize);
    const binPad = align4(binSize);
    const total = 12 + 8 + jsonSize + jsonPad + 8 + binSize + binPad;
    const out = createWriteStream(OUT);
    const head = Buffer.alloc(12);
    head.writeUInt32LE(0x46546C67, 0);          // 'glTF'
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(total, 8);
    if (!out.write(head)) await new Promise((r) => out.once('drain', r));
    const jh = Buffer.alloc(8);
    jh.writeUInt32LE(jsonSize + jsonPad, 0);
    jh.writeUInt32LE(0x4E4F534A, 4);            // 'JSON'
    if (!out.write(jh)) await new Promise((r) => out.once('drain', r));
    const pipeFile = (file) => new Promise((res2, rej2) => {
      const rs = createReadStream(file);
      rs.on('error', rej2);
      rs.on('end', res2);
      rs.pipe(out, { end: false });
    });
    await pipeFile(JSON_OUT);
    if (jsonPad) out.write(Buffer.alloc(jsonPad, 0x20));
    const bh = Buffer.alloc(8);
    bh.writeUInt32LE(binSize + binPad, 0);
    bh.writeUInt32LE(0x004E4942, 4);            // 'BIN\0'
    if (!out.write(bh)) await new Promise((r) => out.once('drain', r));
    await pipeFile(BIN_OUT);
    if (binPad) out.write(Buffer.alloc(binPad, 0x00));
    await new Promise((r) => out.end(r));
    return { total };
  }

  await mkdir(CACHE_DIR, { recursive: true });
  try {
    const inStat = await stat(IN);
    log(`[map]   pass A: scanning + decoding ${inStat.size} B of base64 payloads…`);
    const { spans, binSize } = await scanAndDecode();
    const bufs = spans.filter((s) => s.kind === 'buf').length;
    const imgs = spans.filter((s) => s.kind === 'img').length;
    log(`[map]   ${bufs} buffers + ${imgs} images → BIN chunk ${fmtBytes(binSize)}`);
    const { jsonSize } = await emitJson(spans, binSize);
    log(`[map]   JSON chunk ${fmtBytes(jsonSize)}`);
    const { total } = await assemble(jsonSize, binSize);
    return { size: total };
  } finally {
    await forceUnlink(JSON_OUT);
    await forceUnlink(BIN_OUT);
  }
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
      setPatch({ status: 'ready', note: null, bytes: size, total: size, sha256: sha, shaFile: path.basename(MAP_PATH), error: null, readyAt: Date.now() });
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

  // STORAGE GUARD: refuse to dial when the reserve is already tight — nothing
  // gets through once (provided − 100 MB) is spent
  await assertWritable(0, 'map download');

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
  let nextGuard = 32 << 20;                             // storage-guard check every 32 MiB
  const tap = new Transform({
    async transform(chunk, _enc, cb) {
      hash.update(chunk);
      n += chunk.length;
      if (n >= nextMark) {
        nextMark += 64 << 20;
        const done = mode === 'append' ? resumeBytes + n : n;
        log(`[map]   ${fmtBytes(done)}${total ? ' / ' + fmtBytes(total) : ''} (${Math.round((done / (total || done)) * 100)}%)`);
        setPatch({ bytes: done, total: total || done });
      }
      if (n >= nextGuard) {
        nextGuard += 32 << 20;
        try { await assertWritable(0, 'streamed map download'); }
        catch (err) { cb(err); return; }                // abort mid-stream — the .part stays for resume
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

// ─── /api/translate — the SECURE DeepL proxy ─────────────────────────────────
// The frontend POSTs { text | texts, target_lang }. This handler forwards the
// request to the Python translate service (TRANSLATE_URL environment variable)
// which holds the DEEPL_API_KEY. The secret key NEVER reaches the browser.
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
      json(res, 503, { error: 'translation backend not configured — set TRANSLATE_URL (see UPLOAD GUIDE)' });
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

async function route(req, res) {
  const p = new URL(req.url, 'http://x').pathname;

  // CORS — the map is cloud content for every connected client, whatever origin
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, X-Map-State, Retry-After');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (p === '/api/translate' && req.method === 'POST') return apiTranslate(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return; }

  if (p === '/' || p === '/index.html') return serveGame(req, res);
  if (p === '/healthz') return json(res, 200, { ok: true, storage: await storageState(), map: publicState() });
  if (p === '/api/servers') return json(res, 200, serversPublicState());
  if (p === '/api/join-random') return json(res, 200, joinRandomRoom());
  if (p === '/api/map/status') return json(res, 200, publicState());
  if (p === '/api/storage') return json(res, 200, await storageState());
  if (p === '/map') { res.writeHead(302, { Location: `/map/${GLB_NAME}` }); res.end(); return; }
  if (p === `/map/${MAP_NAME}` || p === `/map/${GLB_NAME}`) return serveMap(req, res);
  if (p.startsWith('/assets/')) return serveAsset(req, res, p);
  if (p.startsWith('/models/')) return serveAsset(req, res, p, MODELS_DIR, '/models/');
  json(res, 404, { error: 'not found', endpoints: { game: '/', map: `/map/${GLB_NAME}`, status: '/api/map/status' } });
}

// ─── client hot-patch layer ────────────────────────────────────────────────────
// The 18 MB index.html carries the whole game; the multiplayer/reconnect fixes
// ship as a verified unified diff in client-patch.diff and are applied AS THE
// FILE IS SERVED. Every player boots from this origin, so everyone gets the
// fixed client. Every hunk carries the EXPECTED original lines — if ANY hunk
// fails to match (the repo file was edited/replaced), the patch is skipped
// WHOLESALE and the unpatched game is served. Never a half-patched client.
const PATCH_FILE = path.join(HERE, 'client-patch.diff');
const PATCH_ENABLED = process.env.CLIENT_PATCH !== '0';
let _patchCache = null;                              // { srcSize, srcMtime, html, patched }
let _gzipCache = null;                               // { srcSize, srcMtime, patched, buf } — gzipped client

// parse a unified diff (-U0) into hunks: { line, count, removed[], lines[] }
// (count==0 ⇒ pure insertion AFTER original line `line`)
function parseUnifiedDiff(text) {
  const hunks = [];
  let cur = null;
  for (const ln of text.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+/.exec(ln);
    if (m) {
      const start = parseInt(m[1], 10);
      const count = m[2] === undefined ? 1 : parseInt(m[2], 10);
      cur = { line: start, count, removed: [], lines: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur || ln.startsWith('@@') || ln.startsWith('---') || ln.startsWith('+++')) continue;
    if (ln.startsWith('+')) cur.lines.push(ln.slice(1));
    else if (ln.startsWith('-')) cur.removed.push(ln.slice(1));
    // ' ' context lines never appear in -U0
  }
  return hunks.length ? hunks : null;
}

async function loadClientPatch() {
  if (!PATCH_ENABLED) return null;
  try {
    const raw = await readFile(PATCH_FILE, 'utf8');
    return parseUnifiedDiff(raw);
  } catch (e) { return null; }                        // no patch file — serve as-is
}

function applyClientPatch(html, hunks) {
  // LF-anchored (the shipped file is LF); CRLF files are handled per-hunk below
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  const lines = html.split(eol);
  // build a NEW output array while walking hunks in ORIGINAL-line coordinates —
  // splicing in place would shift every later hunk's anchor
  let out = [];
  let pos = 0;               // 0-based index into `lines` already consumed
  for (const h of hunks) {
    const start0 = h.count > 0 ? h.line - 1 : h.line;
    if (start0 < pos || start0 > lines.length) return null;
    if (h.count > 0) {
      const want = h.removed || [];
      if (want.length !== h.count) return null;
      for (let k = 0; k < h.count; k++) if (lines[start0 + k] !== want[k]) return null;
      out = out.concat(lines.slice(pos, start0), h.lines || []);
      pos = start0 + h.count;
    } else {
      out = out.concat(lines.slice(pos, start0), h.lines || []);
      pos = Math.max(pos, start0);
    }
  }
  out = out.concat(lines.slice(pos));
  return out.join(eol);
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
  // hot-patch (cached per source mtime+size — the file is 18 MB, patching twice
  // is pointless, and an editor save must invalidate the cache immediately)
  let body = null;
  let patched = false;
  const cache = _patchCache;
  if (cache && cache.srcSize === st.size && cache.srcMtime === Number(st.mtimeMs)) {
    body = cache.html;
    patched = cache.patched;
  } else if (PATCH_ENABLED) {
    const hunks = await loadClientPatch();
    if (hunks) {
      const src = await readFile(CLIENT_HTML, 'utf8');
      try {
        const out = applyClientPatch(src, hunks);
        if (out) { body = out; patched = true; }
      } catch (e) { body = null; }
    }
    if (!body) body = await readFile(CLIENT_HTML, 'utf8');   // patch skipped or absent → serve as-is
    _patchCache = { srcSize: st.size, srcMtime: Number(st.mtimeMs), html: body, patched };
    log(`[patch] client hot-patch ${patched ? 'APPLIED' : 'SKIPPED'} (${fmtBytes(st.size)} source${patched ? '' : ' — serving unpatched'})`);
  } else {
    body = await readFile(CLIENT_HTML, 'utf8');
  }
  // PERF (v4.0): the client is ~14 MB of text — gzip cuts the boot download to
  // a fraction. Cached per (size, mtime, patched) so it compresses exactly once
  // per rebuild, never per request.
  let outBuf = Buffer.from(body, 'utf8');
  const canGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
  if (canGzip) {
    if (!_gzipCache || _gzipCache.srcSize !== st.size || _gzipCache.srcMtime !== Number(st.mtimeMs) || _gzipCache.patched !== patched) {
      const t0 = Date.now();
      _gzipCache = { srcSize: st.size, srcMtime: Number(st.mtimeMs), patched, buf: zlib.gzipSync(Buffer.from(body, 'utf8'), { level: 6 }) };
      log(`[gzip] client payload ${fmtBytes(outBuf.length)} → ${fmtBytes(_gzipCache.buf.length)} (${Math.round((1 - _gzipCache.buf.length / outBuf.length) * 100)}% smaller) in ${Date.now() - t0}ms`);
    }
    outBuf = _gzipCache.buf;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': outBuf.length,
    'Cache-Control': 'no-cache',                       // game updates reach players immediately
    ETag: etag,
    ...(canGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  res.end(outBuf);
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
  // BOTH map URLs answer with the best file that exists: the .glb URL prefers
  // the binary twin; the legacy .gltf URL keeps working for old cached clients
  // (it transparently serves the GLB once the 548 MB source was freed)
  const pathname = new URL(req.url, 'http://x').pathname;
  const preferGlb = pathname === `/map/${GLB_NAME}`;
  const candidates = preferGlb ? [GLB_PATH, MAP_PATH] : [MAP_PATH, GLB_PATH];
  let filePath = null;
  let st = null;
  for (const c of candidates) {
    const s = await safeStat(c);
    if (s && s.size > 0) { filePath = c; st = s; break; }
  }
  if (!filePath) {
    logErr('[map] cache file vanished — refetching from GitHub');
    setPatch({ status: 'idle', readyAt: null, sha256: null, shaFile: null });
    runEnsure();
    json(res, 503, publicState(), { 'Retry-After': '5', 'X-Map-State': 'refetching' });
    return;
  }
  // ETag: the content hash WHEN it belongs to this file, else size+mtime
  const etag = (mapState.sha256 && mapState.shaFile === path.basename(filePath))
    ? `"${mapState.sha256}"`
    : `"${path.basename(filePath)}-${st.size.toString(16)}-${Number(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return; }

  const urlName = path.basename(decodeURIComponent(pathname));
  const base = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=604800, immutable',
    ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
    'Content-Disposition': `inline; filename="${urlName}"`,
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
    const rs = createReadStream(filePath, { start, end }).on('error', () => res.destroy());
    rs.pipe(res);
    return;
  }
  res.writeHead(200, { ...base, 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return; }
  const rs = createReadStream(filePath).on('error', () => res.destroy());
  rs.pipe(res);
}

// ─── static game assets (Blender city kit, textures) ───────────────────────────
// Serves files from ./assets with range support + caching. The requested path is
// resolved and confined to the assets directory so ../ traversal can never read
// server.mjs, the cache, or anything else on disk.
const ASSETS_DIR = path.join(HERE, 'assets');
const MODELS_DIR = path.join(HERE, 'public', 'models');
const ASSET_MIME = {
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ktx2': 'image/ktx2', '.json': 'application/json', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
};
async function serveAsset(req, res, pathname, baseDir = ASSETS_DIR, prefix = '/assets/') {
  let rel;
  try { rel = decodeURIComponent(pathname.slice(prefix.length)); }
  catch { json(res, 400, { error: 'bad path' }); return; }
  const filePath = path.resolve(baseDir, rel);
  if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) { json(res, 403, { error: 'forbidden' }); return; }
  const st = await safeStat(filePath);
  if (!st || !st.isFile() || st.size <= 0) { json(res, 404, { error: 'asset not found' }); return; }
  const ext = path.extname(filePath).toLowerCase();
  const etag = `"${path.basename(filePath)}-${st.size.toString(16)}-${Number(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return; }
  const base = {
    'Content-Type': ASSET_MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
    ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
  };
  const range = parseRange(req.headers.range, st.size);
  if (range === 'invalid') { res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Accept-Ranges': 'bytes' }); res.end(); return; }
  if (range) {
    const { start, end } = range;
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { ...base, 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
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
    let payload = body.subarray(2 + tl);
    // CHAT GUARD: profanity is masked at the relay — a hand-edited client cannot
    // sneak raw curse text past the room (the client masks too; this is the net)
    if (PUB_TOPICS.has(topic)) {
      try {
        const cm = JSON.parse(payload.toString('utf8'));
        if (cm && cm.t === 'chat' && typeof cm.txt === 'string' && cm.txt) {
          cm.txt = maskChat(cm.txt).slice(0, 120);
          payload = Buffer.from(JSON.stringify(cm));
          // CHAT HISTORY (v5.0): the room keeps its last 11 lines. A joiner
          // receives the log on hello; the whole log is purged the moment the
          // room empties (leave, prune, or every socket gone).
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
    if (PUB_TOPICS.has(topic)) roomSniff(st, topic, payload.toString('utf8'));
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

function roomSniff(st, topic, payloadStr) {
  const room = PUB_TOPICS.get(topic);
  if (!room) return;
  // ANY publish from a mapped socket proves that player is alive — refresh
  // lastSeen on EVERY room publish. This used to happen only on 'hello', and
  // the hello loop stops once a match starts, so the 45 s prune silently
  // deleted EVERY player ~45 s into every public match. Snapshots now keep
  // the roster warm.
  if (st.playerId) {
    const p = room.players.get(st.playerId);
    if (p) { p.lastSeen = Date.now(); if (p.rc) p.rc = 0; }
  }
  let m;
  try { m = JSON.parse(payloadStr); } catch { return; }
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
        avatar: typeof m.avatar === 'string' ? m.avatar : null, bot: false, team: null,
        elem: typeof m.elem === 'string' ? m.elem.slice(0, 16) : null,
        order: room.orderSeq++, lastSeen: Date.now(), rc: 0 });
      log(`[room] ${room.name}: +${String(m.name || m.id).slice(0, 14)} (${room.players.size} in room)`);
    } else {
      known.name = String(m.name || known.name).slice(0, 14);
      if (typeof m.avatar === 'string' && m.avatar) known.avatar = m.avatar;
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
    // v5.0: hand the joiner the room's chat history DIRECTLY (a private
    // publish on the room topic — no echo to the rest of the room)
    if (room.chatLog && room.chatLog.length) {
      wsSend(st, wsEncode(2, mqttPublishFrame(room.topic, JSON.stringify({ t: 'chat', hist: room.chatLog.slice(-11) }))));
    }
  } else if (m && m.t === 'leave' && m.id) {
    if (room.players.delete(m.id)) {
      log(`[room] ${room.name}: -${String(m.id).slice(0, 14)} (${room.players.size} in room)`);
      roomEmit(room);
      if (room.players.size === 0 && room.chatLog && room.chatLog.length) {
        room.chatLog = [];
        log(`[room] ${room.name}: chat history purged (room empty)`);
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
    // v5.0: an emptied room forgets its chat the moment the prune notices
    if (room.players.size === 0 && room.chatLog && room.chatLog.length) {
      room.chatLog = [];
      log(`[room] ${room.name}: chat history purged (room empty)`);
    }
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
  log(`   city map     : ${bases.map((b) => b + '/map/' + GLB_NAME).join('   ')}`);
  log(`   map status   : ${bases[0]}/api/map/status`);
  log(`   cache file   : ${SRC_IS_GLTF ? MAP_PATH : GLB_PATH}`);
  log(`   upstream     : ${MAP_URL}`);
  log(`   public servers: ${bases[0]}/api/servers  (${PUB_ROOM_COUNT} base rooms, cap ${PUB_ROOM_CAP}, more open automatically when full)`);
  log(`   integrity    : ${VERIFY ? 'sha256 ' + MAP_SHA256.slice(0, 12) + '…' : 'skipped'}`);
  log(`   reconnect    : dropped players' seats held ${Math.round(RC_GRACE_MS / 1000)}s (MQTT_RC_GRACE_MS)`);
  log(`   client patch : ${PATCH_ENABLED ? 'enabled (client-patch.diff)' : 'disabled'}`);
  log(`   storage guard: writes blocked when free space drops below ${fmtBytes(STORAGE_RESERVE_BYTES)} (STORAGE_RESERVE_MB) — /api/storage`);
  if (!CLIENT_HTML) logErr('   ⚠ no game client HTML found — drop index.html next to server.mjs or set CLIENT_HTML');
  log('─────────────────────────────────────────────────────────────');
  if (PRELOAD) runEnsure();                            // fetch the map on startup
  else log('[map] legacy map preload off (set MAP_PRELOAD=1 to fetch it) — the client builds Meridian Bay from models/city-kit.glb');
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
