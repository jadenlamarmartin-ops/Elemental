# ELEMENTAL — Split Deployment Guide (Vercel frontend + Railway backend)

This refactor splits the single-repo game into two deployables:

```
Elemental/
├── client/                 → deploy to VERCEL (static, free tier)
│   ├── index.html          the whole game (patched, see below)
│   ├── models/
│   │   ├── city-kit.glb    the 32-part realistic city kit (6.4 MB)
│   │   └── city-kit.json   per-part bounds + Sketchfab credits
│   └── vercel.json         cache headers
└── server/                 → deploy to RAILWAY (free tier, 512 MB / 1 vCPU)
    ├── server.mjs          MQTT relay + rooms + APIs (~750 lines, zero npm deps)
    ├── package.json        start script pins V8 heap at 350 MB
    └── .env.example        every environment variable, documented
```

## What changed and why

### Client (index.html) — 5 surgical patches, nothing else touched
1. **Bug fix:** removed the stray `this.surfacePass();` call — a function that
   never existed. It kept `CityKit.ready` permanently false (wrong "primitives"
   label in the build log and the Sketchfab asset-credits panel could stall).
2. **`window.ELEM_BACKEND`** — if defined, it replaces the hardcoded Railway
   URL as the backend origin (checked *before* the `?srv=` and localStorage
   overrides, which still work).
3. **`window.ELEM_PS_ORIGIN`** exported so any script scope can reach the
   backend; chat translation now calls the **Railway** `/api/translate`
   (Vercel has no `/api/*`).
4. **Room-full UX** — when every room is at its cap, the menu now says
   "All public servers are full" instead of silently doing nothing.

### Server — the monolith's 1,700 lines become ~750
| Removed | Why |
|---|---|
| 548 MB map download + GLB conversion pipeline (~550 lines) | the client builds Meridian Bay from `city-kit.glb`; the pipeline was dormant but still its own RAM/disk/attack-surface risk. `/map/*` now **302-redirects to the GitHub release CDN** — the big file never streams through Railway. |
| Static file serving (`/`, `/assets/`, `/models/`, patch layer, gzip cache) | the game client is served by Vercel now. `GET /` redirects to `FRONTEND_URL`. |
| Storage guard | only existed to protect the map download. |
| `express` dependency | was installed but never imported — the HTTP server is plain `node:http`. **The new backend has zero npm dependencies.** |

| Added / fixed | Why |
|---|---|
| `--max-old-space-size=350` in the start script | V8 heap is capped well under the 512 MB container so the OOM-killer never fires. |
| `MAX_ROOMS` (default 16) | the old `createRoom()` auto-opened rooms **without bound** — a bot flood joining repeatedly would grow memory forever on a 512 MB box. |
| Empty-room state reset | roster, chat history and counters are wiped the moment a room empties (the room object stays mapped so a reconnecting socket can't hit a dead topic — that would hang the player on "Finding a server…" forever). |
| Relay parse gate (`PARSE_MAX_BYTES = 2048`) | the old relay `JSON.parse`d **every** published message — including 60 KB avatar chunks and state snapshots. That was the hottest path on the CPU. Now only small messages (chat / heartbeat / hello / leave) are parsed; big ones relay as opaque bytes. The alive-refresh (`lastSeen`) runs *before* the gate, so pruning still works. |
| `MAX_AVATAR_CHARS` (2048) | the roster stored whatever `avatar` string a client sent, uncapped. Now it's a short URL/id by definition. |
| `ORIGIN_ALLOWLIST` | optional origin pinning for the WebSocket broker + APIs. |
| `/api/health` | now reports rooms/players/connections/RSS — your free-tier dashboard check. |

### What was ALREADY optimal (no change needed — just so you know)
- **There is no server simulation tick.** Clients publish their own state
  through the MQTT relay; the server has a single 10 s prune timer.
- State snapshots are **already quantized compact JSON** (`p:[x,y,z]` rounded
  to 2 decimals, short keys) at an **adaptive 6–14 Hz** with backpressure
  (snapshots are dropped when the socket buffer or WebRTC channel backs up).
- Client-side smoothing/interpolation of remote players already exists
  (67 interpolation call sites), including victim-side hit validation against
  position history — so 6–14 Hz updates still render at 60 FPS.

## Deploy steps

### 1. Vercel (frontend)
1. Push the `client/` folder to a GitHub repo (or deploy the folder directly).
2. In Vercel: **Add New → Project → Import**, framework preset **Other**, no
   build command, output directory = repo root. Deploy.
3. Note the URL, e.g. `https://elemental-yourname.vercel.app`.

### 2. Railway (backend)
1. In Railway: **New Project → Deploy from GitHub repo**, **Settings → Root
   Directory = `server`** (or push only the `server/` folder as its own repo).
2. Add the variables from `.env.example` — at minimum:
   `FRONTEND_URL=https://elemental-yourname.vercel.app`
   (Railway provides `PORT` automatically.)
3. Deploy. Railway runs `npm start` → `node --max-old-space-size=350 server.mjs`.
   No install step needed (zero dependencies).

### 3. Connect them
The client finds the backend in this priority order:
1. `window.ELEM_BACKEND` — edit `client/index.html`, add right after the first
   `<script>` tag: `<script>window.ELEM_BACKEND = 'https://your-app.up.railway.app';</script>`
   (recommended for production so every player gets it)
2. `?srv=https://your-app.up.railway.app` URL parameter (per-session override)
3. `localStorage.setItem('elemental.server', '<origin>')` (per-browser override)
4. the hardcoded default — currently
   `https://elemental-production-e20c42d3.up.railway.app`
   (edit the `RAILWAY` const in `client/index.html` if your Railway app changes)

### 4. Verify
```bash
curl -s https://your-app.up.railway.app/api/health        # {"ok":true, rooms, rss…}
curl -s https://your-app.up.railway.app/api/servers       # 8 rooms
curl -s https://your-app.up.railway.app/api/join-random   # a room id
curl -sI https://your-app.up.railway.app/map/whatever     # 302 → GitHub release CDN
curl -sI https://elemental-yourname.vercel.app/models/city-kit.glb   # 200, 6414024 bytes
```
Then open the Vercel URL → Join Public Server → Enter Arena. In the browser
console you should see:
`[city] Meridian Bay built … · kit` (not `· primitives`), and
`[citykit] primitives fallback` should never appear.

## Rollback
Nothing on GitHub changed in this refactor — your current Railway app keeps
running the old monolith until you point the client at the new one. To roll
back: clear `window.ELEM_BACKEND` / `?srv=` / the localStorage override and the
client falls back to the old default URL.
