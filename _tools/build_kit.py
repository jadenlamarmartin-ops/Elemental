"""Build the Elemental city kit .glb from the downloaded Sketchfab sources.

Every part is baked to world space, unit-normalised, grounded (min Y = 0) and
centred in XZ. Parts are split per material into `<name>#<k>` nodes so the client
can instance each with a single material. Exact per-part bounds are written to a
sidecar JSON so the game generates colliders from real geometry.
"""
import sys, os, json, math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbkit import GLB, GLBWriter, xform_point, xform_dir, mat_mul, ident

ROOT = sys.argv[1]
OUT_DIR = sys.argv[2]

SRC = {
    "street": "cbfa45e7669444829bd17543a19e63f0",
    "maple": "b5d2833c258f4054a01ee2b4ef85adf0",
    "sedan": "9f6d72adcc1a40c0aed1cc9496d8e40b",
    "apartment": "12dc03948fd24f23af477cc8e5445353",
    "facade": "3eec0c2480d045389359443818ae6430",
}
G = {}
for k, uid in SRC.items():
    G[k] = GLB(os.path.join(ROOT, uid, "model.glb"))

# out_name, source, node-name prefix, normalisation
STREET_PROPS = [
    ("lamp_single", "Street_Lamp_Single"),
    ("lamp_double", "Street_Lamp_Double"),
    ("lamp_classic", "Street_Lamp_Classic"),
    ("bench", "Park_Bench_Wood"),
    ("hydrant", "Fire_Hydrant"),
    ("trashcan", "Street_Trash_Can"),
    ("mailbox", "Mailbox_Street"),
    ("bollard", "Bollard_Reflective"),
    ("bus_stop", "Bus_Stop_Shelter"),
    ("traffic_light", "Traffic_Light_Post"),
    ("traffic_arm", "Traffic_Light_Cantilever"),
    ("jersey", "Jersey_Barrier"),
    ("cone", "Traffic_Cone"),
    ("guard_fence", "Crosswalk_Guard_Fence"),
    ("dumpster", "Commercial_Dumpster"),
    ("bike_rack", "Bike_Rack_With_Bike"),
    ("newsstand", "Newsstand_Kiosk"),
    ("power_pole", "Utility_Power_Pole"),
    ("billboard", "Highway_Billboard"),
    ("subway", "Subway_Entrance"),
    ("recycling", "Street_Recycling_Station"),
    ("drink_fountain", "Drinking_Fountain"),
    ("utility_box", "Electrical_Utility_Box"),
    ("ev_charger", "EV_Charging_Station"),
    ("water_barrier", "Water_Barrier_Plastic"),
]

JOBS = []
for out, pref in STREET_PROPS:
    JOBS.append({"out": out, "src": "street", "prefix": pref})

JOBS += [
    {"out": "tree_bark", "src": "maple", "prefix": "Acer_medium_1_LOD1_Bark", "fit_height": 8.0},
    {"out": "tree_leaves", "src": "maple", "prefix": "Acer_medium_1_LOD1_Cluster", "fit_height": 8.0,
     "match": "tree_bark"},
    {"out": "tree_sm_bark", "src": "maple", "prefix": "Acer_small_2_LOD1_Bark", "fit_height": 4.6},
    {"out": "tree_sm_leaves", "src": "maple", "prefix": "Acer_small_2_LOD1_Cluster", "fit_height": 4.6,
     "match": "tree_sm_bark"},
    {"out": "car", "src": "sedan", "prefix": "blacksedan", "fit_length": 4.55},
    {"out": "bld_apartment", "src": "apartment", "prefix": "", "fit_height": 26.0},
    # one 8.36 m facade bay from the demo wall (the pack ships a whole 80 m scene)
    {"out": "bld_facade", "src": "facade", "prefix": "",
     "box": [-1.0, 1.0, -1.0, 12.0, 19.0, 29.0]},
]


def collect(src, job):
    """gather (material_index, pos, norm, uv, idx) baked into world space"""
    buckets = {}
    box = job.get("box")
    for ni, m in src.walk():
        node = src.g["nodes"][ni]
        if "mesh" not in node:
            continue
        nm = node.get("name") or ""
        if job.get("prefix") and not nm.startswith(job["prefix"]):
            continue
        if any(x in nm for x in job.get("exclude", [])):
            continue
        mesh = src.g["meshes"][node["mesh"]]
        prims = []
        nmn = [1e30] * 3
        nmx = [-1e30] * 3
        for p in mesh["primitives"]:
            if p.get("mode", 4) != 4:
                continue
            pos = [xform_point(m, v) for v in src.accessor(p["attributes"]["POSITION"])]
            for v in pos:
                for k in range(3):
                    if v[k] < nmn[k]: nmn[k] = v[k]
                    if v[k] > nmx[k]: nmx[k] = v[k]
            prims.append((p, pos))
        if box and prims:
            c = [(nmn[k] + nmx[k]) * 0.5 for k in range(3)]
            if not (box[0] <= c[0] <= box[1] and box[2] <= c[1] <= box[3]
                    and box[4] <= c[2] <= box[5]):
                continue
        for p, wpos in prims:
            nrm = src.accessor(p["attributes"]["NORMAL"]) if "NORMAL" in p["attributes"] else None
            uv = src.accessor(p["attributes"]["TEXCOORD_0"]) if "TEXCOORD_0" in p["attributes"] else None
            idx = src.accessor(p["indices"]) if "indices" in p else list(range(len(wpos)))
            mi = p.get("material")
            b = buckets.setdefault(mi, {"pos": [], "norm": [], "uv": [], "idx": []})
            base = len(b["pos"])
            b["pos"].extend(wpos)
            if nrm:
                for v in nrm:
                    b["norm"].append(xform_dir(m, v))
            else:
                b["norm"].extend([(0.0, 1.0, 0.0)] * len(wpos))
            if uv:
                b["uv"].extend(uv)
            else:
                b["uv"].extend([(0.0, 0.0)] * len(wpos))
            b["idx"].extend(base + i for i in idx)
    return buckets


def bbox_of(buckets):
    mn = [1e30] * 3
    mx = [-1e30] * 3
    for b in buckets.values():
        for v in b["pos"]:
            for k in range(3):
                if v[k] < mn[k]: mn[k] = v[k]
                if v[k] > mx[k]: mx[k] = v[k]
    return mn, mx


def apply(buckets, s, tx, ty, tz):
    for b in buckets.values():
        b["pos"] = [(v[0] * s + tx, v[1] * s + ty, v[2] * s + tz) for v in b["pos"]]


W = GLBWriter()

# ── texture budget ───────────────────────────────────────────────────────────
# The source packs ship 4K PNGs (24 MB for one kit). Everything is re-encoded to
# WebP at 1024: colour lossy, normals and packed metallic/roughness lossless so
# shading gradients survive. glTF carries them under EXT_texture_webp, which
# three r170's GLTFLoader decodes natively.
from PIL import Image
import io

MAXDIM = 1024
roles = {}


def classify(src):
    key = id(src)
    if key in roles:
        return roles[key]
    r = {}
    for m in src.g.get("materials", []):
        pbr = m.get("pbrMetallicRoughness", {})
        alpha = m.get("alphaMode", "OPAQUE") in ("BLEND", "MASK")
        for tk, role in (("baseColorTexture", "color"),
                         ("metallicRoughnessTexture", "data")):
            if tk in pbr:
                ti = pbr[tk].get("index")
                if ti is not None and "source" in src.g["textures"][ti]:
                    ii = src.g["textures"][ti]["source"]
                    r[ii] = "alpha" if (role == "color" and alpha) else role
        for tk in ("normalTexture", "occlusionTexture"):
            if tk in m:
                ti = m[tk].get("index")
                if ti is not None and "source" in src.g["textures"][ti]:
                    r[src.g["textures"][ti]["source"]] = "data"
        if m.get("emissiveTexture"):
            ti = m["emissiveTexture"].get("index")
            if ti is not None and "source" in src.g["textures"][ti]:
                r.setdefault(src.g["textures"][ti]["source"], "color")
    roles[key] = r
    return r


def opt_image(src, idx, blob, mime):
    role = classify(src).get(idx, "color")
    try:
        im = Image.open(io.BytesIO(blob))
        im.load()
    except Exception:
        return blob, mime
    import time
    t0 = time.time()
    w, h = im.size
    limit = MAXDIM if role in ("color", "alpha", "normal") else 512
    scale = min(1.0, limit / max(w, h))
    if scale < 1.0:
        im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGBA" if "A" in im.getbands() or im.mode == "P" else "RGB")
    buf = io.BytesIO()
    # method=6 is the exhaustive WebP search and effectively never finishes on
    # noisy normal maps; method=4 lands within a few percent of it in seconds.
    if role == "color":
        im.convert("RGB").save(buf, "WEBP", quality=80, method=4)
    elif role == "alpha":
        im.save(buf, "WEBP", quality=88, method=4)
    else:
        im.save(buf, "WEBP", lossless=True, quality=60, method=2)
    out = buf.getvalue()
    print("   img %-6s %dx%d -> %dx%d  %.2f -> %.2f MB  %.1fs" % (
        role, w, h, im.size[0], im.size[1], len(blob) / 1048576,
        len(out) / 1048576, time.time() - t0), flush=True)
    return (out, "image/webp") if len(out) < len(blob) else (blob, mime)


W.img_hook = opt_image
W.webp_ext = True

manifest = {"parts": {}, "sources": {}}
transforms = {}

for job in JOBS:
    src = G[job["src"]]
    buckets = collect(src, job)
    if not buckets:
        print("SKIP (no match)", job["out"])
        continue
    mn, mx = bbox_of(buckets)
    size = [mx[k] - mn[k] for k in range(3)]
    s = 1.0
    if job.get("fit_height") and size[1] > 1e-6:
        s = job["fit_height"] / size[1]
    elif job.get("fit_length") and size[2] > 1e-6:
        s = job["fit_length"] / size[2]
    if job.get("match"):
        s, tx, ty, tz = transforms[job["match"]]
    else:
        cx = (mn[0] + mx[0]) * 0.5
        cz = (mn[2] + mx[2]) * 0.5
        tx, ty, tz = -cx * s, -mn[1] * s, -cz * s
        transforms[job["out"]] = (s, tx, ty, tz)
    apply(buckets, s, tx, ty, tz)
    mn2, mx2 = bbox_of(buckets)

    subs = []
    tris = 0
    for k, (mi, b) in enumerate(sorted(buckets.items(), key=lambda kv: (kv[0] is None, kv[0]))):
        mat = W.material(src, mi) if mi is not None else None
        nm = job["out"] if len(buckets) == 1 else "%s#%d" % (job["out"], k)
        W.add_mesh(nm, [{"pos": b["pos"], "norm": b["norm"], "uv": b["uv"],
                         "idx": b["idx"], "mat": mat}])
        subs.append(nm)
        tris += len(b["idx"]) // 3
    manifest["parts"][job["out"]] = {
        "subs": subs,
        "min": [round(v, 4) for v in mn2],
        "max": [round(v, 4) for v in mx2],
        "size": [round(mx2[k] - mn2[k], 4) for k in range(3)],
        "tris": tris,
        "source": SRC[job["src"]],
    }
    print("%-18s subs=%-2d tris=%-6d size=%s" % (
        job["out"], len(subs), tris, [round(mx2[k] - mn2[k], 2) for k in range(3)]), flush=True)

man = json.load(open(os.path.join(ROOT, "manifest.json"), encoding="utf-8"))
for a in man:
    manifest["sources"][a["uid"]] = {
        "name": a["name"], "author": a["author"], "license": a["license"],
        "modelUrl": a["modelUrl"], "authorUrl": a.get("authorUrl"),
    }

os.makedirs(OUT_DIR, exist_ok=True)
glb_path = os.path.join(OUT_DIR, "city-kit.glb")
n = W.save(glb_path)
with open(os.path.join(OUT_DIR, "city-kit.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
print("\nWROTE", glb_path, round(n / 1048576, 2), "MB")
print("parts", len(manifest["parts"]), "nodes", len(W.g["nodes"]),
      "materials", len(W.g["materials"]), "images", len(W.g["images"]))