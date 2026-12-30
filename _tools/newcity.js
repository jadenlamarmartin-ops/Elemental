// ═══ MERIDIAN BAY — the public-server city, generated in code ════════════════
// A 160 m square district: a glass-tower core, a mid-rise ring, a civic plaza,
// a park and a harbour basin in the south-west. A ring boulevard closes the
// grid and the seawall parapet sits exactly on the map edge, so the border you
// bump into is the border you can see.
//
// Two rules drive every placement:
//   1. ZONING — a prop may only stand on the ground classes it belongs to.
//      Trees never touch asphalt, lamps never land inside a building, nothing
//      is scattered blind and then "fixed" afterwards.
//   2. REAL COLLIDERS — every solid is registered from the footprint that is
//      actually drawn, with no invisible padding, so you stop when you touch.
//
// Everything heavy is merged or instanced. The skyline beyond the seawall is
// scenery only: no colliders, no shadows, one draw call.
// ═════════════════════════════════════════════════════════════════════════════

const CITY_HALF = 80;                 // the playable square is 160 m across

// Honest collider footprints for the kit parts. A street lamp's bounding box is
// 2 m wide because of its arm — colliding on that would stop you a metre from
// the pole, which is exactly the phantom-contact bug this rebuild removes.
const KIT_COL = {
  lamp_single: { r: 0.17 }, lamp_double: { r: 0.17 }, lamp_classic: { r: 0.14 },
  bench: { hw: 0.81, hd: 0.30 }, hydrant: { r: 0.16 }, trashcan: { r: 0.24 },
  mailbox: { hw: 0.24, hd: 0.29 }, bollard: { r: 0.09 },
  bus_stop: { hw: 1.79, hd: 0.83 }, traffic_light: { r: 0.16 },
  jersey: { hw: 1.0, hd: 0.30 }, cone: { r: 0.19 }, guard_fence: { hw: 0.98, hd: 0.06 },
  dumpster: { hw: 0.96, hd: 0.56 }, bike_rack: { hw: 0.9, hd: 0.8 },
  newsstand: { hw: 1.28, hd: 1.22 }, subway: { hw: 1.63, hd: 1.78 },
  recycling: { hw: 0.68, hd: 0.25 }, drink_fountain: { r: 0.22 },
  utility_box: { hw: 0.55, hd: 0.36 }, ev_charger: { hw: 0.28, hd: 0.21 },
  water_barrier: { hw: 0.7, hd: 0.23 },
};

function buildCityIntoScene(radius) {
  if (G.cityMap) return;
  const t0 = performance.now();
  const W = G.world;
  const q = (G.settings && G.settings.quality) || 'high';
  const castShadows = q !== 'low';
  const propShadows = q === 'high';
  const detail = q !== 'low';
  const rng = cityRng(20261230);
  const grp = new THREE.Group();
  const obstacles = [];
  const spawns = [];
  const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler();
  const _one = new THREE.Vector3(1, 1, 1), _p = new THREE.Vector3(), _s = new THREE.Vector3();

  // ── THE PLAN ───────────────────────────────────────────────────────────────
  const HX = radius, HZ = radius;
  const LINES = [-60, -30, 0, 30, 60];
  const ROAD_W = 12, HALF = ROAD_W / 2;
  const PITCH = 30;
  const BLOCK = PITCH - ROAD_W;              // 18 m block interior
  const WALK = 2.6;                          // sidewalk ring inside every block
  const LOT = BLOCK - WALK * 2;              // 12.8 m buildable lot
  const RING_I = 66, RING_O = 72;            // ring boulevard, inner / outer kerb
  const WALK_O = 76.5;                       // promenade paving ends, verge begins
  const WALL = 79.2;                         // the seawall parapet — the real edge
  const CENTERS = [-45, -15, 15, 45];
  const GY = 0.14;                           // sidewalk / lot finished level

  const PLAN = {
    '-45,-45': 'mid', '-15,-45': 'tower', '15,-45': 'tower', '45,-45': 'apartment',
    '-45,-15': 'mid', '-15,-15': 'tower', '15,-15': 'plaza', '45,-15': 'mid',
    '-45,15': 'basin', '-15,15': 'basin', '15,15': 'tower', '45,15': 'park',
    '-45,45': 'basin', '-15,45': 'basin', '15,45': 'apartment', '45,45': 'mid',
  };
  const blockType = (cx, cz) => PLAN[cx + ',' + cz] || 'mid';
  const PARKS = [];
  for (const cx of CENTERS) for (const cz of CENTERS) if (blockType(cx, cz) === 'park') PARKS.push([cx, cz]);

  // the harbour owns the four south-west blocks and the two streets between
  // them; the avenues that bound it stay dry, so the waterfront reads as a
  // basin ringed by roads rather than a grid sliced in half
  const LAKE = { x: -30, z: 30, rx: 20, rz: 18, level: -0.5, bed: -2.6 };
  const lakeN = (x, z) => { const dx = (x - LAKE.x) / LAKE.rx, dz = (z - LAKE.z) / LAKE.rz; return dx * dx + dz * dz; };
  const inLake = (x, z) => lakeN(x, z) < 1;
  const inBasin = (x, z) => x > -60 && x < 0 && z > 0 && z < 60;
  const basinLand = (x, z) => x > -54 && x < -6 && z > 6 && z < 54;

  function isRoad(x, z) {
    const ax = Math.abs(x), az = Math.abs(z);
    if (ax > RING_O || az > RING_O) return false;
    if (ax > RING_I || az > RING_I) return true;          // the ring boulevard
    if (inBasin(x, z)) return false;                      // water, not asphalt
    for (const a of LINES) if (Math.abs(x - a) < HALF || Math.abs(z - a) < HALF) return true;
    return false;
  }
  function groundClassAt(x, z) {
    if (Math.abs(x) > HX || Math.abs(z) > HZ) return 'void';
    if (isRoad(x, z)) return 'road';
    if (inLake(x, z)) return 'water';
    if (basinLand(x, z)) return 'promenade';
    const ax = Math.abs(x), az = Math.abs(z);
    if (ax > RING_O || az > RING_O) return ax > WALK_O || az > WALK_O ? 'verge' : 'promenade';
    for (const cx of CENTERS) for (const cz of CENTERS) {
      if (Math.abs(x - cx) <= BLOCK / 2 && Math.abs(z - cz) <= BLOCK / 2) {
        const t = blockType(cx, cz);
        if (t === 'park') return 'park';
        if (t === 'plaza') return 'plaza';
        return Math.abs(x - cx) > LOT / 2 || Math.abs(z - cz) > LOT / 2 ? 'sidewalk' : 'lot';
      }
    }
    return 'verge';
  }

  // ── THE ONE GATE every prop goes through ───────────────────────────────────
  // `allow` lists the ground classes this prop is legal on. Buildings are
  // registered before any furniture is placed, so the overlap test is what
  // keeps lamps out of walls and trees out of the carriageway.
  function placeOK(x, z, r, allow) {
    if (Math.abs(x) > WALL - r - 0.35 || Math.abs(z) > WALL - r - 0.35) return false;
    if (allow.indexOf(groundClassAt(x, z)) < 0) return false;
    for (const o of obstacles) {
      if (o.box) {
        if (Math.abs(x - o.x) < o.hw + r + 0.12 && Math.abs(z - o.z) < o.hd + r + 0.12) return false;
      } else if (Math.hypot(x - o.x, z - o.z) < o.r + r + 0.12) return false;
    }
    return true;
  }
  const GREEN = ['park', 'verge'];

  // ── textures ───────────────────────────────────────────────────────────────
  const facades = ['warm', 'slate', 'sand', 'brick', 'glass'].map((key, vi) => cityTex('facade_' + key, 512, 512, (c) => {
    const r2 = cityRng(0xC1F1 + vi * 17);
    const wall = vi === 0 ? '#8d8578' : vi === 1 ? '#6f7580' : vi === 2 ? '#9c927c' : vi === 3 ? '#8a5a48' : '#41576b';
    c.fillStyle = wall; c.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 90; i++) {
      c.fillStyle = 'rgba(0,0,0,' + (r2() * 0.05).toFixed(3) + ')';
      c.fillRect(r2() * 512, r2() * 512, 2 + r2() * 5, 30 + r2() * 130);
    }
    if (vi === 3) {
      for (let y = 0; y < 512; y += 16) {
        c.fillStyle = 'rgba(60,38,28,0.5)'; c.fillRect(0, y, 512, 2);
        const off = ((y / 16) % 2) * 30;
        for (let x = -off; x < 512; x += 60) c.fillRect(x, y, 2, 16);
        for (let i = 0; i < 60; i++) {
          c.fillStyle = 'rgba(' + (r2() > 0.5 ? '255,190,150' : '70,40,30') + ',' + (r2() * 0.1).toFixed(3) + ')';
          c.fillRect(r2() * 512, r2() * 512, 40 + r2() * 30, 10 + r2() * 6);
        }
      }
    }
    const bay = 128;
    for (let bx = 0; bx < 4; bx++) for (let by = 0; by < 4; by++) {
      if (vi === 4) break;
      const x = bx * bay + 26, y = by * bay + 30, w = bay - 52, h = bay - 62;
      c.fillStyle = 'rgba(20,20,24,0.9)'; c.fillRect(x - 6, y - 6, w + 12, h + 12);
      const lit = r2() < 0.14;
      c.fillStyle = lit ? '#ffd98a' : (vi === 1 ? '#3a4a5c' : '#46586b');
      c.fillRect(x, y, w, h);
      if (!lit) {
        const gr = c.createLinearGradient(x, y, x, y + h);
        gr.addColorStop(0, 'rgba(190,210,235,0.45)'); gr.addColorStop(0.5, 'rgba(120,140,165,0.15)');
        gr.addColorStop(1, 'rgba(60,70,85,0.35)');
        c.fillStyle = gr; c.fillRect(x, y, w, h);
      }
      c.fillStyle = 'rgba(15,15,18,0.85)';
      c.fillRect(x + w / 2 - 2, y, 4, h);
      c.fillRect(x, y + h / 2 - 2, w, 4);
    }
    if (vi === 4) {
      for (let by = 0; by < 8; by++) {
        const y = by * 64, lit = r2() < 0.1;
        c.fillStyle = 'rgba(16,20,26,0.95)'; c.fillRect(0, y + 6, 512, 52);
        c.fillStyle = lit ? '#ffd98a' : '#2e4257';
        c.fillRect(4, y + 10, 504, 44);
        const gr = c.createLinearGradient(0, y + 10, 0, y + 54);
        gr.addColorStop(0, 'rgba(200,220,240,0.4)'); gr.addColorStop(1, 'rgba(40,55,75,0.45)');
        c.fillStyle = gr; c.fillRect(4, y + 10, 504, 44);
        for (let x = 0; x <= 512; x += 64) { c.fillStyle = 'rgba(12,14,18,0.9)'; c.fillRect(x - 2, y + 6, 4, 52); }
        c.fillStyle = 'rgba(20,22,26,0.9)'; c.fillRect(0, y, 512, 6);
      }
    }
  }, 1, 1));
  // one tile = 4 m of asphalt / 2 m of paving, applied per-face so nothing stretches
  const asphaltTex = cityTex('asphalt2', 256, 256, (c, w, h) => {
    const r2 = cityRng(991);
    c.fillStyle = '#33353a'; c.fillRect(0, 0, w, h);
    for (let i = 0; i < 2600; i++) {
      const g = 38 + r2() * 34;
      c.fillStyle = 'rgba(' + (g | 0) + ',' + (g | 0) + ',' + ((g + 6) | 0) + ',0.5)';
      c.fillRect(r2() * w, r2() * h, 1 + r2() * 2.5, 1 + r2() * 2.5);
    }
  }, 1, 1);
  const paverTex = cityTex('paver2', 256, 256, (c, w, h) => {
    const r2 = cityRng(992);
    c.fillStyle = '#9a978f'; c.fillRect(0, 0, w, h);
    for (let i = 0; i < 1500; i++) {
      const g = 140 + r2() * 40;
      c.fillStyle = 'rgba(' + (g | 0) + ',' + (g | 0) + ',' + ((g - 6) | 0) + ',0.4)';
      c.fillRect(r2() * w, r2() * h, 1 + r2() * 2, 1 + r2() * 2);
    }
    c.strokeStyle = 'rgba(70,68,64,0.55)'; c.lineWidth = 2;
    for (let i = 0; i <= 4; i++) {
      c.beginPath(); c.moveTo(i * 64, 0); c.lineTo(i * 64, h); c.stroke();
      c.beginPath(); c.moveTo(0, i * 64); c.lineTo(w, i * 64); c.stroke();
    }
  }, 1, 1);
  function cityPbrPair(seed, size, hStr) {
    const hv = document.createElement('canvas'); hv.width = hv.height = size;
    const hc = hv.getContext('2d');
    const r2 = cityRng(seed);
    hc.fillStyle = '#808080'; hc.fillRect(0, 0, size, size);
    for (let i = 0; i < size * 22; i++) {
      const g = 128 + (r2() * 2 - 1) * hStr;
      hc.fillStyle = 'rgb(' + (g | 0) + ',' + (g | 0) + ',' + (g | 0) + ')';
      hc.fillRect(r2() * size, r2() * size, 1 + r2() * 2.4, 1 + r2() * 2.4);
    }
    const hImg = hc.getImageData(0, 0, size, size).data;
    const nv = document.createElement('canvas'); nv.width = nv.height = size;
    const nc = nv.getContext('2d');
    const nImg = nc.createImageData(size, size);
    const at = (x, y) => hImg[(((y + size) % size) * size + ((x + size) % size)) * 4];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const dX = (at(x - 1, y) - at(x + 1, y)) / 255 * 2.2;
      const dY = (at(x, y - 1) - at(x, y + 1)) / 255 * 2.2;
      const l = Math.hypot(dX, dY, 1);
      const k = (y * size + x) * 4;
      nImg.data[k] = ((-dX / l) * 0.5 + 0.5) * 255;
      nImg.data[k + 1] = ((-dY / l) * 0.5 + 0.5) * 255;
      nImg.data[k + 2] = (1 / l) * 0.5 * 255 + 127;
      nImg.data[k + 3] = 255;
    }
    nc.putImageData(nImg, 0, 0);
    const nTex = new THREE.CanvasTexture(nv);
    nTex.wrapS = nTex.wrapT = THREE.RepeatWrapping;
    const rTex = new THREE.CanvasTexture(hv);
    rTex.wrapS = rTex.wrapT = THREE.RepeatWrapping;
    return { normalMap: nTex, roughnessMap: rTex };
  }
  const pbrGround = cityPbrPair(311, 128, 26);
  const pbrFacade = cityPbrPair(312, 128, 14);
  const roofTex = cityTex('roof', 128, 128, (c, w, h) => {
    const r2 = cityRng(993);
    c.fillStyle = '#4a4a4e'; c.fillRect(0, 0, w, h);
    for (let i = 0; i < 700; i++) {
      const g = 60 + r2() * 30;
      c.fillStyle = 'rgba(' + (g | 0) + ',' + (g | 0) + ',' + (g | 0) + ',0.45)';
      c.fillRect(r2() * w, r2() * h, 2 + r2() * 3, 2 + r2() * 3);
    }
  }, 2, 2);
  const shopTex = cityTex('shopfront', 512, 128, (c, w, h) => {
    const r2 = cityRng(994);
    c.fillStyle = '#26282c'; c.fillRect(0, 0, w, h);
    c.fillStyle = '#1b1d21'; c.fillRect(0, 0, w, 26);
    for (let b = 0; b < 4; b++) {
      const x = b * 128;
      c.fillStyle = 'rgba(220,200,150,0.16)'; c.fillRect(x + 10, 4, 108, 16);
      c.fillStyle = '#101418'; c.fillRect(x + 12, 30, 104, 84);
      const gr = c.createLinearGradient(0, 30, 0, 114);
      gr.addColorStop(0, 'rgba(150,190,230,0.35)'); gr.addColorStop(1, 'rgba(20,26,34,0.6)');
      c.fillStyle = gr; c.fillRect(x + 12, 30, 104, 84);
      if (r2() < 0.7) { c.fillStyle = 'rgba(255,214,140,0.5)'; c.fillRect(x + 18 + r2() * 60, 40, 22, 30); }
      c.fillStyle = '#2c2f34'; c.fillRect(x + 58, 30, 10, 84);
      c.fillStyle = 'rgba(10,12,14,0.9)'; c.fillRect(x, 26, 128, 4);
    }
  }, 1, 1);
  const grassTex = cityTex('grass2', 128, 128, (c, w, h) => {
    const r2 = cityRng(995);
    c.fillStyle = '#557f3d'; c.fillRect(0, 0, w, h);
    for (let i = 0; i < 1400; i++) {
      c.fillStyle = r2() > 0.5 ? 'rgba(110,150,80,0.35)' : 'rgba(60,95,45,0.35)';
      c.fillRect(r2() * w, r2() * h, 1 + r2() * 2, 1 + r2() * 3);
    }
  }, 1, 1);

  const facadeMats = facades.map((t) => new THREE.MeshStandardMaterial({ map: t, roughness: 0.86, metalness: 0.04, normalMap: pbrFacade.normalMap, roughnessMap: pbrFacade.roughnessMap, normalScale: new THREE.Vector2(0.7, 0.7) }));
  const roofMat = new THREE.MeshStandardMaterial({ map: roofTex, roughness: 0.95, normalMap: pbrGround.normalMap, roughnessMap: pbrGround.roughnessMap, normalScale: new THREE.Vector2(0.5, 0.5) });
  const baseMat = new THREE.MeshStandardMaterial({ map: shopTex, roughness: 0.85, metalness: 0.05 });
  const sidewalkMat = new THREE.MeshStandardMaterial({ map: paverTex, roughness: 0.94, normalMap: pbrGround.normalMap, roughnessMap: pbrGround.roughnessMap, normalScale: new THREE.Vector2(0.8, 0.8) });
  const asphaltMat = new THREE.MeshStandardMaterial({ map: asphaltTex, roughness: 0.96, normalMap: pbrGround.normalMap, roughnessMap: pbrGround.roughnessMap, normalScale: new THREE.Vector2(0.65, 0.65) });
  const grassMat = new THREE.MeshStandardMaterial({ map: grassTex, roughness: 1, normalMap: pbrGround.normalMap, roughnessMap: pbrGround.roughnessMap, normalScale: new THREE.Vector2(0.6, 0.6) });
  const dashMat = new THREE.MeshStandardMaterial({ color: 0xd8d5c8, roughness: 0.9 });
  const stoneMat = new THREE.MeshStandardMaterial({ color: 0x8f8b82, roughness: 0.9 });
  const kerbMat = new THREE.MeshStandardMaterial({ color: 0xa8a49a, roughness: 0.92 });
  const waterMat = new THREE.MeshStandardMaterial({ color: 0x2f6f8f, emissive: 0x18465e, emissiveIntensity: 0.5, roughness: 0.15, transparent: true, opacity: 0.88 });
  if (typeof MaterialFX !== 'undefined') MaterialFX.register(waterMat, 'water');

  // ── ground: explicit, non-overlapping rectangles ───────────────────────────
  // The road network is swept out of a grid of cells so no two asphalt planes
  // ever share a pixel (coplanar overlap = z-fighting). Anything that is not a
  // street is simply not drawn as one.
  function flatRect(x0, x1, z0, z1, tile) {
    const w = x1 - x0, d = z1 - z0;
    const g = new THREE.PlaneGeometry(w, d);
    g.rotateX(-Math.PI / 2);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w / tile, uv.getY(i) * d / tile);
    g.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
    return g;
  }
  const edges = new Set([-HX, HX, -RING_O, -RING_I, RING_I, RING_O, -WALK_O, WALK_O]);
  for (const a of LINES) { edges.add(a - HALF); edges.add(a + HALF); }
  const E = [...edges].sort((a, b) => a - b);
  const roadGeos = [], walkGeos = [], grassGeos = [];
  for (let i = 0; i < E.length - 1; i++) for (let j = 0; j < E.length - 1; j++) {
    const x0 = E[i], x1 = E[i + 1], z0 = E[j], z1 = E[j + 1];
    const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
    if (isRoad(mx, mz)) roadGeos.push(flatRect(x0, x1, z0, z1, 4));
    else if (Math.abs(mx) > RING_O || Math.abs(mz) > RING_O) {
      if (Math.abs(mx) > WALK_O || Math.abs(mz) > WALK_O) grassGeos.push(flatRect(x0, x1, z0, z1, 3));
      else walkGeos.push(flatRect(x0, x1, z0, z1, 2));
    }
  }
  // the harbour promenade: one paved apron with the basin cut out of it
  {
    const sh = new THREE.Shape();
    sh.moveTo(-54, -54); sh.lineTo(-6, -54); sh.lineTo(-6, -6); sh.lineTo(-54, -6); sh.closePath();
    const hole = new THREE.Path();
    hole.absellipse(LAKE.x, -LAKE.z, LAKE.rx, LAKE.rz, 0, Math.PI * 2, true);
    sh.holes.push(hole);
    const g = new THREE.ShapeGeometry(sh, 48);
    const uv = g.attributes.uv, pos = g.attributes.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) / 2, pos.getY(i) / 2);
    g.rotateX(-Math.PI / 2);
    walkGeos.push(g);
  }
  const roadMesh = new THREE.Mesh(cityMerge(roadGeos), asphaltMat);
  roadMesh.position.y = 0.02; roadMesh.receiveShadow = true;
  const walkMesh = new THREE.Mesh(cityMerge(walkGeos), sidewalkMat);
  walkMesh.position.y = GY; walkMesh.receiveShadow = true;
  const vergeMesh = new THREE.Mesh(cityMerge(grassGeos), grassMat);
  vergeMesh.position.y = 0.06; vergeMesh.receiveShadow = true;
  grp.add(roadMesh, walkMesh, vergeMesh);

  // terrain under the district, and the far ground the skyline stands on
  const terrain = new THREE.Mesh(new THREE.PlaneGeometry(HX * 2 + 12, HZ * 2 + 12), grassMat);
  terrain.rotation.x = -Math.PI / 2; terrain.position.y = -0.04; terrain.receiveShadow = true;
  const farGround = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600),
    new THREE.MeshStandardMaterial({ color: 0x4a4a48, roughness: 1 }));
  farGround.rotation.x = -Math.PI / 2; farGround.position.y = -0.16;
  grp.add(terrain, farGround);

  // ── block slabs: kerb, lot, park lawn, plaza paving ────────────────────────
  const lotGeos = [], parkGeos = [], plazaGeos = [], kerbGeos = [];
  for (const cx of CENTERS) for (const cz of CENTERS) {
    const t = blockType(cx, cz);
    if (t === 'basin') continue;
    const h = BLOCK / 2;
    const kg = new THREE.BoxGeometry(BLOCK + 0.3, GY, BLOCK + 0.3);
    kg.translate(cx, GY / 2, cz);
    kerbGeos.push(kg);
    if (t === 'park') {
      const g = flatRect(cx - h + 0.15, cx + h - 0.15, cz - h + 0.15, cz + h - 0.15, 3);
      g.translate(0, GY + 0.01, 0); parkGeos.push(g);
    } else if (t === 'plaza') {
      const g = flatRect(cx - h + 0.15, cx + h - 0.15, cz - h + 0.15, cz + h - 0.15, 1.6);
      g.translate(0, GY + 0.01, 0); plazaGeos.push(g);
    } else {
      const g = flatRect(cx - LOT / 2, cx + LOT / 2, cz - LOT / 2, cz + LOT / 2, 2);
      g.translate(0, GY + 0.005, 0); lotGeos.push(g);
    }
  }
  for (const [list, mat] of [[kerbGeos, kerbMat], [lotGeos, sidewalkMat], [parkGeos, grassMat], [plazaGeos, sidewalkMat]]) {
    if (!list.length) continue;
    const m = new THREE.Mesh(cityMerge(list), mat);
    m.receiveShadow = true; grp.add(m);
  }

  // ── THE HARBOUR BASIN ──────────────────────────────────────────────────────
  {
    const sandMat = new THREE.MeshStandardMaterial({ color: 0x9a8a68, roughness: 1, side: THREE.DoubleSide,
      normalMap: pbrGround.normalMap, roughnessMap: pbrGround.roughnessMap, normalScale: new THREE.Vector2(0.5, 0.5) });
    const H = -LAKE.bed + 0.06;
    const bank = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.76, H, 56, 1, true), sandMat);
    bank.scale.set(LAKE.rx, 1, LAKE.rz);
    bank.position.set(LAKE.x, 0.03 - H / 2, LAKE.z);
    bank.receiveShadow = true;
    const bed = new THREE.Mesh(new THREE.CircleGeometry(1, 56), new THREE.MeshStandardMaterial({ color: 0x6f6448, roughness: 1 }));
    bed.rotation.x = -Math.PI / 2; bed.scale.set(LAKE.rx * 0.76, LAKE.rz * 0.76, 1);
    bed.position.set(LAKE.x, LAKE.bed, LAKE.z); bed.receiveShadow = true;
    const lakeWaterMat = makeLakeWaterMat(LAKE);
    G.lakeWaterMat = lakeWaterMat;
    const surf = new THREE.Mesh(new THREE.CircleGeometry(1, 80), lakeWaterMat);
    surf.rotation.x = -Math.PI / 2; surf.scale.set(LAKE.rx * 0.995, LAKE.rz * 0.995, 1);
    surf.position.set(LAKE.x, LAKE.level, LAKE.z);
    surf.renderOrder = 1;
    syncLakeWater();
    const shore = new THREE.Mesh(new THREE.RingGeometry(0.985, 1.06, 64), stoneMat);
    shore.rotation.x = -Math.PI / 2; shore.scale.set(LAKE.rx, LAKE.rz, 1);
    shore.position.set(LAKE.x, GY + 0.02, LAKE.z); shore.receiveShadow = true;
    grp.add(bank, bed, surf, shore);

    const reedSpots = [], rockSpots = [];
    for (let i = 0; i < 72; i++) {
      const a = rng() * Math.PI * 2, n = 0.9 + rng() * 0.07;
      const rx2 = LAKE.x + Math.cos(a) * LAKE.rx * n, rz2 = LAKE.z + Math.sin(a) * LAKE.rz * n;
      if (rng() < 0.7) reedSpots.push([rx2, rz2, 0.7 + rng() * 0.9, rng() * Math.PI]);
      else rockSpots.push([rx2, rz2, 0.35 + rng() * 0.5, rng() * Math.PI]);
    }
    const reeds = new THREE.InstancedMesh(new THREE.ConeGeometry(0.09, 1.5, 5), new THREE.MeshStandardMaterial({ color: 0x5d7a3a, roughness: 1 }), reedSpots.length);
    reedSpots.forEach((s, i) => {
      _e.set(rand(-0.12, 0.12), s[3], rand(-0.12, 0.12)); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], 0.45 * s[2] - 0.2, s[1]), _q, _s.set(s[2], s[2], s[2]));
      reeds.setMatrixAt(i, _m4);
    });
    reeds.instanceMatrix.needsUpdate = true;
    const rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.5, 0), new THREE.MeshStandardMaterial({ color: 0x7d7a72, roughness: 0.95 }), rockSpots.length);
    rockSpots.forEach((s, i) => {
      _e.set(rng() * 0.5, s[3], rng() * 0.5); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], 0.02, s[1]), _q, _s.set(s[2], s[2] * 0.7, s[2]));
      rocks.setMatrixAt(i, _m4);
    });
    rocks.instanceMatrix.needsUpdate = true;
    rocks.castShadow = propShadows;
    grp.add(reeds, rocks);

    // the pier reaches west from the east shore — standable, fightable
    const pierMat = new THREE.MeshStandardMaterial({ color: 0x7a5c3e, roughness: 0.9 });
    const px = LAKE.x + LAKE.rx - 3.4;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(7.6, 0.18, 2.4), pierMat);
    deck.position.set(px, GY + 0.06, LAKE.z);
    deck.castShadow = castShadows; deck.receiveShadow = true;
    grp.add(deck);
    const postGeos = [];
    for (const ox of [-3.1, 0, 3.1]) for (const oz of [-1.0, 1.0]) {
      const g = new THREE.CylinderGeometry(0.11, 0.13, 2.8, 6);
      g.translate(px + ox, GY - 1.3, LAKE.z + oz);
      postGeos.push(g);
    }
    grp.add(new THREE.Mesh(cityMerge(postGeos), pierMat));
    obstacles.push({ x: px, z: LAKE.z, r: 4.0, hw: 3.8, hd: 1.2, h: GY + 0.15, box: true });

    // boathouse on the north apron — a real building with a real footprint
    const bhx = LAKE.x - 8, bhz = LAKE.z - LAKE.rz - 4.6;
    const bh = new THREE.Mesh(cityScaleBoxUV(new THREE.BoxGeometry(9, 5.2, 6), 9, 5.2, 6, 7.5), facadeMats[2]);
    bh.position.set(bhx, GY + 2.6, bhz);
    bh.castShadow = castShadows; bh.receiveShadow = true;
    const bhRoof = new THREE.Mesh(new THREE.BoxGeometry(9.6, 0.4, 6.6), roofMat);
    bhRoof.position.set(bhx, GY + 5.4, bhz); bhRoof.castShadow = castShadows;
    grp.add(bh, bhRoof);
    obstacles.push({ x: bhx, z: bhz, r: Math.hypot(4.5, 3), hw: 4.5, hd: 3, h: GY + 5.6, box: true });
  }

  // ── BUILDINGS ──────────────────────────────────────────────────────────────
  const bodies = [], caps = [], lids = [], bases = [], plantGeos = [];
  const aptSpots = [];
  function addBox(list, bx, by, bz, w, h, d, tile) {
    const g = tile ? cityScaleBoxUV(new THREE.BoxGeometry(w, h, d), w, h, d, tile) : new THREE.BoxGeometry(w, h, d);
    g.translate(bx, by, bz);
    list.push(g);
    return g;
  }
  function addBody(bx, by, bz, w, h, d, tile, mat) {
    bodies.push({ g: cityScaleBoxUV(new THREE.BoxGeometry(w, h, d), w, h, d, tile).translate(bx, by, bz), m: mat });
  }
  function solidBox(x, z, w, d, top) {
    obstacles.push({ x, z, r: Math.hypot(w, d) / 2, hw: w / 2, hd: d / 2, h: top, box: true });
  }
  for (const cx of CENTERS) for (const cz of CENTERS) {
    const t = blockType(cx, cz);
    if (t === 'basin' || t === 'park' || t === 'plaza') continue;
    if (t === 'tower') {
      // retail podium fills the lot; the shaft rises out of it with a setback crown
      const pod = LOT, podH = 3.8;
      addBox(bases, cx, GY + podH / 2, cz, pod, podH, pod, podH);
      addBox(caps, cx, GY + podH + 0.16, cz, pod + 0.5, 0.32, pod + 0.5);
      solidBox(cx, cz, pod, pod, GY + podH + 0.32);
      const tw = 9 + rng() * 2.4, td = 9 + rng() * 2.4;
      const th = 30 + rng() * 24;
      addBody(cx, GY + podH + th / 2, cz, tw, th, td, 24, facadeMats[4]);
      addBox(caps, cx, GY + podH + th + 0.3, cz, tw + 0.6, 0.6, td + 0.6);
      const cw = tw * 0.62, cd = td * 0.62, ch = 3.4 + rng() * 3;
      addBody(cx, GY + podH + th + 0.6 + ch / 2, cz, cw, ch, cd, 24, facadeMats[4]);
      addBox(lids, cx, GY + podH + th + 0.6 + ch + 0.1, cz, cw, 0.2, cd);
      solidBox(cx, cz, tw, td, GY + podH + th + 0.6);
      for (let k = 0; k < 3; k++) {
        addBox(plantGeos, cx + (rng() - 0.5) * (tw - 3), GY + podH + th + 0.95, cz + (rng() - 0.5) * (td - 3), 1.5, 0.7, 1.1);
      }
      addBox(plantGeos, cx, GY + podH + th + ch + 2.4, cz, 0.16, 4.2, 0.16);
    } else if (t === 'apartment') {
      const s = 0.55 + rng() * 0.13;
      const yaw = rng() < 0.5 ? 0 : Math.PI / 2;
      const sz = CityKit.size('bld_apartment') || [14.03, 26, 17.11];
      const w = (yaw ? sz[2] : sz[0]) * s, d = (yaw ? sz[0] : sz[2]) * s, h = sz[1] * s;
      aptSpots.push([cx, cz, s, yaw]);
      solidBox(cx, cz, w, d, GY + h + 0.36);
      addBox(caps, cx, GY + h + 0.18, cz, w + 0.4, 0.36, d + 0.4);
    } else {
      // mid-rise perimeter block: four corner masses around a cross alley.
      // The alley is a real fight lane straight through the block.
      const bw = 5.6, off = LOT / 2 - bw / 2;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const bx = cx + sx * off, bz = cz + sz * off;
        const h = 11 + rng() * 9;
        addBody(bx, GY + h / 2, bz, bw, h, bw, 7.5, facadeMats[(rng() * 4) | 0]);
        addBox(bases, bx, GY + 1.6, bz, bw + 0.12, 3.2, bw + 0.12, 3.2);
        addBox(caps, bx, GY + h + 0.24, bz, bw + 0.44, 0.48, bw + 0.44);
        addBox(lids, bx, GY + h + 0.06, bz, bw - 0.1, 0.12, bw - 0.1);
        solidBox(bx, bz, bw + 0.12, bw + 0.12, GY + h + 0.48);
        if (rng() < 0.55) addBox(plantGeos, bx + (rng() - 0.5) * 2.4, GY + h + 0.85, bz + (rng() - 0.5) * 2.4, 1.4, 0.7, 1.0);
      }
    }
  }
  {
    const byMat = new Map();
    for (const b of bodies) {
      const arr = byMat.get(b.m) || [];
      arr.push(b.g);
      byMat.set(b.m, arr);
    }
    for (const [m, arr] of byMat) {
      const mesh = new THREE.Mesh(cityMerge(arr), m);
      mesh.castShadow = castShadows; mesh.receiveShadow = true;
      grp.add(mesh);
    }
    for (const [list, mat, cast] of [[caps, roofMat, true], [lids, roofMat, false], [bases, baseMat, true], [plantGeos, roofMat, false]]) {
      if (!list.length) continue;
      const mesh = new THREE.Mesh(cityMerge(list), mat);
      mesh.castShadow = cast && castShadows; mesh.receiveShadow = true;
      grp.add(mesh);
    }
  }
  // the kit's PBR apartment blocks — one InstancedMesh per material slice
  if (aptSpots.length) {
    const fb = new THREE.BoxGeometry(14.03, 26, 17.11); fb.translate(0, 13, 0);
    const apt = CityKit.prop('bld_apartment', aptSpots.length, fb, facadeMats[1]);
    aptSpots.forEach((s, i) => {
      _e.set(0, s[3], 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], GY, s[1]), _q, _s.set(s[2], s[2], s[2]));
      apt.set(i, _m4);
    });
    apt.flush();
    apt.shadow(castShadows, true);
    grp.add(apt.grp);
  }

  // ── street markings ────────────────────────────────────────────────────────
  {
    const dash = [], cross = [], mh = [];
    const nearLine = (v, pad) => LINES.some((l) => Math.abs(v - l) < HALF + pad);
    for (const a of LINES) {
      for (let s = -RING_I + 3; s <= RING_I - 3; s += 6.5) {
        if (nearLine(s, 2.6)) continue;
        if (!inBasin(a, s)) dash.push([a, s, Math.PI / 2]);
        if (!inBasin(s, a)) dash.push([s, a, 0]);
      }
    }
    const rc = (RING_I + RING_O) / 2;
    for (let s = -RING_I + 4; s <= RING_I - 4; s += 6.5) {
      dash.push([s, -rc, 0], [s, rc, 0], [-rc, s, Math.PI / 2], [rc, s, Math.PI / 2]);
    }
    const dashes = new THREE.InstancedMesh(new THREE.BoxGeometry(2.6, 0.02, 0.34), dashMat, dash.length);
    dash.forEach((s, i) => {
      _e.set(0, s[2], 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], 0.045, s[1]), _q, _one);
      dashes.setMatrixAt(i, _m4);
    });
    dashes.instanceMatrix.needsUpdate = true;
    grp.add(dashes);

    for (const a of LINES) for (const b of LINES) {
      if (inBasin(a, b)) continue;
      for (let k = -3; k <= 3; k++) {
        const off = k * 1.25;
        cross.push([a + off, b - HALF - 1.5, 0], [a + off, b + HALF + 1.5, 0]);
        cross.push([a - HALF - 1.5, b + off, 1], [a + HALF + 1.5, b + off, 1]);
      }
      if (rng() < 0.6) mh.push([a + rand(-3, 3), b + rand(-3, 3)]);
    }
    const cw = new THREE.InstancedMesh(new THREE.BoxGeometry(0.55, 0.02, 2.6), new THREE.MeshStandardMaterial({ color: 0xd6d4cb, roughness: 0.9 }), cross.length);
    cross.forEach((s, i) => {
      _e.set(0, s[2] === 0 ? 0 : Math.PI / 2, 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], 0.046, s[1]), _q, _one);
      cw.setMatrixAt(i, _m4);
    });
    cw.instanceMatrix.needsUpdate = true;
    grp.add(cw);
    if (mh.length) {
      const m = new THREE.InstancedMesh(new THREE.CircleGeometry(0.55, 12), new THREE.MeshStandardMaterial({ color: 0x1f2125, roughness: 0.55, metalness: 0.35 }), mh.length);
      mh.forEach((s, i) => { _q.identity(); _m4.compose(_p.set(s[0], 0.042, s[1]), _q, _one); m.setMatrixAt(i, _m4); });
      m.instanceMatrix.needsUpdate = true;
      grp.add(m);
    }
  }

  // ── STREET FURNITURE — every piece gated by zoning + overlap ───────────────
  const lampSpots = [], treeSpots = [], saplingSpots = [], carSpots = [];
  const kitSpots = {};
  function kitJob(name, x, z, yaw, allow, hp) {
    const col = KIT_COL[name] || { r: 0.4 };
    const sz = CityKit.size(name) || [0.8, 1, 0.8];
    const c = Math.abs(Math.cos(yaw)), s = Math.abs(Math.sin(yaw));
    const hw = col.hw != null ? col.hw * c + col.hd * s : col.r;
    const hd = col.hw != null ? col.hw * s + col.hd * c : col.r;
    const r = Math.max(hw, hd);
    // a candidate that fails the gate is nudged, never forced through it
    let spot = null;
    if (placeOK(x, z, r, allow)) spot = [x, z];
    else {
      for (let k = 0; k < 8 && !spot; k++) {
        const jx = x + rand(-1.3, 1.3), jz = z + rand(-1.3, 1.3);
        if (placeOK(jx, jz, r, allow)) spot = [jx, jz];
      }
    }
    if (!spot) return false;
    const ob = col.hw != null
      ? { x: spot[0], z: spot[1], r, hw, hd, h: GY + sz[1], box: true }
      : { x: spot[0], z: spot[1], r, h: GY + sz[1] };
    obstacles.push(ob);
    (kitSpots[name] = kitSpots[name] || []).push({ x: spot[0], z: spot[1], yaw, ob, hp });
    return true;
  }
  const WALKWAY = ['sidewalk', 'plaza', 'promenade'];
  // lamps stand on the sidewalk corners, arms over the kerb — never the road
  for (const cx of CENTERS) for (const cz of CENTERS) {
    if (blockType(cx, cz) === 'basin') continue;
    const e = BLOCK / 2 - WALK / 2;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const x = cx + sx * e, z = cz + sz * e;
      if (kitJob('lamp_single', x, z, Math.atan2(-sz, -sx), WALKWAY, 30)) lampSpots.push([x, z, 5.55]);
    }
  }
  for (let s = -60; s <= 60; s += 20) {
    for (const [x, z, yaw] of [[s, -74.5, Math.PI / 2], [s, 74.5, -Math.PI / 2], [-74.5, s, Math.PI], [74.5, s, 0]]) {
      if (kitJob('lamp_single', x, z, yaw, ['promenade'], 30)) lampSpots.push([x, z, 5.55]);
    }
  }
  for (const a of [-30, 0, 30]) for (const b of [-30, 0, 30]) {
    if (inBasin(a, b)) continue;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      kitJob('traffic_light', a + sx * (HALF + 1.3), b + sz * (HALF + 1.3), Math.atan2(-sz, -sx), ['sidewalk'], 26);
    }
  }
  for (const cx of CENTERS) for (const cz of CENTERS) {
    if (blockType(cx, cz) === 'basin') continue;
    const e = BLOCK / 2 - WALK / 2;
    const along = rng() < 0.5, t1 = rand(-4, 4);
    if (along) {
      kitJob('bench', cx + t1, cz + e, 0, WALKWAY, 25);
      kitJob('trashcan', cx + t1 + 2.2, cz + e, 0, WALKWAY, 18);
      kitJob('hydrant', cx - e, cz + t1, 0, ['sidewalk'], 22);
    } else {
      kitJob('bench', cx + e, cz + t1, Math.PI / 2, WALKWAY, 25);
      kitJob('trashcan', cx + e, cz + t1 + 2.2, Math.PI / 2, WALKWAY, 18);
      kitJob('hydrant', cx + t1, cz - e, 0, ['sidewalk'], 22);
    }
    if (rng() < 0.4) kitJob('mailbox', cx - e, cz - t1, 0, ['sidewalk'], 20);
    if (rng() < 0.3) kitJob('bike_rack', cx + rand(-5, 5), cz - e, 0, WALKWAY, 24);
    if (rng() < 0.22) kitJob('utility_box', cx - e, cz + rand(-5, 5), Math.PI / 2, ['sidewalk'], 26);
    if (rng() < 0.18) kitJob('ev_charger', cx + e, cz + rand(-5, 5), Math.PI / 2, ['sidewalk'], 22);
    if (rng() < 0.16) kitJob('recycling', cx + rand(-5, 5), cz + e, 0, ['sidewalk'], 20);
    if (rng() < 0.12) kitJob('drink_fountain', cx + rand(-5, 5), cz - e, 0, WALKWAY, 20);
    if (blockType(cx, cz) === 'mid' && rng() < 0.6) kitJob('dumpster', cx + rand(-4, 4), cz + e, 0, ['sidewalk'], 34);
  }
  kitJob('bus_stop', -45 - 7.9, -18, Math.PI / 2, ['sidewalk'], 40);
  kitJob('bus_stop', 45 + 7.9, 18, -Math.PI / 2, ['sidewalk'], 40);
  kitJob('newsstand', 15 - 7.6, -15 + 4.5, 0, ['plaza', 'sidewalk'], 45);
  kitJob('subway', 45 + 5, 15 - 5.5, 0, ['park'], 60);
  // roadworks on the ring: barriers and cones, legally on the asphalt
  for (let i = 0; i < 5; i++) kitJob('jersey', -50 + i * 2.4, -69, 0, ['road'], 30);
  for (let i = 0; i < 6; i++) kitJob('cone', -52 + i * 1.8, -66.6, 0, ['road'], 8);

  // ── trees: lawn and verge only, plus saplings in plaza planters ────────────
  const planterSpots = [];
  for (const [cx, cz] of PARKS) {
    for (let i = 0; i < 11; i++) {
      const a = rng() * Math.PI * 2, r = 2.4 + rng() * 6.2;
      const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
      if (!placeOK(x, z, 0.6, GREEN)) continue;
      const ob = { x, z, r: 0.3, h: GY + 3.0 };
      obstacles.push(ob);
      treeSpots.push([x, z, 0.78 + rng() * 0.3, rng(), ob]);
    }
    for (let b = 0; b < 4; b++) kitJob('bench', cx + rand(-6, 6), cz + rand(-6, 6), rng() * Math.PI * 2, ['park'], 25);
  }
  for (let i = 0; i < 110; i++) {
    const side = (rng() * 4) | 0, t = rand(-74, 74), d = rand(WALK_O + 0.6, WALL - 1.0);
    const x = side === 0 ? t : side === 1 ? t : side === 2 ? -d : d;
    const z = side === 0 ? -d : side === 1 ? d : t;
    if (!placeOK(x, z, 0.6, GREEN)) continue;
    const ob = { x, z, r: 0.3, h: GY + 3.0 };
    obstacles.push(ob);
    treeSpots.push([x, z, 0.72 + rng() * 0.34, rng(), ob]);
  }
  for (const cx of CENTERS) for (const cz of CENTERS) {
    if (blockType(cx, cz) !== 'plaza') continue;
    const b1 = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.7, 0.9, 28), stoneMat);
    b1.position.set(cx, GY + 0.45, cz); b1.castShadow = castShadows; b1.receiveShadow = true;
    const wat = new THREE.Mesh(new THREE.CylinderGeometry(3.0, 3.0, 0.16, 28), waterMat);
    wat.position.set(cx, GY + 0.86, cz);
    const col = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.66, 2.0, 14), stoneMat);
    col.position.set(cx, GY + 1.9, cz); col.castShadow = castShadows;
    const bowl = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 0.95, 0.3, 18), stoneMat);
    bowl.position.set(cx, GY + 3.0, cz); bowl.castShadow = castShadows;
    grp.add(b1, wat, col, bowl);
    obstacles.push({ x: cx, z: cz, r: 3.7, h: GY + 0.95 });
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI / 2 + Math.PI / 4, r = 6.4;
      const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
      if (!placeOK(x, z, 1.15, ['plaza', 'sidewalk'])) continue;
      planterSpots.push([x, z]);
      saplingSpots.push([x, z, 0.5 + rng() * 0.12, rng(), null]);
      obstacles.push({ x, z, r: 1.15, hw: 1.1, hd: 1.1, h: GY + 0.52, box: true });
    }
  }
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 + 0.3;
    const x = LAKE.x + Math.cos(a) * (LAKE.rx + 3.6), z = LAKE.z + Math.sin(a) * (LAKE.rz + 3.6);
    if (!placeOK(x, z, 1.15, ['promenade'])) continue;
    planterSpots.push([x, z]);
    saplingSpots.push([x, z, 0.46 + rng() * 0.12, rng(), null]);
    obstacles.push({ x, z, r: 1.15, hw: 1.1, hd: 1.1, h: GY + 0.52, box: true });
  }
  if (planterSpots.length) {
    const pl = new THREE.InstancedMesh(new THREE.BoxGeometry(2.2, 0.5, 2.2), stoneMat, planterSpots.length);
    const cp = new THREE.InstancedMesh(new THREE.BoxGeometry(1.95, 0.1, 1.95), grassMat, planterSpots.length);
    planterSpots.forEach((s, i) => {
      _q.identity();
      _m4.compose(_p.set(s[0], GY + 0.25, s[1]), _q, _one); pl.setMatrixAt(i, _m4);
      _m4.compose(_p.set(s[0], GY + 0.52, s[1]), _q, _one); cp.setMatrixAt(i, _m4);
    });
    pl.instanceMatrix.needsUpdate = true; cp.instanceMatrix.needsUpdate = true;
    pl.castShadow = propShadows; pl.receiveShadow = true;
    grp.add(pl, cp);
  }

  // ── parked cars: marked bays against the kerb, clear of every crossing ─────
  for (const a of LINES) {
    for (let s = -RING_I + 6; s <= RING_I - 6; s += 6.4) {
      if (LINES.some((l) => Math.abs(s - l) < HALF + 4.6)) continue;
      if (rng() < 0.45) continue;
      const side = rng() < 0.5 ? -1 : 1;
      const bay = a + side * (HALF - 1.1);
      if (placeOK(bay, s, 1.0, ['road'])) carSpots.push([bay, s, 0]);
      if (placeOK(s, bay, 1.0, ['road'])) carSpots.push([s, bay, 1]);
    }
  }

  // ── instantiate the kit props ──────────────────────────────────────────────
  const grounded = (g, h) => { g.translate(0, h / 2, 0); return g; };
  const FALLBACK = {
    lamp_single: [grounded(new THREE.CylinderGeometry(0.09, 0.13, 5.9, 6), 5.9), new THREE.MeshStandardMaterial({ color: 0x4c4f55, roughness: 0.6, metalness: 0.5 })],
    bench: [grounded(new THREE.BoxGeometry(1.62, 0.9, 0.6), 0.9), new THREE.MeshStandardMaterial({ color: 0x6a4e34, roughness: 0.9 })],
    trashcan: [grounded(new THREE.CylinderGeometry(0.24, 0.2, 1.0, 8), 1.0), new THREE.MeshStandardMaterial({ color: 0x3c4a3e, roughness: 0.8, metalness: 0.2 })],
    hydrant: [grounded(new THREE.CylinderGeometry(0.14, 0.18, 0.78, 8), 0.78), new THREE.MeshStandardMaterial({ color: 0xb3342c, roughness: 0.6, metalness: 0.3 })],
    traffic_light: [grounded(new THREE.BoxGeometry(0.3, 3.3, 0.3), 3.3), new THREE.MeshStandardMaterial({ color: 0x2f3338, roughness: 0.7 })],
    car: [grounded(new THREE.BoxGeometry(1.81, 1.3, 4.55), 1.3), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.55 })],
  };
  const KIND = { trashcan: 'bin', lamp_single: 'lamp', lamp_double: 'lamp', lamp_classic: 'lamp' };
  for (const name in kitSpots) {
    const list = kitSpots[name];
    const fb = FALLBACK[name] || [grounded(new THREE.BoxGeometry(0.6, 1, 0.6), 1), new THREE.MeshStandardMaterial({ color: 0x8a8a8a, roughness: 0.85 })];
    const h = CityKit.prop(name, list.length, fb[0], fb[1]);
    if (!h.ims.length) continue;
    list.forEach((s, i) => {
      _e.set(0, s.yaw, 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s.x, GY, s.z), _q, _one);
      h.set(i, _m4);
      PropDamage.register(KIND[name] || name, s.x, s.z, s.ob,
        h.parts(i, [s.x, GY, s.z], [1, 1, 1], s.yaw), { yaw: s.yaw, color: 0x6a6a6a, hp: s.hp });
    });
    h.flush();
    h.shadow(propShadows, name === 'bus_stop' || name === 'newsstand' || name === 'subway');
    grp.add(h.grp);
  }

  // ── trees: real bark + leaf clusters from the kit, two size classes ────────
  function plantTrees(spots, barkName, leafName, baseY, fbH) {
    if (!spots.length) return;
    const bark = CityKit.prop(barkName, spots.length,
      grounded(new THREE.CylinderGeometry(0.16, 0.24, fbH * 0.4, 6), fbH * 0.4),
      new THREE.MeshStandardMaterial({ color: 0x6e4f34, roughness: 0.95 }));
    const leaf = CityKit.prop(leafName, spots.length,
      grounded(new THREE.IcosahedronGeometry(fbH * 0.3, 0), fbH * 0.8),
      new THREE.MeshStandardMaterial({ color: 0x4d7a3a, roughness: 0.9 }));
    const greens = [0x4d7a3a, 0x5c8a40, 0x3f6d33, 0x6b9448, 0x55803d];
    spots.forEach((s, i) => {
      const sc = s[2], yaw = s[3] * Math.PI * 2;
      _e.set(0, yaw, 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], baseY, s[1]), _q, _s.set(sc, sc, sc));
      bark.set(i, _m4); leaf.set(i, _m4);
      const col = new THREE.Color(greens[(s[3] * greens.length) | 0]);
      leaf.color(i, col);
      PropDamage.register('tree', s[0], s[1], s[4] || null,
        bark.parts(i, [s[0], baseY, s[1]], [sc, sc, sc], yaw)
          .concat(leaf.parts(i, [s[0], baseY, s[1]], [sc, sc, sc], yaw, col.getHex())),
        { yaw, color: 0x6e4f34, hp: 45 });
    });
    bark.flush(); leaf.flush();
    bark.shadow(propShadows, false); leaf.shadow(propShadows, false);
    grp.add(bark.grp, leaf.grp);
  }
  plantTrees(treeSpots, 'tree_bark', 'tree_leaves', GY, 8);
  plantTrees(saplingSpots, 'tree_sm_bark', 'tree_sm_leaves', GY + 0.5, 4.6);

  // ── parked cars from the kit ───────────────────────────────────────────────
  if (carSpots.length) {
    const cars = CityKit.prop('car', carSpots.length, FALLBACK.car[0], FALLBACK.car[1]);
    const palette = [0xb4443c, 0x3c6fb4, 0xd8d8da, 0x2e3236, 0xd9a531, 0x5a705a, 0x8a4f9e];
    carSpots.forEach((s, i) => {
      const yaw = s[2] === 0 ? 0 : Math.PI / 2;      // the kit car's length runs along Z
      _e.set(0, yaw, 0); _q.setFromEuler(_e);
      _m4.compose(_p.set(s[0], 0.03, s[1]), _q, _one);
      cars.set(i, _m4);
      const col = palette[(rng() * palette.length) | 0];
      cars.color(i, new THREE.Color(col));
      const ob = s[2] === 0
        ? { x: s[0], z: s[1], r: 2.45, hw: 0.91, hd: 2.28, h: 1.33, box: true }
        : { x: s[0], z: s[1], r: 2.45, hw: 2.28, hd: 0.91, h: 1.33, box: true };
      obstacles.push(ob);
      PropDamage.register('car', s[0], s[1], ob, cars.parts(i, [s[0], 0.03, s[1]], [1, 1, 1], yaw, col),
        { yaw, color: col, hp: 60 });
    });
    cars.flush();
    cars.shadow(propShadows, false);
    grp.add(cars.grp);
  }

  // ── THE SEAWALL: the border you can see is the border you hit ──────────────
  {
    const wallGeos = [], railGeos = [];
    const T = 0.45, WH = 1.05;
    for (const [x0, x1, z0, z1] of [
      [-HX, HX, -WALL - T / 2, -WALL + T / 2], [-HX, HX, WALL - T / 2, WALL + T / 2],
      [-WALL - T / 2, -WALL + T / 2, -HX, HX], [WALL - T / 2, WALL + T / 2, -HX, HX],
    ]) {
      const w = x1 - x0, d = z1 - z0;
      addBox(wallGeos, (x0 + x1) / 2, WH / 2, (z0 + z1) / 2, w, WH, d);
      addBox(railGeos, (x0 + x1) / 2, WH + 0.42, (z0 + z1) / 2, w, 0.09, d);
      solidBox((x0 + x1) / 2, (z0 + z1) / 2, w, d, WH + 0.5);
    }
    const wm = new THREE.Mesh(cityMerge(wallGeos), stoneMat);
    wm.castShadow = castShadows; wm.receiveShadow = true;
    const railMat = new THREE.MeshStandardMaterial({ color: 0x3a3f45, roughness: 0.5, metalness: 0.6 });
    grp.add(wm, new THREE.Mesh(cityMerge(railGeos), railMat));
    const bal = [];
    for (let s = -HX + 1; s <= HX - 1; s += 1.6) bal.push([s, -WALL], [s, WALL], [-WALL, s], [WALL, s]);
    const bm = new THREE.InstancedMesh(new THREE.BoxGeometry(0.06, 0.45, 0.06), railMat, bal.length);
    bal.forEach((s, i) => { _q.identity(); _m4.compose(_p.set(s[0], WH + 0.2, s[1]), _q, _one); bm.setMatrixAt(i, _m4); });
    bm.instanceMatrix.needsUpdate = true;
    grp.add(bm);
  }

  // ── THE FAR SKYLINE — scenery only, no colliders, one draw call ────────────
  if (detail) {
    const far = [];
    const r2 = cityRng(778811);
    for (let i = 0; i < 210; i++) {
      const a = r2() * Math.PI * 2, d = 108 + r2() * 250;
      const x = Math.cos(a) * d, z = Math.sin(a) * d;
      if (Math.abs(x) < HX + 16 && Math.abs(z) < HZ + 16) continue;
      const w = 9 + r2() * 22, dp = 9 + r2() * 22, h = 14 + r2() * r2() * 120;
      const g = new THREE.BoxGeometry(w, h, dp);
      g.translate(x, h / 2 - 0.2, z);
      far.push(g);
    }
    if (far.length) {
      const fm = new THREE.Mesh(cityMerge(far), new THREE.MeshStandardMaterial({ color: 0x5b6472, roughness: 0.9, metalness: 0.05 }));
      grp.add(fm);
    }
  }

  LampGlow.build(lampSpots, grp);

  // ── spawn points: crossings, street midpoints, park and promenade ──────────
  {
    const push = (x, z) => {
      if (Math.abs(x) > WALL - 3 || Math.abs(z) > WALL - 3) return;
      const c = groundClassAt(x, z);
      if (c === 'water' || c === 'void') return;
      if (spawns.some((s) => Math.hypot(s.x - x, s.z - z) < 5)) return;
      for (const o of obstacles) {
        if (o.box) { if (Math.abs(x - o.x) < o.hw + 1.0 && Math.abs(z - o.z) < o.hd + 1.0) return; }
        else if (Math.hypot(x - o.x, z - o.z) < o.r + 1.0) return;
      }
      spawns.push({ x, z });
    };
    for (const a of LINES) for (const b of LINES) push(a, b);
    for (const a of LINES) for (let i = 0; i < LINES.length - 1; i++) {
      const m = (LINES[i] + LINES[i + 1]) / 2;
      push(m, a); push(a, m);
    }
    for (const [cx, cz] of PARKS) { push(cx + 5, cz); push(cx - 5, cz - 4); }
    for (let s = -60; s <= 60; s += 30) { push(s, -75); push(s, 75); push(-75, s); push(75, s); }
    push(-30, 8); push(-52, 30); push(-8, 30);
  }

  let drawCalls = 0;
  grp.traverse((o) => { if (o.isMesh || o.isInstancedMesh) drawCalls++; });
  G.scene.add(grp);
  G.cityMap = grp;
  G.cityGrid = { lines: LINES, half: HALF, R: RING_I, ring: (RING_I + RING_O) / 2 };
  if (W) {
    W.cityObstacles = obstacles; W.citySpawns = spawns;
    W.cityGrid = G.cityGrid;
    W.cityBounds = { hx: HX, hz: HZ };       // the containment square IS the map edge
    W.lake = LAKE;
    W.cityGround = { asphalt: asphaltTex.image, asphaltRep: 1, paver: paverTex.image, paverRep: 1,
      grass: grassTex.image, grassRep: 1, parks: PARKS, lake: LAKE,
      pitch: PITCH, slabHalf: BLOCK / 2, R: HX };
  }
  console.log('[city] Meridian Bay built in ' + Math.round(performance.now() - t0) + ' ms — ' +
    obstacles.length + ' colliders · ' + spawns.length + ' spawns · ' + drawCalls + ' draw calls · ' +
    (CityKit.ready ? 'kit' : 'primitives'));
}