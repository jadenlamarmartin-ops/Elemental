import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbkit import GLB
from PIL import Image
import io
p = sys.argv[1]
g = GLB(p)
tot = 0
rows = []
# map image -> roles used
role = {}
for m in g.g.get("materials", []):
    pbr = m.get("pbrMetallicRoughness", {})
    for tk, r in (("baseColorTexture","color"), ("metallicRoughnessTexture","mr")):
        if tk in pbr:
            t = g.g["textures"][pbr[tk]["index"]]
            if "source" in t: role.setdefault(t["source"], set()).add(r)
    for tk, r in (("normalTexture","normal"), ("occlusionTexture","occ"), ("emissiveTexture","emis")):
        if tk in m:
            t = g.g["textures"][m[tk]["index"]]
            if "source" in t: role.setdefault(t["source"], set()).add(r)
for i, im in enumerate(g.g["images"]):
    blob, mime = g.image_bytes(i)
    n = len(blob); tot += n
    try:
        img = Image.open(io.BytesIO(blob)); sz = img.size; mode = img.mode
    except Exception:
        sz, mode = ("?","?"), "?"
    rows.append((n, i, mime, sz, mode, ",".join(sorted(role.get(i, {"unused"})))))
rows.sort(reverse=True)
for n,i,mime,sz,mode,r in rows:
    print("%7.2f MB img%-3d %-10s %-12s %-5s %s" % (n/1048576, i, mime, "%dx%d"%sz if sz!=("?","?") else "?", mode, r))
print("TOTAL images %.2f MB of %.2f MB file" % (tot/1048576, os.path.getsize(p)/1048576))
