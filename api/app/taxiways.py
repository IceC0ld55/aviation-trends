"""Taxiway entry/exit points per runway, derived from OpenStreetMap (via the Overpass API).

Approach: fetch taxiway + runway lines around the airport, cache them in SQLite, then for each
runway find where taxiway lines touch or cross it and measure the distance along the runway.
"""
import json
import math
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException

from .db import get_conn

router = APIRouter()

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
CACHE_TTL_S = 30 * 24 * 3600


# ---------- Overpass + cache ----------

def fetch_overpass(south, west, north, east):
    query = (
        "[out:json][timeout:40];("
        f'way["aeroway"="taxiway"]({south},{west},{north},{east});'
        f'way["aeroway"="runway"]({south},{west},{north},{east});'
        ");out geom;"
    )
    body = urllib.parse.urlencode({"data": query}).encode()
    last_err = None
    for url in OVERPASS_URLS:
        try:
            req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read().decode("utf-8"))["elements"]
        except Exception as e:  # try the next mirror
            last_err = e
    raise RuntimeError(str(last_err))


def slim(elements):
    """Keep only what we need, to keep the cache small."""
    out = []
    for el in elements:
        if el.get("type") != "way":
            continue
        tags = el.get("tags", {})
        geom = [[g["lat"], g["lon"]] for g in el.get("geometry", [])]
        if len(geom) < 2:
            continue
        out.append(
            {
                "aeroway": tags.get("aeroway"),
                "ref": (tags.get("ref") or "").strip(),
                "name": (tags.get("name") or "").strip(),
                "geometry": geom,
            }
        )
    return out


# ---------- Geometry ----------

def norm_rwy(s):
    """'08L' and '8L' should match."""
    s = (s or "").strip().upper()
    while len(s) > 1 and s[0] == "0" and s[1].isdigit():
        s = s[1:]
    return s


def bearing(p, q):
    return math.degrees(math.atan2(q[0] - p[0], q[1] - p[1])) % 360


def ang_diff(a, b):
    d = abs(a - b) % 360
    return min(d, 360 - d)


def runway_axis(rw, osm_runways, proj):
    """Return (p1, p2, source) in metres, oriented so p1 is the 'le' end, or None."""
    want = {norm_rwy(rw["le_ident"]), norm_rwy(rw["he_ident"])}
    le_hdg = rw["le_heading_deg_true"]
    has_coords = all(
        rw[k] is not None
        for k in ("le_latitude_deg", "le_longitude_deg", "he_latitude_deg", "he_longitude_deg")
    )

    for w in osm_runways:
        refs = {norm_rwy(x) for x in w["ref"].split("/")}
        if refs == want:
            pts = [proj(lat, lon) for lat, lon in w["geometry"]]
            p1, p2 = pts[0], pts[-1]
            if le_hdg is not None:
                if ang_diff(bearing(p1, p2), le_hdg) > 90:
                    p1, p2 = p2, p1
            elif has_coords:
                le = proj(rw["le_latitude_deg"], rw["le_longitude_deg"])
                if math.dist(p1, le) > math.dist(p2, le):
                    p1, p2 = p2, p1
            return p1, p2, "OpenStreetMap"

    if has_coords:
        return (
            proj(rw["le_latitude_deg"], rw["le_longitude_deg"]),
            proj(rw["he_latitude_deg"], rw["he_longitude_deg"]),
            "OurAirports",
        )
    return None


def find_junctions(p1, p2, width_m, taxiways):
    """Where do named taxiways touch or cross the runway centreline segment p1->p2?"""
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    length = math.hypot(dx, dy)
    if length < 100:
        return length, []
    ux, uy = dx / length, dy / length
    nx, ny = -uy, ux  # left of travel (le -> he)
    tol = width_m / 2 + 35

    found = []
    for tw in taxiways:
        rel = []
        for x, y in tw["pts"]:
            rx, ry = x - p1[0], y - p1[1]
            rel.append((rx * ux + ry * uy, rx * nx + ry * ny))  # (along, across)
        n = len(rel)
        inside = [(-40 <= s <= length + 40 and abs(c) <= tol) for s, c in rel]

        i = 0
        while i < n:
            if not inside[i]:
                i += 1
                continue
            j = i
            while j + 1 < n and inside[j + 1]:
                j += 1
            run = list(range(i, j + 1))
            i = j + 1

            along = [rel[k][0] for k in run]
            if max(along) - min(along) > 160:  # runs alongside the runway, not a junction
                continue

            sides = set()
            for nb in (run[0] - 1, run[-1] + 1):
                if 0 <= nb < n and abs(rel[nb][1]) > 5:
                    sides.add("left" if rel[nb][1] > 0 else "right")
            best = min(run, key=lambda k: abs(rel[k][1]))
            if not sides:
                sides.add("left" if rel[best][1] >= 0 else "right")
            side = "both" if len(sides) == 2 else next(iter(sides))
            found.append({"ref": tw["label"], "side": side, "s": rel[best][0]})

    found.sort(key=lambda j: j["s"])
    merged = []
    for j in found:
        if any(
            m["ref"] == j["ref"] and m["side"] == j["side"] and abs(m["s"] - j["s"]) < 40
            for m in merged
        ):
            continue
        merged.append(j)
    return length, merged


# ---------- Endpoint ----------

@router.get("/api/airports/{code}/taxiways")
def airport_taxiways(code: str, refresh: bool = False):
    code = code.strip().upper()
    with get_conn() as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS osm_cache (ident TEXT PRIMARY KEY, fetched_at INTEGER, payload TEXT)"
        )
        airport = conn.execute(
            """SELECT * FROM airports
               WHERE ident = ? OR icao_code = ? OR iata_code = ?
               ORDER BY (ident = ?) DESC LIMIT 1""",
            (code, code, code, code),
        ).fetchone()
        if airport is None:
            raise HTTPException(status_code=404, detail=f"No airport found for '{code}'")
        ident = airport["ident"]
        runways = conn.execute(
            "SELECT * FROM runways WHERE airport_ident = ? AND closed = 0 ORDER BY length_ft DESC, le_ident",
            (ident,),
        ).fetchall()
        cached = conn.execute(
            "SELECT fetched_at, payload FROM osm_cache WHERE ident = ?", (ident,)
        ).fetchone()

    # Bounding box around the runways (or the airport point if no runway coordinates)
    lats, lons = [], []
    if airport["latitude_deg"] is not None:
        lats.append(airport["latitude_deg"])
        lons.append(airport["longitude_deg"])
    for r in runways:
        for end in ("le", "he"):
            if r[f"{end}_latitude_deg"] is not None:
                lats.append(r[f"{end}_latitude_deg"])
                lons.append(r[f"{end}_longitude_deg"])
    if not lats:
        raise HTTPException(status_code=422, detail="This airport has no coordinates in the data.")
    south, north = min(lats) - 0.02, max(lats) + 0.02
    west, east = min(lons) - 0.03, max(lons) + 0.03

    now = int(time.time())
    if cached and not refresh and now - cached["fetched_at"] < CACHE_TTL_S:
        elements = json.loads(cached["payload"])
        fetched_at = cached["fetched_at"]
    else:
        try:
            elements = slim(fetch_overpass(south, west, north, east))
        except Exception as e:
            raise HTTPException(
                status_code=502, detail=f"Could not get data from the OpenStreetMap Overpass service: {e}"
            )
        fetched_at = now
        with get_conn() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO osm_cache VALUES (?,?,?)",
                (ident, fetched_at, json.dumps(elements)),
            )

    # Project everything to local metres (x east, y north)
    lat0, lon0 = sum(lats) / len(lats), sum(lons) / len(lons)
    kx, ky = 111320.0 * math.cos(math.radians(lat0)), 110540.0

    def proj(lat, lon):
        return ((lon - lon0) * kx, (lat - lat0) * ky)

    osm_runways = [e for e in elements if e["aeroway"] == "runway" and e["ref"]]
    taxiways = []
    for e in elements:
        if e["aeroway"] != "taxiway":
            continue
        label = e["ref"] or (e["name"] if 0 < len(e["name"]) <= 4 else "")
        if not label:
            continue
        taxiways.append({"label": label, "pts": [proj(lat, lon) for lat, lon in e["geometry"]]})

    out = []
    for rw in runways:
        entry = {
            "le_ident": rw["le_ident"],
            "he_ident": rw["he_ident"],
            "length_m": None,
            "axis_source": None,
            "junctions": [],
            "note": None,
        }
        axis = runway_axis(rw, osm_runways, proj)
        if axis is None:
            entry["note"] = "No runway coordinates available."
        else:
            p1, p2, source = axis
            width_m = (rw["width_ft"] or 150) * 0.3048
            length, juncs = find_junctions(p1, p2, width_m, taxiways)
            entry["length_m"] = round(length)
            entry["axis_source"] = source
            for j in juncs:
                s = min(max(j["s"], 0), length)
                entry["junctions"].append(
                    {
                        "ref": j["ref"],
                        "side": j["side"],
                        "distance_from_le_m": round(s),
                        "distance_to_he_m": round(length - s),
                    }
                )
        out.append(entry)

    return {
        "airport": ident,
        "source": {
            "name": "OpenStreetMap contributors (via Overpass API)",
            "url": "https://www.openstreetmap.org/copyright",
            "retrieved_at": datetime.fromtimestamp(fetched_at, timezone.utc).isoformat(timespec="seconds"),
        },
        "runways": out,
    }
