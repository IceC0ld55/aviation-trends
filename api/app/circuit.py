"""circuit.py - a suggested VFR traffic circuit for each runway direction.

There is no open data set of the circuits drawn in the AIP, so this is worked out here, NOT an official procedure:
  1. Side: the hand-made file (airport_extra.json) first, then the UK AIP's rules (uk_circuits.json), then
     openAIP's published circuit direction.
     If neither knows it, both sides are tried and left-hand (the standard) wins unless right is clearly quieter.
  2. Shape: a standard rectangle whose legs are moved in or out to fly over fewer built-up areas (OpenStreetMap).

Runway coordinates for one landing direction: s = metres from the landing threshold along the direction of
flight, c = metres across it (positive = left). OpenStreetMap data is cached for 30 days like the taxiways.
"""
import json
import math
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException

from .airspace import fetch_geojson
from .db import get_conn
from .taxiways import CACHE_TTL_S, CACHE_VERSION, _prepare, _projection, run_overpass

router = APIRouter()

SCHEMA = """
CREATE TABLE IF NOT EXISTS openaip_runways (
    country TEXT, icao TEXT, lat REAL, lon REAL,
    designator TEXT, heading REAL, turn INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oar_icao ON openaip_runways(icao);
CREATE INDEX IF NOT EXISTS idx_oar_lat ON openaip_runways(lat);
CREATE TABLE IF NOT EXISTS osm_cache (ident TEXT PRIMARY KEY, fetched_at INTEGER, payload TEXT);
"""
TURN_SIDE = {0: "right", 1: "left"}     # openAIP turnDirection. 2 means "both" and is also its default for "unknown"

UK_AIP = json.loads((Path(__file__).parent / "uk_circuits.json").read_text(encoding="utf-8"))

HEIGHT_FT = 1000                        # usual circuit height above the airfield
IDEAL = {"wide": 1500, "upwind": 1300, "base": 1500}     # metres: downwind spacing, crosswind turn, base turn
WIDE = (1100, 1300, 1500, 1700, 1900, 2200)
UPWIND = (900, 1100, 1300, 1600, 2000)
BASE = (1200, 1500, 1800, 2200)
RIGHT_PENALTY = 800                     # right-hand must save this many metres over houses to beat left-hand
TURN_R = 350                            # radius of the rounded corners, metres
REACH = 4500                            # metres around the airfield to look for built-up areas
CELL = 50                               # size of a grid square, metres
NEAR = 3                                # squares around a built-up area that still count as close (150 m)


# ---------- openAIP: runway headings and circuit direction ----------

def _ensure_country(conn, cc):
    """Download a country's airport file once. The US file is 43 MB, so the first US lookup takes a while."""
    conn.executescript(SCHEMA)
    key = f"openaip_runways_{cc}"
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    if row and time.time() - float(row["value"]) < CACHE_TTL_S:
        return
    rows = []
    for f in fetch_geojson(cc, "apt").get("features", []):
        g, p = f.get("geometry") or {}, f.get("properties") or {}
        if g.get("type") != "Point":
            continue
        lon, lat = g["coordinates"][:2]
        rows += [(cc, p.get("icaoCode"), lat, lon, r.get("designator"), r.get("trueHeading"), r.get("turnDirection"))
                 for r in p.get("runways") or []]
    conn.execute("DELETE FROM openaip_runways WHERE country = ?", (cc,))
    conn.executemany("INSERT INTO openaip_runways VALUES (?,?,?,?,?,?,?)", rows)
    conn.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, str(time.time())))


def _openaip_runways(conn, airport):
    """{designator: row} for this airport, matched by ICAO code or else by position (within about 1 km)."""
    try:
        _ensure_country(conn, (airport["iso_country"] or "").lower())
    except Exception as e:              # no file for this country, or offline: carry on without it
        print(f"openAIP airports not available: {e}")
    lat, lon = airport["latitude_deg"], airport["longitude_deg"]
    rows = conn.execute("SELECT * FROM openaip_runways WHERE icao = ?", (airport["ident"],)).fetchall()
    if not rows:
        rows = conn.execute(
            "SELECT * FROM openaip_runways WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
            (lat - 0.01, lat + 0.01, lon - 0.015, lon + 0.015),
        ).fetchall()
    return {r["designator"]: r for r in rows}


# ---------- UK AIP: circuit direction, height and local rules ----------

def _aip_side(aip, ident):
    """The AIP side for a runway such as 26L. Runways get renumbered by one as the magnetic north moves, so try that too."""
    sides = aip.get("sides", {})
    if "all" in aip or not (ident or "")[:2].isdigit():
        return aip.get("all")
    n = int(ident[:2])
    return next((sides[k] for k in (f"{(n + d - 1) % 36 + 1:02d}" for d in (0, -1, 1)) if k in sides), None)


def _aip_summary(code, aip):
    """What the page shows: the rules and a link to the airport's own AIP page."""
    if not aip:
        return None
    return {"rules": aip.get("rules", []), "airac": UK_AIP["airac"],
            "url": UK_AIP["url"].replace("{code}", aip.get("page", code))}


# ---------- OpenStreetMap: built-up areas ----------

def _join_rings(lines):
    """Join line pieces end to end into closed outlines (big areas are stored in OSM as several pieces)."""
    rings, lines = [], [list(x) for x in lines if len(x) > 1]
    while lines:
        ring = lines.pop()
        grown = True
        while ring[0] != ring[-1] and grown:
            grown = False
            for i, other in enumerate(lines):
                if other[-1] == ring[-1]:
                    other = other[::-1]
                if other[0] == ring[-1]:
                    ring += other[1:]
                    lines.pop(i)
                    grown = True
                    break
        if ring[0] == ring[-1] and len(ring) > 3:
            rings.append(ring)
    return rings


def _built_up(conn, ident, lat, lon, allow_download):
    """Outlines [[lat, lon], ...] of residential areas and hospitals, or None if not downloaded yet."""
    key = f"built-up:{ident}"
    row = conn.execute("SELECT fetched_at, payload FROM osm_cache WHERE ident = ?", (key,)).fetchone()
    if row and time.time() - row["fetched_at"] < CACHE_TTL_S:
        return json.loads(row["payload"])
    if not allow_download:
        return None
    dlat, dlon = REACH / 110540, REACH / (111320 * math.cos(math.radians(lat)))
    box = f"{lat - dlat:.4f},{lon - dlon:.4f},{lat + dlat:.4f},{lon + dlon:.4f}"
    elements = run_overpass(
        f'[out:json][timeout:40];(way["landuse"="residential"]({box});relation["landuse"="residential"]({box});'
        f'way["amenity"="hospital"]({box}););out geom;', timeout=50)
    areas = []
    for el in elements:
        if el["type"] == "way":
            lines = [el.get("geometry") or []]
        else:
            lines = [m.get("geometry") or [] for m in el.get("members", []) if m.get("role") != "inner"]
        areas += _join_rings([[[round(p["lat"], 5), round(p["lon"], 5)] for p in ln if p] for ln in lines])
    conn.execute("INSERT OR REPLACE INTO osm_cache VALUES (?,?,?)", (key, int(time.time()), json.dumps(areas)))
    return areas


def _noise_grid(areas, proj):
    """Two sets of grid squares: inside a built-up area, and close to one."""
    inside = set()
    for ring in areas:
        pts = [proj(a, b) for a, b in ring]
        ys = [p[1] for p in pts]
        for j in range(math.floor(min(ys) / CELL), math.floor(max(ys) / CELL) + 1):
            y = (j + 0.5) * CELL        # where this row of squares crosses the outline: fill between the pairs
            xs = sorted(x0 + (y - y0) * (x1 - x0) / (y1 - y0)
                        for (x0, y0), (x1, y1) in zip(pts, pts[1:]) if (y0 > y) != (y1 > y))
            for a, b in zip(xs[::2], xs[1::2]):
                inside.update((i, j) for i in range(math.floor(a / CELL), math.floor(b / CELL) + 1))
    steps = [(a, b) for a in range(-NEAR, NEAR + 1) for b in range(-NEAR, NEAR + 1) if a * a + b * b <= NEAR * NEAR]
    near = {(i + a, j + b) for i, j in inside for a, b in steps}
    return inside, near


# ---------- The circuit ----------

def _circuit_path(length, side, wide, upwind, base):
    """The circuit in runway coordinates, one point about every 50 m: take-off, round, and back to the threshold."""
    c = wide if side == "left" else -wide
    corners = [(length + upwind, 0), (length + upwind, c), (-base, c), (-base, 0)]
    stops = [(length, 0), *corners, (0, 0)]
    path = [(0, 0), (length, 0)]
    for before, corner, after in zip(stops, stops[1:], stops[2:]):
        def towards(p):
            d = math.dist(corner, p)
            return ((p[0] - corner[0]) / d, (p[1] - corner[1]) / d)
        u, v = towards(before), towards(after)
        for k in range(9):              # quarter circle from the incoming leg to the outgoing leg
            a = k / 8 * math.pi / 2
            p, q = TURN_R * (1 - math.sin(a)), TURN_R * (1 - math.cos(a))
            path.append((corner[0] + u[0] * p + v[0] * q, corner[1] + u[1] * p + v[1] * q))
    path.append((0, 0))
    out = [path[0]]
    for a, b in zip(path, path[1:]):
        n = max(1, math.ceil(math.dist(a, b) / CELL))
        out += [(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(1, n + 1)]
    return out


def _best_circuit(p1, p2, sides, grid):
    """Try every shape on the allowed sides and return the quietest. p1 = landing threshold, p2 = far end (metres)."""
    length = math.dist(p1, p2)
    ux, uy = (p2[0] - p1[0]) / length, (p2[1] - p1[1]) / length

    def to_xy(s, c):                    # left of the direction of flight is (-uy, ux)
        return p1[0] + s * ux - c * uy, p1[1] + s * uy + c * ux

    def build(side, wide, upwind, base):
        pts = [to_xy(s, c) for s, c in _circuit_path(length, side, wide, upwind, base)]
        over = near = 0
        for (x0, y0), (x, y) in zip(pts, pts[1:]):
            cell = (math.floor(x / CELL), math.floor(y / CELL))
            if cell in grid[1]:
                d = math.hypot(x - x0, y - y0)
                over, near = (over + d, near) if cell in grid[0] else (over, near + d)
        detour = abs(wide - IDEAL["wide"]) + abs(upwind - IDEAL["upwind"]) + abs(base - IDEAL["base"])
        cost = over + 0.35 * near + 0.25 * detour + (RIGHT_PENALTY if side == "right" else 0)
        c = wide if side == "left" else -wide
        legs = {"Upwind": (length + upwind * 0.45, 0), "Crosswind": (length + upwind, c / 2),
                "Downwind": (length / 2, c), "Base": (-base, c / 2), "Final": (-base * 0.5, 0)}
        return {"cost": cost, "side": side, "over_m": round(over), "path": pts,
                "legs": {k: to_xy(*v) for k, v in legs.items()},
                "wide_m": wide}

    standard = build(sides[0], *IDEAL.values())
    if not grid[0]:
        return standard, standard
    best = min((build(s, w, u, b) for s in sides for w in WIDE for u in UPWIND for b in BASE), key=lambda x: x["cost"])
    return best, standard


def _approx_axis(rw, airport, oaip, proj):
    """Runway position from the airport's centre point and a heading, when no end coordinates are known."""
    heading = rw["le_heading_deg_true"]
    if heading is None and rw["le_ident"] in oaip:
        heading = oaip[rw["le_ident"]]["heading"]
    if heading is None and (rw["le_ident"] or "")[:2].isdigit():
        heading = int(rw["le_ident"][:2]) * 10
    if heading is None or not rw["length_ft"]:
        return None
    x, y = proj(airport["latitude_deg"], airport["longitude_deg"])
    half, a = rw["length_ft"] * 0.3048 / 2, math.radians(heading)
    dx, dy = math.sin(a) * half, math.cos(a) * half
    return (x - dx, y - dy), (x + dx, y + dy), "approximate"


@router.get("/api/airports/{code}/circuit")
def airport_circuit(code: str, noise: bool = True):
    """noise=false answers at once from what is already stored; noise=true may wait for OpenStreetMap."""
    from .main import EXTRA             # imported here because main.py imports this file
    code = code.strip().upper()
    with get_conn() as conn:
        conn.executescript(SCHEMA)
        airport = conn.execute("SELECT * FROM airports WHERE ident = ?", (code,)).fetchone()
        if airport is None or airport["latitude_deg"] is None:
            raise HTTPException(status_code=404, detail=f"No airport with coordinates found for '{code}'")
        runways = conn.execute(
            "SELECT * FROM runways WHERE airport_ident = ? AND closed = 0 ORDER BY length_ft DESC, le_ident", (code,)
        ).fetchall()
        cached = conn.execute("SELECT payload FROM osm_cache WHERE ident = ?", (code,)).fetchone()
        oaip = _openaip_runways(conn, airport)

    lat, lon = airport["latitude_deg"], airport["longitude_deg"]
    error, areas = None, None
    try:
        with get_conn() as conn:
            areas = _built_up(conn, code, lat, lon, noise)
    except Exception as e:
        error = f"OpenStreetMap did not answer: {e}"

    payload = json.loads(cached["payload"]) if cached else {}
    ctx = {"lats": [lat], "lons": [lon], "runways": runways,
           "elements": payload.get("elements", []) if payload.get("v") == CACHE_VERSION else []}
    proj, unproj = _projection(ctx)
    axes = _prepare(ctx, proj)[2]
    grid = _noise_grid(areas or [], proj)

    def ll(p):
        return [round(v, 5) for v in unproj(*p)]

    extra = EXTRA.get(code, {})
    aip = UK_AIP["airports"].get(code, {})
    circuits = []
    for rw, axis in axes:
        axis = axis or _approx_axis(rw, airport, oaip, proj)
        if axis is None or math.dist(axis[0], axis[1]) < 50:
            continue
        for ident, a, b in ((rw["le_ident"], axis[0], axis[1]), (rw["he_ident"], axis[1], axis[0])):
            side, reason = extra.get("circuits", {}).get(ident), "file"
            if side is None:
                side, reason = _aip_side(aip, ident), aip.get("set_by", "aip")
            if side is None and ident in oaip:
                side, reason = TURN_SIDE.get(oaip[ident]["turn"]), "openaip"
            best, standard = _best_circuit(a, b, [side] if side else ["left", "right"], grid)
            if side is None:
                reason = "quieter" if best["side"] == "right" else "standard"
            circuits.append({
                "runway": ident, "opposite": rw["he_ident"] if ident == rw["le_ident"] else rw["le_ident"],
                "side": best["side"], "side_reason": reason, "wide_m": best["wide_m"],
                "over_m": best["over_m"], "standard_over_m": standard["over_m"],
                "threshold": ll(a), "far_end": ll(b), "approx": axis[2] == "approximate",
                "path": [ll(p) for p in best["path"]], "legs": {k: ll(p) for k, p in best["legs"].items()},
            })
    elev = airport["elevation_ft"]
    height = aip.get("height_ft", HEIGHT_FT)
    alt, source = extra.get("circuit_alt_ft") or aip.get("amsl_ft"), "file" if extra.get("circuit_alt_ft") else "aip"
    if alt is None:
        source = "aip" if "height_ft" in aip else "usual"
        alt = None if elev is None else round((elev + height) / 100) * 100
    elif elev is not None:
        height = alt - elev
    return {
        "airport": code, "altitude_ft": alt, "altitude_source": source, "height_ft": height,
        "circuits": circuits, "aip": _aip_summary(code, aip), "built_up": areas, "error": error,
    }
