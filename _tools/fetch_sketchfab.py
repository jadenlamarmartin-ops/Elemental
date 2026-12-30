import json, os, sys, urllib.request, zipfile, io

KEY_PATH, OUT_ROOT = sys.argv[1], sys.argv[2]
KEY = open(KEY_PATH, encoding="utf-8").read().strip()

UIDS = [
    "a2d5c7bfcc2148fb8994864c43dfcc97",  # CCity Building Set 1
    "3eec0c2480d045389359443818ae6430",  # Building facade PBR
    "12dc03948fd24f23af477cc8e5445353",  # Realistic Tiling Apartment Building
    "8013d8e6af4645d1a7c3d5b24054bfc8",  # PBR Street Props Pack (Game Ready)
    "cbfa45e7669444829bd17543a19e63f0",  # Modular City Street Pack
    "27a6775c51e44bfda8e1ac8725eb3e9e",  # Street and City Props Dumpster Traffic Light
    "b5d2833c258f4054a01ee2b4ef85adf0",  # Maple trees pack (LODs)
    "9f6d72adcc1a40c0aed1cc9496d8e40b",  # Black Modern Sedan Scan Retopo
]


def api(url):
    req = urllib.request.Request(url, headers={"Authorization": "Token " + KEY})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.load(r)


manifest = []
for uid in UIDS:
    dest = os.path.join(OUT_ROOT, uid)
    os.makedirs(dest, exist_ok=True)
    try:
        meta = api("https://api.sketchfab.com/v3/models/" + uid)
        dl = api("https://api.sketchfab.com/v3/models/" + uid + "/download")
    except Exception as e:
        print("FAIL meta", uid, e, flush=True)
        continue

    pick = None
    for fmt in ("glb", "gltf", "usdz", "source"):
        if fmt in dl and isinstance(dl[fmt], dict) and dl[fmt].get("url"):
            pick = (fmt, dl[fmt])
            break
    if not pick:
        print("FAIL no format", uid, flush=True)
        continue

    fmt, info = pick
    name = meta.get("name", uid)
    print("GET", name[:44], fmt, round(info.get("size", 0) / 1048576, 1), "MB", flush=True)
    try:
        with urllib.request.urlopen(info["url"], timeout=600) as r:
            blob = r.read()
    except Exception as e:
        print("FAIL download", uid, e, flush=True)
        continue

    if zipfile.is_zipfile(io.BytesIO(blob)):
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            for n in z.namelist():
                if n.startswith("/") or ".." in n.split("/"):
                    continue
                z.extract(n, dest)
        kind = "zip"
    else:
        ext = ".glb" if fmt in ("glb", "usdz") else ".bin"
        open(os.path.join(dest, "model" + ext), "wb").write(blob)
        kind = "raw"

    lic = meta.get("license") or {}
    user = meta.get("user") or {}
    manifest.append({
        "uid": uid, "name": name, "format": fmt, "kind": kind,
        "bytes": len(blob), "faces": meta.get("faceCount"),
        "author": user.get("displayName") or user.get("username"),
        "authorUrl": user.get("profileUrl"),
        "license": lic.get("label"), "licenseUrl": lic.get("url"),
        "modelUrl": meta.get("viewerUrl") or ("https://sketchfab.com/3d-models/" + uid),
        "dir": dest,
    })
    print("OK", uid, kind, len(blob), flush=True)

os.makedirs(OUT_ROOT, exist_ok=True)
with open(os.path.join(OUT_ROOT, "manifest.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
print("DONE", len(manifest), "assets", flush=True)