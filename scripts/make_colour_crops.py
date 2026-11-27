"""Rebuild the colour crops in test-images/colour/ (colour spec, tasks 5.1 and 5.2).

For each entry: look up the file on Wikimedia Commons, print the licence tag the API reports
and stop unless it is "Public domain", download the original, resize so the short side is 1024
px (Lanczos), centre-crop 512 x 512 and save an 8-bit RGB PNG as test-images/colour/<name>.png.
This is the crop rule of test-images/SOURCES.md, without the greyscale conversion.

Two checks guard each result:
  1. the crop must be colour (not near-greyscale: max |R-G| or |G-B| above TOLERANCE somewhere),
  2. its luma must match the existing greyscale file test-images/<name>.png (mean absolute
     difference below MAX_LUMA_DIFF), so the colour file really is the colour original of it.

Usage:  python scripts/make_colour_crops.py [name ...]     (default: all entries)
Needs:  Pillow, network access. Existing greyscale files are never written.
"""

from __future__ import annotations

import io
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "test-images"
# A subdirectory, so studies that list test-images/*.png (the confidence study) do not pick the
# colour files up as extra greyscale photos.
COLOUR_DIR = OUT_DIR / "colour"
USER_AGENT = "collage-kiroween-test-images/1.0 (local build script)"
TOLERANCE = 8          # greyscale check, same as R8.5
MAX_LUMA_DIFF = 10.0   # mean abs grey-level difference to the existing greyscale crop.
# Observed: 0.36 for a NASA photo (same method), 5.7 and 7.1 for photochrom prints (the Commons
# restoration or the earlier grey conversion differs in tone). A misaligned or different crop
# gives values well above 10, so this still catches the wrong picture.
SHORT_SIDE = 1024
CROP = 512

# name -> Commons file title (from test-images/SOURCES.md). Colour originals only.
ENTRIES: dict[str, str] = {
    "dresden-zwinger": "Dresden._Zwinger_&_Sophienkirche._-_Detroit_Publishing_Co.jpg",
    "abergavenny": "Abergavenny_and_Holy_Mountain,_Wales,_1890-1900.jpg",
    "apollo8-earthrise": "NASA-Apollo8-Dec24-Earthrise.jpg",
    "earth-apollo17": "The_Earth_seen_from_Apollo_17.jpg",
    "blue-marble-west": "Blue_Marble_Western_Hemisphere.jpg",
    "documerica-rowan": "Documerica_Photograph_by_Dick_Rowan_-_NARA_-_543148.jpg",
    "documerica-class": "3rd_grade_environmental_awareness_class._Documerica_Exibition._-_NARA_-_552942.jpg",
}


def get(url: str) -> bytes:
    """GET with a User-Agent (Wikimedia requires one) and a polite retry on HTTP 429."""
    delay = 20.0
    for attempt in range(6):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 5:
                raise
            wait = float(e.headers.get("Retry-After") or delay)
            print(f"  HTTP 429, waiting {wait:.0f} s before retrying", file=sys.stderr)
            time.sleep(wait)
            delay *= 2
    raise AssertionError("unreachable")


def commons_info(title: str) -> dict:
    query = urllib.parse.urlencode(
        {
            "action": "query",
            "titles": "File:" + title,
            "prop": "imageinfo",
            "iiprop": "url|size|extmetadata",
            "format": "json",
        }
    )
    data = json.loads(get("https://commons.wikimedia.org/w/api.php?" + query))
    page = next(iter(data["query"]["pages"].values()))
    if "imageinfo" not in page:
        raise SystemExit(f"error: Commons has no file named {title!r}")
    info = page["imageinfo"][0]
    meta = info.get("extmetadata", {})
    return {
        "url": info["url"],
        "width": info["width"],
        "height": info["height"],
        "licence": meta.get("LicenseShortName", {}).get("value", "(none)"),
        "page": "https://commons.wikimedia.org/wiki/File:" + urllib.parse.quote(title),
    }


def make_crop(img: Image.Image) -> Image.Image:
    rgb = img.convert("RGB")
    w, h = rgb.size
    scale = SHORT_SIDE / min(w, h)
    nw, nh = round(w * scale), round(h * scale)
    rgb = rgb.resize((nw, nh), Image.LANCZOS)
    left, top = (nw - CROP) // 2, (nh - CROP) // 2
    return rgb.crop((left, top, left + CROP, top + CROP))


def max_chroma_spread(img: Image.Image) -> int:
    r, g, b = img.split()
    spread = 0
    pr, pg, pb = r.tobytes(), g.tobytes(), b.tobytes()
    for x, y, z in zip(pr, pg, pb):
        spread = max(spread, abs(x - y), abs(y - z))
    return spread


def mean_abs_luma_diff(colour: Image.Image, grey_path: Path) -> float:
    ref = Image.open(grey_path).convert("L")
    lum = colour.convert("L")
    a, b = lum.tobytes(), ref.tobytes()
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def main(names: list[str]) -> int:
    todo = names or list(ENTRIES)
    unknown = [n for n in todo if n not in ENTRIES]
    if unknown:
        print(f"error: unknown name(s): {', '.join(unknown)}", file=sys.stderr)
        return 2
    failed = 0
    for name in todo:
        title = ENTRIES[name]
        info = commons_info(title)
        print(f"{name}: licence tag {info['licence']!r}; source {info['width']}x{info['height']}; {info['page']}")
        if info["licence"] != "Public domain":
            print(f"  REFUSED: licence is not 'Public domain'; nothing written for {name}", file=sys.stderr)
            failed += 1
            continue
        crop = make_crop(Image.open(io.BytesIO(get(info["url"]))))
        spread = max_chroma_spread(crop)
        grey = OUT_DIR / f"{name}.png"
        diff = mean_abs_luma_diff(crop, grey) if grey.exists() else float("nan")
        print(f"  max |R-G| or |G-B| = {spread}; mean luma difference to {grey.name} = {diff:.2f}")
        if spread <= TOLERANCE:
            print(f"  REJECTED: near-greyscale (spread {spread} <= {TOLERANCE}); pick another image", file=sys.stderr)
            failed += 1
            continue
        if not diff <= MAX_LUMA_DIFF:
            print(f"  REJECTED: luma differs from the greyscale file by {diff:.2f} (limit {MAX_LUMA_DIFF})", file=sys.stderr)
            failed += 1
            continue
        COLOUR_DIR.mkdir(exist_ok=True)
        out = COLOUR_DIR / f"{name}.png"
        crop.save(out, format="PNG")
        print(f"  wrote {out.relative_to(ROOT).as_posix()}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
