import io, sys, os
p = r"C:\Users\Jaden\Desktop\Elemental Game Folder\Elemental\index.html"
src = io.open(p, encoding="utf-8", newline="").read()
nl = "\r\n" if "\r\n" in src else "\n"
lines = src.split(nl)

assert lines[9887].startswith("// ═══ THE MODERN CITY"), lines[9887][:60]
assert lines[9976] == "function buildCityIntoScene(radius) {", lines[9976]
assert lines[10809] == "}", repr(lines[10809])
assert lines[9905] == "// deterministic RNG — the same city on every device, every match", lines[9905]

nc = io.open(r"C:\Users\Jaden\Desktop\Elemental Game Folder\_tools\newcity.js",
             encoding="utf-8", newline="").read().replace("\r\n", "\n")
nlines = nc.split("\n")
if nlines and nlines[-1] == "":
    nlines.pop()
cut = nlines.index("function buildCityIntoScene(radius) {")
partA, partB = nlines[:cut], nlines[cut:]

out = lines[:9887] + partA + lines[9905:9976] + partB + lines[10810:]
io.open(p, "w", encoding="utf-8", newline="").write(nl.join(out))
print("spliced: header+%d lines, function %d lines; %d -> %d lines"
      % (len(partA), len(partB), len(lines), len(out)))