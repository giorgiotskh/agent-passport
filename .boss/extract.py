# python .boss/extract.py RAW --only a,b : re-run file extraction on a saved builder output
import sys, re, pathlib, argparse
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
p = argparse.ArgumentParser(); p.add_argument("raw"); p.add_argument("--only", default=""); a = p.parse_args()
out = pathlib.Path(a.raw).read_text(encoding="utf-8")
allowed = {x.strip() for x in a.only.split(",") if x.strip()}
for path, content in re.findall(r"=== FILE: (.+?) ===\r?\n(.*?)(?:\r?\n=== END ===|(?=\r?\n=== FILE: )|\Z)", out, re.S):
    path = path.strip()
    if allowed and path not in allowed: print("SKIP", path); continue
    content = re.sub(r"^```[\w-]*\n", "", content.strip("\n")); content = re.sub(r"\n?```\s*$", "", content)
    d = pathlib.Path(path); d.parent.mkdir(parents=True, exist_ok=True); d.write_text(content + "\n", encoding="utf-8"); print("WROTE", path, len(content.splitlines()))
