import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbkit import GLB, xform_point

root = sys.argv[1]
uid = sys.argv[2]
filt = sys.argv[3] if len(sys.argv) > 3 else ""

src = GLB(os.path.join(root, uid, "model.glb"))
rows = []
for ni, m in src.walk():
    node = src.g["nodes"][ni]
    if "mesh" not in node:
        continue
    mesh = src.g["meshes"][node["mesh"]]
    mn = [1e30] * 3
    mx = [-1e30] * 3
    tris = 0
    for p in mesh["primitives"]:
        pos = src.accessor(p["attributes"]["POSITION"])
        for v in pos:
            w = xform_point(m, v)
            for k in range(3):
                if w[k] < mn[k]: mn[k] = w[k]
                if w[k] > mx[k]: mx[k] = w[k]
        if "indices" in p:
            tris += src.g["accessors"][p["indices"]]["count"] // 3
        else:
            tris += len(pos) // 3
    nm = node.get("name") or mesh.get("name") or ("node%d" % ni)
    if filt and filt.lower() not in nm.lower():
        continue
    size = [round(mx[k] - mn[k], 3) for k in range(3)]
    rows.append((nm, ni, node["mesh"], tris, size, [round(v, 3) for v in mn]))

rows.sort(key=lambda r: r[0])
for nm, ni, mi, tris, size, mn in rows:
    print("%-46s node=%-4d mesh=%-4d tris=%-6d size=%s min=%s" % (nm[:46], ni, mi, tris, size, mn))
print("TOTAL", len(rows), "parts", sum(r[3] for r in rows), "tris")