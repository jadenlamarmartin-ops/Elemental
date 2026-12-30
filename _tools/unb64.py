import sys, base64, io, os
src, dst = sys.argv[1], sys.argv[2]
s = io.open(src, encoding="utf-8").read().strip()
if s.startswith('"') and s.endswith('"'):
    s = s[1:-1]
i = s.find("base64,")
if i < 0:
    raise SystemExit("not a data URL: " + s[:80])
raw = base64.b64decode(s[i + 7:])
os.makedirs(os.path.dirname(dst), exist_ok=True)
open(dst, "wb").write(raw)
print("wrote", dst, len(raw), "bytes")