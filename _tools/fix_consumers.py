import io, sys
p = r"C:\Users\Jaden\Desktop\Elemental Game Folder\Elemental\index.html"
s = io.open(p, encoding="utf-8", newline="").read()
nl = "\r\n" if "\r\n" in s else "\n"

def rep(old, new, n=1):
    global s
    old = old.replace("\n", nl); new = new.replace("\n", nl)
    c = s.count(old)
    assert c == n, "count %d != %d for: %s" % (c, n, old[:90])
    s = s.replace(old, new)

# ── 1. road paint: derive from the live grid instead of the dead 23 m constants ──
rep("""// Geometry mirrors buildCityIntoScene exactly: LINES every 23 m, ROAD_W 9,
// dashes 2.6 long / 0.34 wide every 6.5 m from -74, crosswalk stripes 0.5 × 2.3
// spaced 1.15 apart on every approach of each crossing (city radius 85).
const _CITY_LINES = [-69, -46, -23, 0, 23, 46, 69];
function cityRoadPaintAt(x, z) {
  const HALF = 4.5, NEAR = HALF + 2.6;
  for (const a of _CITY_LINES) for (const b of _CITY_LINES) {
    if (Math.hypot(a, b) > 81 || (a === 0 && b === 0)) continue;   // same guard as the build
    for (let k = -2; k <= 2; k++) {
      const off = k * 1.15;
      if (Math.abs(x - (a + off)) < 0.25 && Math.abs(Math.abs(z - b) - (HALF + 1.35)) < 1.15) return 0xd6d4cb;
      if (Math.abs(z - (b + off)) < 0.25 && Math.abs(Math.abs(x - a) - (HALF + 1.35)) < 1.15) return 0xd6d4cb;
    }
  }
  for (const a of _CITY_LINES) {
    if (Math.abs(x - a) < 0.17) {            // road running along z at x = a
      const sc = -74 + Math.round((z + 74) / 6.5) * 6.5;
      if (sc >= -74 && sc <= 74 && Math.abs(z - sc) <= 1.3 && !_CITY_LINES.some((l) => Math.abs(sc - l) < NEAR) && Math.hypot(a, sc) <= 83) return 0xd8d5c8;
    }
    if (Math.abs(z - a) < 0.17) {            // road running along x at z = a
      const sc = -74 + Math.round((x + 74) / 6.5) * 6.5;
      if (sc >= -74 && sc <= 74 && Math.abs(x - sc) <= 1.3 && !_CITY_LINES.some((l) => Math.abs(sc - l) < NEAR) && Math.hypot(sc, a) <= 83) return 0xd8d5c8;
    }
  }
  return 0;
}""",
"""// The stripe positions are generated from G.cityGrid with the SAME sequences
// buildCityIntoScene uses, so a rock torn out of a crosswalk picks up the paint.
function cityRoadPaintAt(x, z) {
  const grid = G.cityGrid;
  if (!grid) return 0;
  const P = grid._paint || (grid._paint = (() => {
    const L = grid.lines, HALF = grid.half, R = grid.R;
    const dash = [], ring = [], cross = [];
    for (let s = -R + 3; s <= R - 3; s += 6.5) if (!L.some((l) => Math.abs(s - l) < HALF + 2.6)) dash.push(s);
    for (let s = -R + 4; s <= R - 4; s += 6.5) ring.push(s);
    for (let k = -3; k <= 3; k++) cross.push(k * 1.25);
    return { dash, ring, cross, rc: grid.ring, off: HALF + 1.5 };
  })());
  const L = grid.lines, HALF = grid.half;
  const basin = (a, b) => a > -60 && a < 0 && b > 0 && b < 60;
  for (const a of L) for (const b of L) {
    if (basin(a, b)) continue;
    const dx = x - a, dz = z - b;
    if (Math.abs(Math.abs(dz) - P.off) < 1.3) {
      for (const o of P.cross) if (Math.abs(dx - o) < 0.275) return 0xd6d4cb;
    }
    if (Math.abs(Math.abs(dx) - P.off) < 1.3) {
      for (const o of P.cross) if (Math.abs(dz - o) < 0.275) return 0xd6d4cb;
    }
  }
  for (const a of L) {
    if (Math.abs(x - a) < 0.17 && !basin(a, z)) {
      for (const s of P.dash) if (Math.abs(z - s) <= 1.3) return 0xd8d5c8;
    }
    if (Math.abs(z - a) < 0.17 && !basin(x, a)) {
      for (const s of P.dash) if (Math.abs(x - s) <= 1.3) return 0xd8d5c8;
    }
  }
  if (Math.abs(Math.abs(z) - P.rc) < 0.17) {
    for (const s of P.ring) if (Math.abs(x - s) <= 1.3) return 0xd8d5c8;
  }
  if (Math.abs(Math.abs(x) - P.rc) < 0.17) {
    for (const s of P.ring) if (Math.abs(z - s) <= 1.3) return 0xd8d5c8;
  }
  return 0;
}""")

# ── 2. ground colour: live pitch, world-scale tiling, and water reads as water ──
rep("""    const g = w.cityGround;
    const pitch = 23, cxN""",
"""    const g = w.cityGround;
    const LK = g.lake;
    if (LK) {
      const lx = (x - LK.x) / LK.rx, lz = (z - LK.z) / LK.rz;
      if (lx * lx + lz * lz < 1) return out.setHex(0x2f6f8f);
    }
    const pitch = g.pitch || 23, cxN""")

rep("""    const S = cv.width;
    const u = (x / g.R) * 0.5 + 0.5, v = (-z / g.R) * 0.5 + 0.5;
    const rep2 = inPark ? g.grassRep : onSlab ? g.paverRep : g.asphaltRep;
    const px = Math.floor(((u * rep2) % 1 + 1) % 1 * (S - 1));
    const py = Math.floor((1 - (((v * rep2) % 1 + 1) % 1)) * (S - 1));""",
"""    const S = cv.width;
    // the ground meshes tile their canvas at a fixed real-world size per face
    const tile = inPark ? 3 : onSlab ? 2 : 4;
    const u = x / tile, v = -z / tile;
    const px = Math.floor(((u % 1) + 1) % 1 * (S - 1));
    const py = Math.floor((1 - (((v % 1) + 1) % 1)) * (S - 1));""")

# ── 3. lamp halo sits at the real head height of whatever lamp was placed ──
rep("spots.forEach((s, i) => { arr[i * 3] = s[0]; arr[i * 3 + 1] = 4.72; arr[i * 3 + 2] = s[1]; });",
    "spots.forEach((s, i) => { arr[i * 3] = s[0]; arr[i * 3 + 1] = s[2] != null ? s[2] : 4.72; arr[i * 3 + 2] = s[1]; });")

# ── 4. traffic: lanes inside the carriageway, and the kit car instead of two boxes ──
rep("""const CityTraffic = {
  cars: [], _booted: false,
  palette: [0xb4443c, 0x3c6fb4, 0xd8d8da, 0x2e3236, 0xd9a531, 0x5a705a, 0x8a4f9e],
  boot() {
    if (!G.cityMapLive || !G.cityGrid || this.cars.length) return;
    const grid = G.cityGrid;
    const lanes = [];
    for (const a of grid.lines) {
      lanes.push({ axis: 0, fixed: a - grid.half - 2.0, dir: 1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 0, fixed: a + grid.half + 2.0, dir: -1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 1, fixed: a - grid.half - 2.0, dir: -1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 1, fixed: a + grid.half + 2.0, dir: 1, from: -grid.R + 2, to: grid.R - 2 });
    }""",
"""const CityTraffic = {
  cars: [], _booted: false, _kit: null,
  palette: [0xb4443c, 0x3c6fb4, 0xd8d8da, 0x2e3236, 0xd9a531, 0x5a705a, 0x8a4f9e],
  _m4: new THREE.Matrix4(), _q: new THREE.Quaternion(), _e: new THREE.Euler(),
  _p: new THREE.Vector3(), _one: new THREE.Vector3(1, 1, 1),
  boot() {
    if (!G.cityMapLive || !G.cityGrid || this.cars.length) return;
    const grid = G.cityGrid;
    const lanes = [];
    // the lane runs INSIDE the carriageway. The outer 1.1 m of each half is a
    // parking bay, so traffic keeps clear of both the kerb and the parked cars.
    const LANE = Math.max(1.6, Math.min(2.4, grid.half - 3.4));
    for (const a of grid.lines) {
      lanes.push({ axis: 0, fixed: a - LANE, dir: 1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 0, fixed: a + LANE, dir: -1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 1, fixed: a - LANE, dir: -1, from: -grid.R + 2, to: grid.R - 2 });
      lanes.push({ axis: 1, fixed: a + LANE, dir: 1, from: -grid.R + 2, to: grid.R - 2 });
    }""")

rep("""    this._geoB = this._geoB || new THREE.BoxGeometry(4.1, 1.05, 1.85);
    this._geoC = this._geoC || new THREE.BoxGeometry(2.15, 0.78, 1.62);
    this._matC = this._matC || new THREE.MeshStandardMaterial({ color: 0x1d2733, roughness: 0.15, metalness: 0.4 });
    const n = G.isMobile ? 7 : 14;
    for (let i = 0; i < n; i++) {
      const ln = lanes[(Math.random() * lanes.length) | 0];
      const grp = new THREE.Group();
      const bm = new THREE.MeshStandardMaterial({ color: this.palette[(Math.random() * this.palette.length) | 0], roughness: 0.35, metalness: 0.55 });
      const body = new THREE.Mesh(this._geoB, bm);
      const cab = new THREE.Mesh(this._geoC, this._matC);
      cab.position.set(ln.axis === 0 ? 0 : -0.35, 0.62, ln.axis === 0 ? -0.35 : 0);
      grp.add(body, cab);
      const t = ln.from + Math.random() * (ln.to - ln.from);
      const x = ln.axis === 0 ? ln.fixed : t, z = ln.axis === 0 ? t : ln.fixed;
      grp.position.set(x, 0.72, z);
      grp.rotation.y = ln.axis === 0 ? Math.PI / 2 : 0;   // the body's length follows the lane
      G.scene.add(grp);
      this.cars.push({ grp, ln, t, base: rand(6, 9.5), speed: 7 });
    }
    this._booted = true;
  },""",
"""    // the harbour replaces four blocks outright — those avenues stop at the
    // water rather than driving across the promenade
    for (const ln of lanes) {
      if (ln.axis === 0 && ln.fixed > -60 && ln.fixed < 0) ln.to = Math.min(ln.to, -0.5);
      if (ln.axis === 1 && ln.fixed > 0 && ln.fixed < 60) ln.from = Math.max(ln.from, 0.5);
    }
    const usable = lanes.filter((ln) => ln.to - ln.from > 8);
    if (!usable.length) return;
    const n = G.isMobile ? 7 : 14;
    const fb = new THREE.BoxGeometry(1.81, 1.3, 4.55); fb.translate(0, 0.65, 0);
    const kit = CityKit.prop('car', n, fb,
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.55 }));
    kit.shadow(!G.settings || G.settings.quality !== 'low', false);
    G.scene.add(kit.grp);
    this._kit = kit;
    for (let i = 0; i < n; i++) {
      const ln = usable[(Math.random() * usable.length) | 0];
      const t = ln.from + Math.random() * (ln.to - ln.from);
      kit.color(i, new THREE.Color(this.palette[(Math.random() * this.palette.length) | 0]));
      this.cars.push({ i, ln, t, base: rand(6, 9.5), speed: 7 });
    }
    this._place();
    this._booted = true;
  },
  _place() {
    const kit = this._kit;
    if (!kit) return;
    for (const c of this.cars) {
      const ln = c.ln;
      const x = ln.axis === 0 ? ln.fixed : c.t, z = ln.axis === 0 ? c.t : ln.fixed;
      // the kit car's length runs along +Z, so axis 0 (travel along Z) needs no yaw
      const yaw = ln.axis === 0 ? (ln.dir > 0 ? 0 : Math.PI) : (ln.dir > 0 ? Math.PI / 2 : -Math.PI / 2);
      this._e.set(0, yaw, 0); this._q.setFromEuler(this._e);
      this._m4.compose(this._p.set(x, 0.03, z), this._q, this._one);
      kit.set(c.i, this._m4);
    }
    kit.flush();
  },""")

rep("""      c.t += ln.dir * c.speed * dt;
      if (c.t > ln.to) c.t = ln.from + 1;
      if (c.t < ln.from) c.t = ln.to - 1;
      const x = ln.axis === 0 ? ln.fixed : c.t, z = ln.axis === 0 ? c.t : ln.fixed;
      c.grp.position.set(x, 0.72, z);
      // soft body resolve: the car's footprint pushes a body out (nobody clips through traffic)
      const hw = ln.axis === 1 ? 2.35 : 1.3, hd = ln.axis === 1 ? 1.3 : 2.35;""",
"""      c.t += ln.dir * c.speed * dt;
      if (c.t > ln.to) c.t = ln.from + 1;
      if (c.t < ln.from) c.t = ln.to - 1;
      const x = ln.axis === 0 ? ln.fixed : c.t, z = ln.axis === 0 ? c.t : ln.fixed;
      // soft body resolve: the car's REAL footprint pushes a body out — no
      // invisible margin, so you are shoved only when you actually touch it
      const hw = ln.axis === 1 ? 2.28 : 0.91, hd = ln.axis === 1 ? 0.91 : 2.28;""")

rep("""        }
      }
    }
  },
  shutdown() {
    for (const c of this.cars) {
      G.scene.remove(c.grp);
      const body = c.grp.children[0];
      if (body && body.material) body.material.dispose();
    }
    this.cars = [];
    this._booted = false;
  },
};""",
"""        }
      }
    }
    this._place();
  },
  shutdown() {
    if (this._kit) {
      G.scene.remove(this._kit.grp);
      for (const im of this._kit.ims) im.dispose();   // instance buffers only; the kit keeps its geometry
      this._kit = null;
    }
    this.cars = [];
    this._booted = false;
  },
};""")

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("all consumer fixes applied")