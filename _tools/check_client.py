import re, sys, subprocess, os

src, out = sys.argv[1], sys.argv[2]
html = open(src, encoding="utf-8").read()
blocks = re.findall(r'<script type="module">(.*?)</script>', html, re.S)
if not blocks:
    print("NO MODULE SCRIPT FOUND")
    sys.exit(1)
code = max(blocks, key=len)
open(out, "w", encoding="utf-8").write(code)
print("extracted", len(code), "bytes ->", out)
r = subprocess.run(["node", "--check", out], capture_output=True, text=True, shell=True)
print("node --check exit", r.returncode)
if r.stdout.strip():
    print(r.stdout[:3000])
if r.stderr.strip():
    print(r.stderr[:3000])