"""Make the app icons and splash screens from the page's own icons (connorgo/static). Run when the icon changes:
    python3 ts/packages/mobile/tools/make-icons.py"""
import pathlib
from PIL import Image, ImageDraw

HERE = pathlib.Path(__file__).resolve().parents[1]
STATIC = HERE.parents[2] / "connorgo" / "static"
full = Image.open(STATIC / "icon-512.png").convert("RGBA")
mask = Image.open(STATIC / "icon-maskable-512.png").convert("RGBA")     # full-bleed, safe zone in the middle
bg = mask.getpixel((4, 4))

res = HERE / "android" / "app" / "src" / "main" / "res"
for d, s in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    out = res / f"mipmap-{d}"
    full.resize((s, s), Image.LANCZOS).save(out / "ic_launcher.png")
    m = Image.new("L", (s, s), 0); ImageDraw.Draw(m).ellipse((0, 0, s - 1, s - 1), fill=255)
    r = mask.resize((s, s), Image.LANCZOS); r.putalpha(m); r.save(out / "ic_launcher_round.png")
    f = int(s * 108 / 48)                                  # adaptive foreground: 108dp canvas, 72dp visible
    mask.resize((f, f), Image.LANCZOS).save(out / "ic_launcher_foreground.png")
(res / "values" / "ic_launcher_background.xml").write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#%02X%02X%02X</color>\n</resources>\n' % bg[:3])

# splash: the icon in the middle of the page colour
def splash(w, h):
    im = Image.new("RGB", (w, h), (0x1b, 0x1d, 0x21))
    s = min(w, h) // 3
    ic = full.resize((s, s), Image.LANCZOS)
    im.paste(ic, ((w - s) // 2, (h - s) // 2), ic)
    return im
for p in res.glob("drawable*/splash.png"):
    w, h = Image.open(p).size
    splash(w, h).save(p)

ios = HERE / "ios" / "App" / "App" / "Assets.xcassets"
Image.new("RGB", (1024, 1024), bg[:3]).save(ios / "AppIcon.appiconset" / "AppIcon-512@2x.png")
icon = Image.open(ios / "AppIcon.appiconset" / "AppIcon-512@2x.png")
icon.paste(mask.convert("RGB").resize((1024, 1024), Image.LANCZOS))
icon.save(ios / "AppIcon.appiconset" / "AppIcon-512@2x.png")
for p in (ios / "Splash.imageset").glob("*.png"):
    w, h = Image.open(p).size
    splash(w, h).save(p)
print("icons and splash screens written")
