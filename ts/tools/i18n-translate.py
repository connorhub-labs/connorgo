# Translate ConnorGo's English UI pieces (connorgo/static/i18n/en.json) with Claude Code (claude -p). Run next to en.json and
# i18n-guide.md (renamed guide.md): python i18n-translate.py zh-Hans,ja,... -> out/<lang>.json; reruns fill only what is missing.
import json, os, re, subprocess, sys, time, concurrent.futures as cf
HERE = os.path.dirname(os.path.abspath(__file__))
EN = json.load(open(os.path.join(HERE, "en.json"), encoding="utf-8"))
GUIDE = open(os.path.join(HERE, "guide.md"), encoding="utf-8").read()
OUT = os.path.join(HERE, "out"); os.makedirs(OUT, exist_ok=True)
CLAUDE = os.path.expandvars(r"%USERPROFILE%\.local\bin\claude.exe")
if not os.path.exists(CLAUDE): CLAUDE = "claude"
LANGS = sys.argv[1].split(",")
CHUNK = 250
PH = re.compile(r"\{\d+\}")

def log(*a):
    with open(os.path.join(HERE, "log.txt"), "a", encoding="utf-8") as f: f.write(time.strftime("%H:%M:%S ") + " ".join(map(str, a)) + "\n")

def ask(lang, keys):
    prompt = GUIDE.replace("{LANG}", lang) + "\n\nTranslate these UI pieces. Reply with ONLY a JSON object mapping each English piece (exactly as given) to its translation:\n" + json.dumps(keys, ensure_ascii=False, indent=0)
    r = subprocess.run([CLAUDE, "-p", "--model", "sonnet", "--output-format", "text", "--tools", ""], input=prompt, capture_output=True, text=True, encoding="utf-8", timeout=900)
    t = r.stdout.strip()
    m = re.search(r"\{[\s\S]*\}", t)
    if not m: raise RuntimeError("no JSON: " + (t or r.stderr)[:300])
    return json.loads(m.group(0))

GLUED = re.compile(r"(?<=[A-Za-z])\{\d+\}")
def ok(k, v):
    if not (isinstance(v, str) and v.strip()): return False
    need = sorted(set(PH.findall(k)) - set(GLUED.findall(k)))
    got = set(PH.findall(v))
    return all(p in got for p in need) and got <= set(PH.findall(k))

def do_lang(lang):
    path = os.path.join(OUT, lang + ".json")
    have = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    for attempt in range(3):
        todo = [k for k in EN if not ok(k, have.get(k))]
        if not todo: break
        log(lang, "attempt", attempt, "todo", len(todo))
        for i in range(0, len(todo), CHUNK):
            part = todo[i:i + CHUNK]
            try:
                got = ask(lang, part)
                for k in part:
                    if ok(k, got.get(k)): have[k] = got[k]
                json.dump(have, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
                log(lang, "chunk", i, "done", sum(1 for k in part if k in have), "/", len(part))
            except Exception as e:
                log(lang, "chunk", i, "failed", repr(e)[:300])
    log(lang, "FINISHED", len([k for k in EN if ok(k, have.get(k))]), "/", len(EN))

with cf.ThreadPoolExecutor(max_workers=int(os.environ.get("WORKERS", "3"))) as ex:
    list(ex.map(do_lang, LANGS))
log("ALL DONE")
