import io
p = r"C:\Users\Jaden\Desktop\Elemental Game Folder\Elemental\index.html"
s = io.open(p, encoding="utf-8", newline="").read()
nl = "\r\n" if "\r\n" in s else "\n"

def rep(old, new, n=1):
    global s
    old = old.replace("\n", nl); new = new.replace("\n", nl)
    c = s.count(old)
    assert c == n, "count %d != %d for: %s" % (c, n, old[:90])
    s = s.replace(old, new)

# ── the water was buried: both ground planes sat ABOVE the lake surface ────────
rep("""  // terrain under the district, and the far ground the skyline stands on
  const terrain = new THREE.Mesh(new THREE.PlaneGeometry(HX * 2 + 12, HZ * 2 + 12), grassMat);
  terrain.rotation.x = -Math.PI / 2; terrain.position.y = -0.04; terrain.receiveShadow = true;
  const farGround = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600),
    new THREE.MeshStandardMaterial({ color: 0x4a4a48, roughness: 1 }));
  farGround.rotation.x = -Math.PI / 2; farGround.position.y = -0.16;
  grp.add(terrain, farGround);""",
"""  // Terrain under the district, and the far ground the skyline stands on.
  // Both are cut open over the basin: a solid plane at y = -0.04 would lie
  // ABOVE the water at -0.5 and the harbour would render as a grass field.
  function groundPlate(half, hole) {
    const sh = new THREE.Shape();
    sh.moveTo(-half, -half); sh.lineTo(half, -half); sh.lineTo(half, half); sh.lineTo(-half, half); sh.closePath();
    if (hole) {
      const p = new THREE.Path();
      p.absellipse(hole.x, -hole.z, hole.rx, hole.rz, 0, Math.PI * 2, true);
      sh.holes.push(p);
    }
    const g = new THREE.ShapeGeometry(sh, 64);
    const uv = g.attributes.uv, pos = g.attributes.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) / 3, pos.getY(i) / 3);
    g.rotateX(-Math.PI / 2);
    return g;
  }
  const terrain = new THREE.Mesh(groundPlate(HX + 6, LAKE), grassMat);
  terrain.position.y = -0.04; terrain.receiveShadow = true;
  // the far ground stops where the district starts, so it can never cover it
  const farShape = new THREE.Shape();
  farShape.moveTo(-800, -800); farShape.lineTo(800, -800); farShape.lineTo(800, 800); farShape.lineTo(-800, 800); farShape.closePath();
  const farHole = new THREE.Path();
  const fh = HX + 6;
  farHole.moveTo(-fh, -fh); farHole.lineTo(-fh, fh); farHole.lineTo(fh, fh); farHole.lineTo(fh, -fh); farHole.closePath();
  farShape.holes.push(farHole);
  const farGeo = new THREE.ShapeGeometry(farShape, 1);
  const fuv = farGeo.attributes.uv, fpos = farGeo.attributes.position;
  for (let i = 0; i < fuv.count; i++) fuv.setXY(i, fpos.getX(i) / 24, fpos.getY(i) / 24);
  farGeo.rotateX(-Math.PI / 2);
  const farGround = new THREE.Mesh(farGeo,
    new THREE.MeshStandardMaterial({ color: 0x4a4a48, roughness: 1 }));
  farGround.position.y = -0.16;
  grp.add(terrain, farGround);""")

# ── the skyline reads as a city, not grey monoliths ───────────────────────────
rep("""  if (detail) {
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
  }""",
"""  if (detail) {
    const far = [];
    const r2 = cityRng(778811);
    for (let i = 0; i < 230; i++) {
      const a = r2() * Math.PI * 2, d = 122 + r2() * 260;
      const x = Math.cos(a) * d, z = Math.sin(a) * d;
      if (Math.abs(x) < HX + 20 && Math.abs(z) < HZ + 20) continue;
      const w = 9 + r2() * 22, dp = 9 + r2() * 22, h = 14 + r2() * r2() * 105;
      // same 24 m window tile as the live glass towers, so the distant city
      // keeps a believable storey height instead of one stretched texture
      const g = cityScaleBoxUV(new THREE.BoxGeometry(w, h, dp), w, h, dp, 24);
      g.translate(x, h / 2 - 0.2, z);
      far.push(g);
    }
    if (far.length) {
      const fm = new THREE.Mesh(cityMerge(far), new THREE.MeshStandardMaterial({
        map: facades[4], color: 0x6e7889, roughness: 0.88, metalness: 0.08 }));
      grp.add(fm);
    }
  }""")

io.open(p, "w", encoding="utf-8", newline="").write(s)
print("terrain hole + skyline windows applied")