import json, struct, sys, os


def read_glb(path):
    with open(path, "rb") as f:
        data = f.read()
    magic, ver, total = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError("not a glb: " + path)
    off = 12
    js, bin_chunk = None, None
    while off < total:
        clen, ctype = struct.unpack_from("<I4s", data, off)
        off += 8
        payload = data[off:off + clen]
        off += clen
        if ctype == b"JSON":
            js = json.loads(payload.decode("utf-8"))
        elif ctype == b"BIN\x00":
            bin_chunk = payload
    return js, bin_chunk


def mesh_bounds(g, mesh):
    mn = [1e30] * 3
    mx = [-1e30] * 3
    tris = 0
    for p in mesh.get("primitives", []):
        acc = g["accessors"][p["attributes"]["POSITION"]]
        if "min" in acc and "max" in acc:
            for i in range(3):
                mn[i] = min(mn[i], acc["min"][i])
                mx[i] = max(mx[i], acc["max"][i])
        if "indices" in p:
            tris += g["accessors"][p["indices"]]["count"] // 3
        else:
            tris += acc["count"] // 3
    return mn, mx, tris


def node_world(g, idx, cache):
    if idx in cache:
        return cache[idx]
    n = g["nodes"][idx]
    # local scale/translation only (rotation ignored for a rough size report)
    s = n.get("scale", [1, 1, 1])
    t = n.get("translation", [0, 0, 0])
    cache[idx] = (s, t)
    return cache[idx]


def report(path, label):
    g, _ = read_glb(path)
    meshes = g.get("meshes", [])
    mats = g.get("materials", [])
    imgs = g.get("images", [])
    print("=" * 70)
    print(label, "|", os.path.basename(path), round(os.path.getsize(path) / 1048576, 2), "MB")
    print("  meshes", len(meshes), "nodes", len(g.get("nodes", [])),
          "materials", len(mats), "images", len(imgs), "textures", len(g.get("textures", [])))
    rows = []
    for i, m in enumerate(meshes):
        mn, mx, tris = mesh_bounds(g, m)
        size = [round(mx[k] - mn[k], 3) for k in range(3)]
        rows.append((tris, m.get("name", "mesh%d" % i), size, [round(v, 2) for v in mn]))
    rows.sort(reverse=True)
    for tris, nm, size, mn in rows[:25]:
        print("   %-34s tris=%-7d size=%s min=%s" % (nm[:34], tris, size, mn))
    print("  TOTAL TRIS", sum(r[0] for r in rows))
    if mats:
        print("  materials:", ", ".join(m.get("name", "?") for m in mats[:14]))
    return g


if __name__ == "__main__":
    root = sys.argv[1]
    man = json.load(open(os.path.join(root, "manifest.json"), encoding="utf-8"))
    for a in man:
        p = os.path.join(a["dir"], "model.glb")
        if os.path.exists(p):
            report(p, a["name"])
        else:
            print("MISSING", a["name"], os.listdir(a["dir"])[:6])