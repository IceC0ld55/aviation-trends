"""SIGMET and AIRMET from the NOAA Aviation Weather Center Data API, matched to an airport's position.

SIGMETs: worldwide (international plus US domestic). AIRMETs: the United States only (G-AIRMETs for the
contiguous US, plus any domestic AIRMETs the service still carries, e.g. Alaska).
"""
import json
import math
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from fastapi import APIRouter

from .notam import to_epoch

router = APIRouter()

AWC = "https://aviationweather.gov/api/data/"
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
TTL = 300
LIMIT = 150
DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
_cache = {}


def awc_json(path, params):
    key = (path, tuple(sorted(params.items())))
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < TTL:
        return hit[1]
    url = AWC + path + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        body = resp.read().decode("utf-8", "replace")
    data = json.loads(body) if body.strip() else []
    if isinstance(data, dict):
        lists = [v for v in data.values() if isinstance(v, list)]
        data = lists[0] if lists else []
    data = [d for d in data if isinstance(d, dict)]
    if len(_cache) > 50:
        _cache.clear()
    _cache[key] = (time.time(), data)
    return data


def norm_hazard(h):
    s = str(h or "").upper().replace("-", "_")
    if "CONV" in s or s in ("TS", "TSGR"):
        return "CONV"
    if "TURB" in s:
        return "TURB"
    if "ICE" in s or "ICG" in s:
        return "ICE"
    if s == "VA" or "ASH" in s:
        return "VA"
    if s.startswith("TC") or "CYCLONE" in s:
        return "TC"
    if s == "DS":
        return "DS"
    if s == "SS":
        return "SS"
    if "RDO" in s:
        return "RDOACT"
    if "MTW" in s:                                # mountain wave; MTN below is mountain obscuration
        return "MTW"
    if "MTN" in s:
        return "MTN"
    if "IFR" in s:
        return "IFR"
    return "OTHER"


def norm_coords(c):
    if isinstance(c, list) and c and isinstance(c[0], list) and c[0] and isinstance(c[0][0], list):
        c = c[0]                                  # polygon rings: use the outer ring
    out = []
    for p in c if isinstance(c, list) else []:
        if isinstance(p, dict):
            lat, lon = p.get("lat", p.get("latitude")), p.get("lon", p.get("lng", p.get("longitude")))
        elif isinstance(p, (list, tuple)) and len(p) >= 2:
            lon, lat = p[0], p[1]                 # GeoJSON order
        else:
            continue
        try:
            out.append((float(lat), float(lon)))
        except (TypeError, ValueError):
            pass
    return out


def _inside(pts):
    inside = False
    j = len(pts) - 1
    for i in range(len(pts)):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if (yi > 0) != (yj > 0) and 0 < (xj - xi) * (0 - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def _closest(a, b):
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / l2))
    cx, cy = ax + t * dx, ay + t * dy
    return math.hypot(cx, cy), cx, cy


def locate(lat, lon, coords):
    """(distance in km, inside?, compass direction of the nearest edge) from a point to an area or line."""
    if not coords:
        return None, False, None
    kx, ky = 111.32 * math.cos(math.radians(lat)), 110.54
    pts = [(((lo - lon + 180) % 360 - 180) * kx, (la - lat) * ky) for la, lo in coords]
    n = len(pts)
    closed = n >= 3
    if closed and _inside(pts):
        return 0.0, True, None
    best = (1e18, 0.0, 0.0)
    if n == 1:
        best = (math.hypot(*pts[0]), pts[0][0], pts[0][1])
    else:
        for i in (range(n) if closed else range(n - 1)):
            d, cx, cy = _closest(pts[i], pts[(i + 1) % n])
            if d < best[0]:
                best = (d, cx, cy)
    brg = (math.degrees(math.atan2(best[1], best[2])) + 360) % 360
    return best[0], False, DIRS[round(brg / 45) % 8]


def slim_coords(coords):
    step = max(1, math.ceil(len(coords) / 80))
    return [[round(la, 2), round(lo, 2)] for la, lo in coords[::step]]


def norm_isigmet(r):
    return {
        "kind": "sigmet", "source": "isigmet", "hazard": norm_hazard(r.get("hazard")), "hazard_raw": r.get("hazard"),
        "id": f"{r.get('firId') or r.get('icaoId') or ''} {r.get('seriesId') or ''}".strip(),
        "fir": r.get("firId"), "fir_name": r.get("firName"), "issuer": r.get("icaoId"), "series": r.get("seriesId"),
        "qualifier": r.get("qualifier"), "from": to_epoch(r.get("validTimeFrom")), "to": to_epoch(r.get("validTimeTo")),
        "base_ft": r.get("base"), "top_ft": r.get("top"), "dir": r.get("dir"), "spd": r.get("spd"),
        "raw": r.get("rawSigmet"), "coords": norm_coords(r.get("coords")),
    }


def norm_airsigmet(r, kind):
    return {
        "kind": kind, "source": "airsigmet", "hazard": norm_hazard(r.get("hazard")), "hazard_raw": r.get("hazard"),
        "id": f"{r.get('icaoId') or ''} {r.get('alphaChar') or ''}".strip(),
        "fir": None, "fir_name": None, "issuer": r.get("icaoId"), "series": r.get("alphaChar"),
        "qualifier": r.get("severity"), "from": to_epoch(r.get("validTimeFrom")), "to": to_epoch(r.get("validTimeTo")),
        "base_ft": r.get("altitudeLow1"), "top_ft": r.get("altitudeHi1"),
        "dir": r.get("movementDir"), "spd": r.get("movementSpd"),
        "raw": r.get("rawAirSigmet"), "coords": norm_coords(r.get("coords")),
    }


def norm_gairmet(r):
    return {
        "kind": "airmet", "source": "gairmet", "hazard": norm_hazard(r.get("hazard")), "hazard_raw": r.get("hazard"),
        "id": f"{r.get('product') or 'G-AIRMET'} {r.get('tag') or ''}".strip(), "product": r.get("product"),
        "fir": None, "fir_name": None, "issuer": None, "series": r.get("tag"),
        "qualifier": r.get("severity"), "due_to": r.get("dueTo"),
        "issued": to_epoch(r.get("issueTime")), "from": to_epoch(r.get("validTime")), "to": to_epoch(r.get("expireTime")),
        "base_ft": r.get("base"), "top_ft": r.get("top"), "dir": None, "spd": None,
        "raw": None, "coords": norm_coords(r.get("coords") or r.get("geom")),
    }


def collect(sources, lat, lon):
    items, errors, info = [], [], {}
    for name, path, params, norm in sources:
        try:
            raw = awc_json(path, params)
        except Exception as e:
            errors.append(f"{name}: {e}")
            continue
        info[name] = {"count": len(raw), "fields": sorted(raw[0].keys()) if raw else []}
        for r in raw:
            try:
                it = norm(r)
            except Exception:
                continue
            if it:
                items.append(it)
    now = int(time.time())
    items = [i for i in items if i["to"] is None or i["to"] >= now]          # drop expired ones
    for i in items:
        d, inside, direction = locate(lat, lon, i["coords"])
        i["distance_km"] = None if d is None else round(d, 1)
        i["inside"], i["direction"] = inside, direction
        i["coords"] = slim_coords(i["coords"])
    items.sort(key=lambda i: (0 if i["inside"] else 1, i["distance_km"] if i["distance_km"] is not None else 1e9))
    return items, errors, info


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


@router.get("/api/sigmet")
def get_sigmet(lat: float, lon: float):
    sources = [
        ("isigmet", "isigmet", {"format": "json"}, norm_isigmet),
        ("airsigmet", "airsigmet", {"format": "json", "type": "sigmet"}, lambda r: norm_airsigmet(r, "sigmet")),
    ]
    items, errors, info = collect(sources, lat, lon)
    return {"fetched_at": stamp(), "total": len(items), "items": items[:LIMIT], "errors": errors, "sources": info}


@router.get("/api/airmet")
def get_airmet(lat: float, lon: float):
    coverage = 18 <= lat <= 72 and (lon <= -64 or lon >= 170)      # the United States, Alaska and Hawaii
    sources = [
        ("gairmet", "gairmet", {"format": "json"}, norm_gairmet),
        ("airsigmet", "airsigmet", {"format": "json", "type": "airmet"}, lambda r: norm_airsigmet(r, "airmet")),
    ]
    items, errors, info = collect(sources, lat, lon)
    return {"fetched_at": stamp(), "coverage": coverage, "total": len(items), "items": items[:LIMIT], "errors": errors, "sources": info}
