"""Minimal glTF/GLB reader + writer (stdlib only).

Reads a .glb, exposes decoded accessors and node world matrices, and can emit a
new .glb containing selected meshes with transforms baked into the vertices.
"""
import json
import struct
import math

COMP = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2),
        5125: ("I", 4), 5126: ("f", 4)}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def ident():
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


def mat_mul(a, b):
    """column-major 4x4: result = a @ b"""
    out = [0.0] * 16
    for c in range(4):
        for r in range(4):
            out[c * 4 + r] = sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4))
    return out


def mat_trs(t, r, s):
    x, y, z, w = r
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    m = [(1 - 2 * (yy + zz)) * s[0], (2 * (xy + wz)) * s[0], (2 * (xz - wy)) * s[0], 0,
         (2 * (xy - wz)) * s[1], (1 - 2 * (xx + zz)) * s[1], (2 * (yz + wx)) * s[1], 0,
         (2 * (xz + wy)) * s[2], (2 * (yz - wx)) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
         t[0], t[1], t[2], 1]
    return m


def xform_point(m, p):
    x, y, z = p
    return (m[0] * x + m[4] * y + m[8] * z + m[12],
            m[1] * x + m[5] * y + m[9] * z + m[13],
            m[2] * x + m[6] * y + m[10] * z + m[14])


def xform_dir(m, d):
    x, y, z = d
    vx = m[0] * x + m[4] * y + m[8] * z
    vy = m[1] * x + m[5] * y + m[9] * z
    vz = m[2] * x + m[6] * y + m[10] * z
    L = math.sqrt(vx * vx + vy * vy + vz * vz)
    if L < 1e-12:
        return (0.0, 1.0, 0.0)
    return (vx / L, vy / L, vz / L)


# rotation -90deg about X: Z-up source -> Y-up target
ZUP_TO_YUP = [1, 0, 0, 0,
              0, 0, -1, 0,
              0, 1, 0, 0,
              0, 0, 0, 1]


class GLB:
    def __init__(self, path):
        with open(path, "rb") as f:
            data = f.read()
        magic, ver, total = struct.unpack_from("<4sII", data, 0)
        if magic != b"glTF":
            raise ValueError("not glb")
        off, self.bin = 12, b""
        self.g = None
        while off < total:
            clen, ctype = struct.unpack_from("<I4s", data, off)
            off += 8
            payload = data[off:off + clen]
            off += clen
            if ctype == b"JSON":
                self.g = json.loads(payload.decode("utf-8"))
            elif ctype == b"BIN\x00":
                self.bin = payload
        self._world = {}
        self._acc_cache = {}

    def accessor(self, idx):
        if idx in self._acc_cache:
            return self._acc_cache[idx]
        a = self.g["accessors"][idx]
        n = NCOMP[a["type"]]
        fmt, size = COMP[a["componentType"]]
        count = a["count"]
        bv = self.g["bufferViews"][a["bufferView"]]
        base = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = bv.get("byteStride") or size * n
        out = []
        if stride == size * n:
            vals = struct.unpack_from("<" + fmt * (count * n), self.bin, base)
            if n == 1:
                out = list(vals)
            else:
                out = [tuple(vals[i * n:(i + 1) * n]) for i in range(count)]
        else:
            for i in range(count):
                o = base + i * stride
                vals = struct.unpack_from("<" + fmt * n, self.bin, o)
                out.append(vals[0] if n == 1 else tuple(vals))
        self._acc_cache[idx] = out
        return out

    def node_matrix(self, i):
        n = self.g["nodes"][i]
        if "matrix" in n:
            return list(n["matrix"])
        return mat_trs(n.get("translation", [0, 0, 0]),
                       n.get("rotation", [0, 0, 0, 1]),
                       n.get("scale", [1, 1, 1]))

    def world(self, i, parent=None):
        if i in self._world:
            return self._world[i]
        m = self.node_matrix(i)
        if parent is not None:
            m = mat_mul(self.world(parent), m)
        self._world[i] = m
        return m

    def walk(self):
        """yield (node_index, world_matrix) for every node"""
        parent = {}
        for i, n in enumerate(self.g["nodes"]):
            for c in n.get("children", []):
                parent[c] = i
        roots = [i for i in range(len(self.g["nodes"])) if i not in parent]
        for s in self.g.get("scenes", [{}])[self.g.get("scene", 0)].get("nodes", roots):
            stack = [(s, None)]
            while stack:
                i, p = stack.pop()
                m = self.world(i, p)
                yield i, m
                for c in self.g["nodes"][i].get("children", []):
                    stack.append((c, i))

    def image_bytes(self, img_idx):
        img = self.g["images"][img_idx]
        if "bufferView" in img:
            bv = self.g["bufferViews"][img["bufferView"]]
            o = bv.get("byteOffset", 0)
            return self.bin[o:o + bv["byteLength"]], img.get("mimeType", "image/png")
        return None, img.get("mimeType", "image/png")


class GLBWriter:
    def __init__(self):
        self.g = {"asset": {"version": "2.0", "generator": "Elemental city kit"},
                  "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [],
                  "materials": [], "textures": [], "images": [], "samplers": [],
                  "accessors": [], "bufferViews": [], "buffers": []}
        self.bin = bytearray()
        self._mat_map = {}
        self._img_map = {}
        self._tex_map = {}
        self._samp_map = {}
        self.img_hook = None
        self.webp_ext = False

    def _pad(self):
        while len(self.bin) % 4:
            self.bin.append(0)

    def add_view(self, blob, target=None):
        self._pad()
        off = len(self.bin)
        self.bin.extend(blob)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(blob)}
        if target:
            bv["target"] = target
        self.g["bufferViews"].append(bv)
        return len(self.g["bufferViews"]) - 1

    def add_accessor(self, values, ctype, atype, target=None, minmax=False):
        n = NCOMP[atype]
        fmt, size = COMP[ctype]
        flat = []
        for v in values:
            if n == 1:
                flat.append(v)
            else:
                flat.extend(v)
        blob = struct.pack("<" + fmt * len(flat), *flat)
        bv = self.add_view(blob, target)
        acc = {"bufferView": bv, "componentType": ctype, "count": len(values), "type": atype}
        if minmax:
            if n == 1:
                acc["min"] = [min(flat)]
                acc["max"] = [max(flat)]
            else:
                acc["min"] = [min(v[k] for v in values) for k in range(n)]
                acc["max"] = [max(v[k] for v in values) for k in range(n)]
        self.g["accessors"].append(acc)
        return len(self.g["accessors"]) - 1

    def sampler(self, src, idx):
        if idx is None:
            return None
        key = (id(src), idx)
        if key in self._samp_map:
            return self._samp_map[key]
        s = src.g["samplers"][idx] if src.g.get("samplers") else {}
        self.g["samplers"].append(dict(s))
        i = len(self.g["samplers"]) - 1
        self._samp_map[key] = i
        return i

    def image(self, src, idx):
        key = (id(src), idx)
        if key in self._img_map:
            return self._img_map[key]
        blob, mime = src.image_bytes(idx)
        if blob is None:
            return None
        if self.img_hook:
            blob, mime = self.img_hook(src, idx, blob, mime)
        bv = self.add_view(blob)
        self.g["images"].append({"bufferView": bv, "mimeType": mime})
        i = len(self.g["images"]) - 1
        self._img_map[key] = i
        return i

    def texture(self, src, idx):
        key = (id(src), idx)
        if key in self._tex_map:
            return self._tex_map[key]
        t = src.g["textures"][idx]
        out = {}
        if "source" in t:
            im = self.image(src, t["source"])
            if im is None:
                return None
            if self.webp_ext and self.g["images"][im]["mimeType"] == "image/webp":
                out["extensions"] = {"EXT_texture_webp": {"source": im}}
            else:
                out["source"] = im
        if "sampler" in t:
            s = self.sampler(src, t["sampler"])
            if s is not None:
                out["sampler"] = s
        self.g["textures"].append(out)
        i = len(self.g["textures"]) - 1
        self._tex_map[key] = i
        return i

    def material(self, src, idx, name=None):
        key = (id(src), idx)
        if key in self._mat_map:
            return self._mat_map[key]
        m = json.loads(json.dumps(src.g["materials"][idx]))
        pbr = m.get("pbrMetallicRoughness", {})
        for tk in ("baseColorTexture", "metallicRoughnessTexture"):
            if tk in pbr and "index" in pbr[tk]:
                ni = self.texture(src, pbr[tk]["index"])
                if ni is None:
                    del pbr[tk]
                else:
                    pbr[tk]["index"] = ni
        for tk in ("normalTexture", "occlusionTexture", "emissiveTexture"):
            if tk in m and "index" in m[tk]:
                ni = self.texture(src, m[tk]["index"])
                if ni is None:
                    del m[tk]
                else:
                    m[tk]["index"] = ni
        if name:
            m["name"] = name
        m.pop("extensions", None)
        self.g["materials"].append(m)
        i = len(self.g["materials"]) - 1
        self._mat_map[key] = i
        return i

    def add_mesh(self, name, prims):
        """prims: list of dicts with pos/norm/uv/idx lists + material index"""
        primitives = []
        for p in prims:
            attrs = {}
            attrs["POSITION"] = self.add_accessor(p["pos"], 5126, "VEC3", 34962, True)
            if p.get("norm"):
                attrs["NORMAL"] = self.add_accessor(p["norm"], 5126, "VEC3", 34962)
            if p.get("uv"):
                attrs["TEXCOORD_0"] = self.add_accessor(p["uv"], 5126, "VEC2", 34962)
            prim = {"attributes": attrs, "mode": 4}
            if p.get("idx"):
                prim["indices"] = self.add_accessor(p["idx"], 5125, "SCALAR", 34963, True)
            if p.get("mat") is not None:
                prim["material"] = p["mat"]
            primitives.append(prim)
        self.g["meshes"].append({"name": name, "primitives": primitives})
        mi = len(self.g["meshes"]) - 1
        self.g["nodes"].append({"name": name, "mesh": mi})
        ni = len(self.g["nodes"]) - 1
        self.g["scenes"][0]["nodes"].append(ni)
        return ni

    def save(self, path):
        self._pad()
        self.g["buffers"] = [{"byteLength": len(self.bin)}]
        if any("extensions" in t for t in self.g["textures"]):
            self.g["extensionsUsed"] = ["EXT_texture_webp"]
            self.g["extensionsRequired"] = ["EXT_texture_webp"]
        for k in ("samplers", "images", "textures", "materials"):
            if not self.g[k]:
                del self.g[k]
        js = json.dumps(self.g, separators=(",", ":")).encode("utf-8")
        while len(js) % 4:
            js += b" "
        out = bytearray()
        out.extend(struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(js) + 8 + len(self.bin)))
        out.extend(struct.pack("<I4s", len(js), b"JSON"))
        out.extend(js)
        out.extend(struct.pack("<I4s", len(self.bin), b"BIN\x00"))
        out.extend(self.bin)
        with open(path, "wb") as f:
            f.write(out)
        return len(out)