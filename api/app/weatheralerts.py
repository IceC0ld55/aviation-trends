"""SIGMETs worldwide (international plus US domestic) from the NOAA Aviation Weather Center Data API, for the Map tab."""
import math
import re
import time

from fastapi import APIRouter

from .common import compass_point, fetch_awc, in_ring
from .taf import parse_time
from .wxstore import stored

router = APIRouter()

RECENT_S = 300                # a stored answer younger than this counts as current
LIMIT = 150


def to_epoch(v):
    """A time as a number or text to epoch seconds."""
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str):
        s = v.strip()
        if re.fullmatch(r"\d{9,11}", s):
            return int(s)
        return parse_time(s)
    return None


def job(kind, params):
    """The key in the store and the function that downloads it."""
    return kind, lambda: fetch_awc(kind, params)


def jobs():
    """The downloads that prefetch.py does on schedule."""
    return [job(kind, params) for kind, params, _ in SOURCES]


def norm_hazard(h):
    """The service's many names for a hazard to our short list (see SIG_HAZ in map.js)."""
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
    """Outline points as (lat, lon), whichever way the service wrote them."""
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


def _closest(a, b):
    """The point of the line a-b that is nearest to (0, 0): (distance, x, y)."""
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
    if closed and in_ring(0, 0, pts):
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
    return best[0], False, compass_point(brg)


def slim_coords(coords):
    """At most about 80 rounded points, so the answer stays small."""
    step = max(1, math.ceil(len(coords) / 80))
    return [[round(la, 2), round(lo, 2)] for la, lo in coords[::step]]


def norm_isigmet(r):
    """An international SIGMET in our own field names."""
    return {
        "kind": "sigmet", "source": "isigmet", "hazard": norm_hazard(r.get("hazard")), "hazard_raw": r.get("hazard"),
        "id": f"{r.get('firId') or r.get('icaoId') or ''} {r.get('seriesId') or ''}".strip(),
        "fir": r.get("firId"), "fir_name": r.get("firName"), "issuer": r.get("icaoId"), "series": r.get("seriesId"),
        "qualifier": r.get("qualifier"), "from": to_epoch(r.get("validTimeFrom")), "to": to_epoch(r.get("validTimeTo")),
        "base_ft": r.get("base"), "top_ft": r.get("top"), "dir": r.get("dir"), "spd": r.get("spd"),
        "raw": r.get("rawSigmet"), "coords": norm_coords(r.get("coords")),
    }


def norm_airsigmet(r):
    """A US domestic SIGMET in our own field names."""
    return {
        "kind": "sigmet", "source": "airsigmet", "hazard": norm_hazard(r.get("hazard")), "hazard_raw": r.get("hazard"),
        "id": f"{r.get('icaoId') or ''} {r.get('alphaChar') or ''}".strip(),
        "fir": None, "fir_name": None, "issuer": r.get("icaoId"), "series": r.get("alphaChar"),
        "qualifier": r.get("severity"), "from": to_epoch(r.get("validTimeFrom")), "to": to_epoch(r.get("validTimeTo")),
        "base_ft": r.get("altitudeLow1"), "top_ft": r.get("altitudeHi1"),
        "dir": r.get("movementDir"), "spd": r.get("movementSpd"),
        "raw": r.get("rawAirSigmet"), "coords": norm_coords(r.get("coords")),
    }


SOURCES = [
    ("isigmet", {}, norm_isigmet),
    ("airsigmet", {"type": "sigmet"}, norm_airsigmet),
]


def collect(lat, lon, fresh):
    """SIGMETs from all sources, nearest first: (items, errors, info about each source)."""
    items, errors, info = [], [], {}
    for kind, params, norm in SOURCES:
        try:
            raw, at, outdated = stored(*job(kind, params), RECENT_S, wait=fresh)
        except Exception as e:
            errors.append(f"{kind}: {e}")
            continue
        info[kind] = {"fetched_at": int(at), "outdated": outdated, "count": len(raw), "fields": sorted(raw[0].keys()) if raw else []}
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


@router.get("/api/sigmet")
def get_sigmet(lat: float, lon: float, fresh: bool = False):
    """SIGMETs worldwide, sorted by distance from the given position. An outdated list comes at once; fresh waits for the newest."""
    items, errors, info = collect(lat, lon, fresh)
    return {
        "fetched_at": min((s["fetched_at"] for s in info.values()), default=None),      # epoch seconds, of the oldest source
        "outdated": any(s["outdated"] for s in info.values()),
        "total": len(items), "items": items[:LIMIT], "errors": errors, "sources": info,
    }
