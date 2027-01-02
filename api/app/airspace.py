"""Airspace and waypoints from OpenAIP country exports (data: CC BY-NC 4.0, https://www.openaip.net).

Import (or re-import after each AIRAC cycle, roughly every 4 weeks) from the Settings page, or:
    docker compose exec api python -m app.airspace de gb
"""
import json
import re
import sys
import urllib.error
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException

from .common import fetch, in_ring
from .db import get_conn

router = APIRouter()

EXPORT_URL = "https://storage.openaip.net/openaip-system-exports/{cc}_{kind}.geojson"
CLASS_LETTER = {0: "A", 1: "B", 2: "C", 3: "D", 4: "E", 5: "F", 6: "G"}   # 8 = no class assigned
LIMIT = 800
WP_LIMIT = 1500

TYPE_NAMES = {
    0: "Other", 1: "Restricted", 2: "Danger", 3: "Prohibited", 4: "CTR", 5: "TMZ", 6: "RMZ", 7: "TMA",
    8: "TRA", 9: "TSA", 13: "ATZ", 14: "MATZ", 17: "Alert area", 18: "Warning area", 19: "Protected area",
    20: "HTZ", 21: "Gliding sector", 25: "Military training area", 26: "CTA", 28: "Aerial sporting",
    29: "Low-altitude overflight restriction", 34: "LTA", 36: "Military CTR",
}
# Shown on the map. FIR, UIR, ACC/FIS sectors, airways, VFR sectors and upper areas are left out:
# they would cover the whole view.
SHOWN_TYPES = set(TYPE_NAMES)
MICROLIGHT = 6                # openAIP airport type "ultra light flying site"
NAV_TYPES = {0: "DME", 1: "TACAN", 2: "NDB", 3: "VOR", 4: "VOR-DME", 5: "VORTAC", 6: "DVOR", 7: "DVOR-DME", 8: "DVORTAC"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS airspaces (
    id TEXT PRIMARY KEY,
    country TEXT, name TEXT, type INTEGER, icao_class INTEGER, activity INTEGER,
    lower_value REAL, lower_unit INTEGER, lower_datum INTEGER,
    upper_value REAL, upper_unit INTEGER, upper_datum INTEGER,
    by_notam INTEGER, on_request INTEGER, on_demand INTEGER,
    frequencies TEXT,
    min_lat REAL, max_lat REAL, min_lon REAL, max_lon REAL,
    geometry TEXT
);
CREATE INDEX IF NOT EXISTS idx_asp_lat ON airspaces(min_lat, max_lat);
CREATE INDEX IF NOT EXISTS idx_asp_country ON airspaces(country);

CREATE TABLE IF NOT EXISTS waypoints (
    id TEXT PRIMARY KEY,
    country TEXT, kind TEXT,
    name TEXT, ident TEXT, subtype INTEGER, compulsory INTEGER,
    freq_value TEXT, freq_unit INTEGER, range_nm REAL, elevation_m REAL,
    lat REAL, lon REAL
);
CREATE INDEX IF NOT EXISTS idx_wp_pos ON waypoints(lat, lon);
CREATE INDEX IF NOT EXISTS idx_wp_country ON waypoints(country);
"""
_ready = False


def _ensure(conn):
    """Create the tables on first use."""
    global _ready
    if not _ready:
        conn.executescript(SCHEMA)
        _ready = True


# ---------- Import ----------

def fetch_geojson(cc, kind):
    """One openAIP export for a country. kind is "asp" (airspace), "apt" (airports), "nav" or "rpp"."""
    url = EXPORT_URL.format(cc=cc, kind=kind)
    print(f"Downloading {url} ...")
    return json.loads(fetch(url, timeout=180))


def _walk(c):
    """Every [lon, lat] point of a GeoJSON geometry, however deeply the lists are nested."""
    if c and isinstance(c[0], (int, float)):
        yield c
    else:
        for x in c:
            yield from _walk(x)


def _round(c):
    """The same geometry with 5 decimals (about 1 m), which keeps the database small."""
    if c and isinstance(c[0], (int, float)):
        return [round(c[0], 5), round(c[1], 5)]
    return [_round(x) for x in c]


def _num(v):
    """A number, or None if the value is missing or not a number."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def import_airspace(conn, cc):
    """Replace the stored airspace of one country. Returns how many were stored."""
    data = fetch_geojson(cc, "asp")      # a missing file raises HTTPError before anything is changed
    rows = []
    for f in data.get("features", []):
        g, p = f.get("geometry"), f.get("properties") or {}
        if not g or not g.get("coordinates"):
            continue
        pts = list(_walk(g["coordinates"]))
        lons, lats = [q[0] for q in pts], [q[1] for q in pts]
        low, up = p.get("lowerLimit") or {}, p.get("upperLimit") or {}
        freqs = [
            {"value": x.get("value"), "name": x.get("name"), "primary": bool(x.get("primary"))}
            for x in (p.get("frequencies") or [])
        ]
        geom = {"type": g["type"], "coordinates": _round(g["coordinates"])}
        rows.append((
            p.get("_id") or f"{cc}-{f.get('id')}", cc.upper(), p.get("name"), p.get("type"),
            p.get("icaoClass"), p.get("activity") or 0,
            low.get("value"), low.get("unit"), low.get("referenceDatum"),
            up.get("value"), up.get("unit"), up.get("referenceDatum"),
            int(bool(p.get("byNotam"))), int(bool(p.get("onRequest"))), int(bool(p.get("onDemand"))),
            json.dumps(freqs, separators=(",", ":")),
            min(lats), max(lats), min(lons), max(lons),
            json.dumps(geom, separators=(",", ":")),
        ))
    conn.execute("DELETE FROM airspaces WHERE country = ?", (cc.upper(),))
    conn.executemany("INSERT OR REPLACE INTO airspaces VALUES (" + ",".join("?" * 21) + ")", rows)
    return len(rows)


def import_waypoints(conn, cc):
    """VFR reporting points ('rpp'), navaids ('nav') and microlight airfields ('ul'). A country may lack any of the files."""
    rows = []
    for kind in ("rpp", "nav", "apt"):
        try:
            data = fetch_geojson(cc, kind)
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                print(f"  (no {kind} file for {cc.upper()})")
                continue
            raise
        for f in data.get("features", []):
            g, p = f.get("geometry"), f.get("properties") or {}
            if not g or g.get("type") != "Point" or (kind == "apt" and p.get("type") != MICROLIGHT):
                continue
            lon, lat = g["coordinates"][0], g["coordinates"][1]
            freq, rng, elev = p.get("frequency") or {}, p.get("range") or {}, p.get("elevation") or {}
            ev = _num(elev.get("value"))
            if ev is not None and elev.get("unit") == 1:      # feet -> metres
                ev *= 0.3048
            rows.append((
                p.get("_id") or f"{cc}-{kind}-{f.get('id')}", cc.upper(), "ul" if kind == "apt" else kind, p.get("name"), p.get("identifier"),
                p.get("type") if kind == "nav" else None, int(bool(p.get("compulsory"))),
                None if freq.get("value") is None else str(freq.get("value")), freq.get("unit"),
                _num(rng.get("value")) if rng.get("unit") == 2 else None,       # unit 2 = nautical miles
                ev, lat, lon,
            ))
    conn.execute("DELETE FROM waypoints WHERE country = ?", (cc.upper(),))
    conn.executemany("INSERT OR REPLACE INTO waypoints VALUES (" + ",".join("?" * 13) + ")", rows)
    return len(rows)


def import_country(conn, cc):
    """Import both kinds of data for a country. Returns (airspaces, waypoints)."""
    return import_airspace(conn, cc), import_waypoints(conn, cc)


def _stamp_now(conn):
    """Remember when the last import was, for the Settings page."""
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('openaip_airspace_imported_at', ?)", (stamp,))


def main(argv):
    """Command line: import the countries given, or Germany and the UK."""
    countries = [a.lower() for a in argv] or ["de", "gb"]
    with get_conn() as conn:
        _ensure(conn)
        for cc in countries:
            n_asp, n_wp = import_country(conn, cc)
            print(f"  {cc.upper()}: {n_asp} airspaces, {n_wp} waypoints")
        _stamp_now(conn)
    print("Done.")


# ---------- Helpers for the API ----------

def fmt_limit(v, unit, datum):
    """A vertical limit as printed on charts: GND, 1500 ft AGL, 3500 ft AMSL or FL065."""
    if v is None:
        return None
    v = int(round(v))
    if unit == 6:
        return f"FL{v:03d}"
    if unit == 1:
        if datum == 0:
            return "GND" if v == 0 else f"{v} ft AGL"
        if datum == 2:
            return f"FL{round(v / 100):03d}"
        return f"{v} ft AMSL"
    return f"{v} (unit {unit})"


def fmt_freq(value, unit):
    """A navaid frequency with its unit."""
    if value is None:
        return None
    try:
        v = f"{float(value):g}"
    except ValueError:
        v = str(value)
    return f"{v} kHz" if unit == 1 else f"{v} MHz" if unit == 2 else v


def to_ft(v, unit):
    """A vertical limit in feet, for sorting. Flight levels are hundreds of feet."""
    if v is None:
        return 0
    return v * 100 if unit == 6 else v


def _ring_centroid(ring):
    """The centre of gravity of an outline."""
    a = cx = cy = 0.0
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        cross = x0 * y1 - x1 * y0
        a += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(a) < 1e-12:
        return sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)
    a *= 0.5
    return cx / (6 * a), cy / (6 * a)


def label_point(geom):
    """A point inside the shape for its marker: [lat, lon]."""
    if geom["type"] == "Polygon":
        polys = [geom["coordinates"]]
    elif geom["type"] == "MultiPolygon":
        polys = geom["coordinates"]
    else:
        return None
    ring = max((p[0] for p in polys), key=len)
    cx, cy = _ring_centroid(ring)
    if in_ring(cx, cy, ring):
        return [round(cy, 5), round(cx, 5)]
    xs = sorted(
        (x1 - x0) * (cy - y0) / (y1 - y0) + x0
        for (x0, y0), (x1, y1) in zip(ring, ring[1:]) if (y0 > cy) != (y1 > cy)
    )
    if len(xs) >= 2:       # concave shape: middle of the widest horizontal chord through the centroid
        lo, hi = max(zip(xs[0::2], xs[1::2]), key=lambda c: c[1] - c[0])
        return [round(cy, 5), round((lo + hi) / 2, 5)]
    return [round(ring[0][1], 5), round(ring[0][0], 5)]


# ---------- Map endpoints ----------

@router.get("/api/map/airspace")
def map_airspace(south: float, north: float, west: float, east: float):
    """Airspaces that touch the visible part of the map."""
    with get_conn() as conn:
        _ensure(conn)
        rows = conn.execute(
            """SELECT * FROM airspaces
               WHERE max_lat >= ? AND min_lat <= ? AND max_lon >= ? AND min_lon <= ? LIMIT ?""",
            (south, north, west, east, LIMIT * 2),
        ).fetchall()
        stamp = conn.execute(
            "SELECT value FROM meta WHERE key = 'openaip_airspace_imported_at'"
        ).fetchone()

    items = []
    for r in rows:
        cls = r["icao_class"]
        if r["type"] not in SHOWN_TYPES:
            continue
        if r["type"] == 0 and cls not in (0, 1, 2, 3, 4, 5, 6):
            continue
        geom = json.loads(r["geometry"])
        items.append({
            "id": r["id"], "name": r["name"], "country": r["country"],
            "type": r["type"], "type_name": TYPE_NAMES.get(r["type"], f"Type {r['type']}"),
            "class": CLASS_LETTER.get(cls), "activity": r["activity"],
            "lower": fmt_limit(r["lower_value"], r["lower_unit"], r["lower_datum"]),
            "upper": fmt_limit(r["upper_value"], r["upper_unit"], r["upper_datum"]),
            "lower_ft": to_ft(r["lower_value"], r["lower_unit"]),
            "upper_ft": to_ft(r["upper_value"], r["upper_unit"]),
            "notam": bool(r["by_notam"]), "on_request": bool(r["on_request"]),
            "freq": json.loads(r["frequencies"] or "[]")[:3],
            "label": label_point(geom), "geometry": geom,
        })
    return {
        "count": min(len(items), LIMIT),
        "truncated": len(items) > LIMIT,
        "imported_at": stamp["value"] if stamp else None,
        "airspaces": items[:LIMIT],
    }


@router.get("/api/map/waypoints")
def map_waypoints(south: float, north: float, west: float, east: float, nav_only: bool = False):
    """Reporting points and navaids in the visible part of the map. nav_only leaves the reporting points out."""
    with get_conn() as conn:
        _ensure(conn)
        rows = conn.execute(
            """SELECT * FROM waypoints WHERE kind <> 'ul' AND (kind = 'nav' OR NOT ?)
               AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? ORDER BY kind = 'nav' DESC LIMIT ?""",
            (nav_only, south, north, west, east, WP_LIMIT),
        ).fetchall()
    return {
        "count": len(rows),
        "truncated": len(rows) >= WP_LIMIT,
        "waypoints": [
            {
                "id": r["id"], "kind": r["kind"], "name": r["name"], "ident": r["ident"],
                "subtype": r["subtype"], "subtype_name": NAV_TYPES.get(r["subtype"]) if r["kind"] == "nav" else None,
                "compulsory": bool(r["compulsory"]), "freq": fmt_freq(r["freq_value"], r["freq_unit"]),
                "range_nm": r["range_nm"], "elevation_m": r["elevation_m"], "lat": r["lat"], "lon": r["lon"],
            }
            for r in rows
        ],
    }


# ---------- Settings page: which countries are installed ----------

@router.get("/api/airspace/countries")
def airspace_countries():
    """The countries imported so far, with the number of airspaces and waypoints."""
    with get_conn() as conn:
        _ensure(conn)
        rows = conn.execute("SELECT country, COUNT(*) AS n FROM airspaces GROUP BY country ORDER BY country").fetchall()
        wps = {r["country"]: r["n"] for r in conn.execute("SELECT country, COUNT(*) AS n FROM waypoints WHERE kind <> 'ul' GROUP BY country")}
        stamp = conn.execute("SELECT value FROM meta WHERE key = 'openaip_airspace_imported_at'").fetchone()
    return {
        "countries": [{"code": r["country"], "count": r["n"], "waypoints": wps.get(r["country"], 0)} for r in rows],
        "imported_at": stamp["value"] if stamp else None,
    }


@router.post("/api/airspace/import/{cc}")
def airspace_import(cc: str):
    """Download or refresh one country."""
    cc = cc.strip().lower()
    if not re.fullmatch(r"[a-z]{2}", cc):
        raise HTTPException(status_code=400, detail="Use a two-letter country code, e.g. AT.")
    try:
        with get_conn() as conn:
            _ensure(conn)
            n_asp, n_wp = import_country(conn, cc)
            _stamp_now(conn)
    except urllib.error.HTTPError as e:
        if e.code in (403, 404):
            raise HTTPException(status_code=404, detail=f"openAIP has no airspace file for '{cc.upper()}'.")
        raise HTTPException(status_code=502, detail=f"Download failed: HTTP {e.code}")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Download failed: {e}")
    return {"code": cc.upper(), "count": n_asp, "waypoints": n_wp}


@router.delete("/api/airspace/{cc}")
def airspace_remove(cc: str):
    """Delete everything stored for one country."""
    cc = cc.strip().upper()
    if not re.fullmatch(r"[A-Z]{2}", cc):
        raise HTTPException(status_code=400, detail="Use a two-letter country code, e.g. AT.")
    with get_conn() as conn:
        _ensure(conn)
        n = conn.execute("DELETE FROM airspaces WHERE country = ?", (cc,)).rowcount
        conn.execute("DELETE FROM waypoints WHERE country = ?", (cc,))
    return {"code": cc, "removed": n}


if __name__ == "__main__":
    main(sys.argv[1:])
