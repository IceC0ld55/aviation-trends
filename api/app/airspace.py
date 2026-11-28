"""airspace.py - import airspace data and serve it to the map.
 
Airspace = the 3D regions of sky with rules (control zones, restricted areas,
danger areas ...). Data: OpenAIP country exports (CC BY-NC 4.0, https://www.openaip.net).
 
Two jobs live in this file:
  1. IMPORT: download a country's GeoJSON file and store it in the database.
  2. API:    an endpoint that returns the airspaces visible in a map window.
 
Import (and re-import after each AIRAC cycle, roughly every 4 weeks):
    docker compose exec api python -m app.airspace de gb
(AIRAC = the 28-day cycle in which aviation data is officially updated.)
"""
import json
import sys
import urllib.request
from datetime import datetime, timezone
 
from fastapi import APIRouter
 
from .db import get_conn, init_db
 
# A router is a mini-app holding this module's endpoints. main.py attaches it to the real app with include_router().
router = APIRouter()
 
# {cc} is replaced by a country code, e.g. "de" -> .../de_asp.geojson
EXPORT_URL = "https://storage.openaip.net/openaip-system-exports/{cc}_asp.geojson"
# Polite identification when downloading, so the server knows who is asking.
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
# OpenAIP stores the ICAO airspace class as a number; this maps it to a letter.
CLASS_LETTER = {0: "A", 1: "B", 2: "C", 3: "D", 4: "E", 5: "F", 6: "G"}   # 8 = no class assigned
# Maximum number of airspaces the endpoint returns per request (keeps the map fast).
LIMIT = 800
 
# OpenAIP airspace type number -> readable name. Add or rename entries to change the labels shown on the map.
TYPE_NAMES = {
    0: "Other", 1: "Restricted", 2: "Danger", 3: "Prohibited", 4: "CTR", 5: "TMZ", 6: "RMZ", 7: "TMA",
    8: "TRA", 9: "TSA", 13: "ATZ", 14: "MATZ", 17: "Alert area", 18: "Warning area", 19: "Protected area",
    20: "HTZ", 21: "Gliding sector", 25: "Military training area", 26: "CTA", 28: "Aerial sporting",
    29: "Low-altitude overflight restriction", 34: "LTA", 36: "Military CTR",
}
# Which types are drawn on the map. Type 0 ("other") only when it has a class A-F.
# FIR, UIR, ACC/FIS sectors, airways, VFR sectors and upper areas are left out
# (they are simply missing from TYPE_NAMES): they would cover the whole view.
# To show another type, add it to TYPE_NAMES. To hide one, delete it there.
SHOWN_TYPES = set(TYPE_NAMES)
 
# The table for airspaces. It lives here (not in db.py) so this feature is
# self-contained. Each column in short:
#   id             unique ID from OpenAIP
#   country        'DE', 'GB' ...
#   type           number, see TYPE_NAMES
#   icao_class     number, see CLASS_LETTER
#   activity       OpenAIP activity code (e.g. parachuting, gliding)
#   lower_*/upper_* floor and ceiling: value + unit (ft / FL) + datum (GND / MSL / STD)
#   by_notam, on_request, on_demand   1/0 flags: active only when announced, etc.
#   frequencies    JSON text list of radio frequencies
#   min_lat..max_lon  the shape's bounding box, used for fast "is it on screen?" filtering
#   geometry       the actual outline, stored as GeoJSON text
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
"""
# True once the table has been created in this process, so we only do it once.
_ready = False
 
 
def _ensure(conn):
    """Create the airspaces table the first time it is needed (once per process).
 
    The leading underscore is a Python convention meaning "internal helper,
    not meant to be used from other files".
    Idea for later: move SCHEMA into db.py's schema so this helper can go away.
    """
    global _ready                      # we are assigning to the module-level flag
    if not _ready:
        conn.executescript(SCHEMA)
        _ready = True
 
 
# ---------- Import ----------
 
def _walk(c):
    """Yield every [lon, lat] coordinate pair inside a (deeply nested) coordinates list.
 
    GeoJSON nesting depends on shape type: a Polygon is a list of rings, each a
    list of points; a MultiPolygon adds another level. This function digs
    through any depth. It is a *generator*: `yield` hands out one item at a
    time instead of building one big list. It is used to find the bounding box.
    """
    if c and isinstance(c[0], (int, float)):   # reached a point like [8.5, 48.1]
        yield c
    else:                                      # still a list of lists: go deeper
        for x in c:
            yield from _walk(x)                # yield from = pass on the inner results
 
 
def _round(c):
    """Return a copy of the coordinates with every number rounded to 5 decimals.
 
    5 decimals of a degree is ~1 metre, plenty for a map, and it shrinks the
    stored data a lot. Works recursively (the function calls itself on each level).
    """
    if c and isinstance(c[0], (int, float)):
        return [round(c[0], 5), round(c[1], 5)]
    return [_round(x) for x in c]
 
 
def import_country(conn, cc):
    """Download one country's airspace file and replace that country's rows in the DB.
 
    cc = country code like "de". Returns how many airspaces were stored.
    """
    url = EXPORT_URL.format(cc=cc)             # fill {cc} in the URL template
    print(f"Downloading {url} ...")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=180) as resp:   # big files: 3 min timeout
        data = json.loads(resp.read().decode("utf-8"))        # text -> Python dict
 
    rows = []
    # GeoJSON = {"features": [ {"geometry": ..., "properties": ...}, ... ]}
    for f in data.get("features", []):
        g, p = f.get("geometry"), f.get("properties") or {}   # g = shape, p = attributes
        if not g or not g.get("coordinates"):
            continue                                          # skip entries without a shape
        # Bounding box: the smallest rectangle around the shape.
        pts = list(_walk(g["coordinates"]))
        lons, lats = [q[0] for q in pts], [q[1] for q in pts]  # GeoJSON order is [lon, lat]
        # lowerLimit / upperLimit are the floor and ceiling of the airspace.
        low, up = p.get("lowerLimit") or {}, p.get("upperLimit") or {}
        # Keep only the useful frequency fields; bool() turns 1/0/None into True/False.
        freqs = [
            {"value": x.get("value"), "name": x.get("name"), "primary": bool(x.get("primary"))}
            for x in (p.get("frequencies") or [])
        ]
        # Shape with shortened coordinates.
        geom = {"type": g["type"], "coordinates": _round(g["coordinates"])}
        # One tuple per airspace. ORDER MUST MATCH the airspaces table columns above.
        rows.append((
            p.get("_id") or f"{cc}-{f.get('id')}", cc.upper(), p.get("name"), p.get("type"),
            p.get("icaoClass"), p.get("activity") or 0,
            low.get("value"), low.get("unit"), low.get("referenceDatum"),
            up.get("value"), up.get("unit"), up.get("referenceDatum"),
            int(bool(p.get("byNotam"))), int(bool(p.get("onRequest"))), int(bool(p.get("onDemand"))),
            # separators=(",", ":") removes spaces from the JSON text to save space.
            json.dumps(freqs, separators=(",", ":")),
            min(lats), max(lats), min(lons), max(lons),
            json.dumps(geom, separators=(",", ":")),
        ))
    # Delete the old rows for this country, then insert the fresh ones.
    conn.execute("DELETE FROM airspaces WHERE country = ?", (cc.upper(),))
    # "?" * 21 = 21 question marks, joined with commas -> one per column.
    conn.executemany("INSERT OR REPLACE INTO airspaces VALUES (" + ",".join("?" * 21) + ")", rows)
    return len(rows)
 
 
def main(argv):
    """Command-line entry point: import every country code given.
 
    argv is the list of arguments, e.g. ["de", "gb"]. With none given,
    it defaults to Germany and Great Britain.
    """
    countries = [a.lower() for a in argv] or ["de", "gb"]
    init_db()           # small fix: also creates `meta`, needed for the timestamp below,
                        # even if the API has never been started on this database
    with get_conn() as conn:
        _ensure(conn)
        for cc in countries:
            print(f"  {cc.upper()}: {import_country(conn, cc)} airspaces")
        # Store when we imported, so the API can show data freshness.
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('openaip_airspace_imported_at', ?)", (stamp,))
    print("Done.")
 
 
# ---------- Helpers for the API ----------
 
def fmt_limit(v, unit, datum):
    """Turn a stored altitude limit into text like 'GND', '2500 ft AGL', 'FL065', '3500 ft AMSL'.
 
    v = number, unit = 1 (feet) or 6 (flight level), datum = what height is
    measured from: 0 = ground (AGL), 1 = mean sea level (AMSL), 2 = standard
    pressure (flight level). Returns None when there is no value.
    """
    if v is None:
        return None
    v = int(round(v))
    if unit == 6:                              # already a flight level, e.g. 65 -> FL065
        return f"FL{v:03d}"                    # :03d = pad with zeros to 3 digits
    if unit == 1:                              # feet
        if datum == 0:
            return "GND" if v == 0 else f"{v} ft AGL"
        if datum == 2:
            return f"FL{round(v / 100):03d}"   # 6500 ft on standard pressure -> FL065
        return f"{v} ft AMSL"
    return f"{v} (unit {unit})"                # unknown unit: show raw so nothing is hidden
 
 
def to_ft(v, unit):
    """Convert a limit to plain feet for sorting/filtering (FL65 -> 6500). None -> 0."""
    if v is None:
        return 0
    return v * 100 if unit == 6 else v
 
 
def _ring_centroid(ring):
    """Return the geometric centre (x, y) of a polygon ring (a closed list of points).
 
    Uses the standard polygon-centroid formula (the 'shoelace' method).
    `a` accumulates twice the area; cx, cy accumulate the weighted coordinates.
    zip(ring, ring[1:]) walks through consecutive point pairs (each edge).
    """
    a = cx = cy = 0.0
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        cross = x0 * y1 - x1 * y0
        a += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(a) < 1e-12:                         # degenerate shape with ~zero area: use the average point
        return sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)
    a *= 0.5
    return cx / (6 * a), cy / (6 * a)
 
 
def _inside(pt, ring):
    """True if point `pt` lies inside the polygon `ring` (ray-casting test).
 
    Idea: shoot a ray to the right from the point and count how many polygon
    edges it crosses. Odd number = inside, even = outside.
    """
    x, y = pt
    inside = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        # Does this edge straddle the point's height, and is it to the right of the point?
        if (y0 > y) != (y1 > y) and x < (x1 - x0) * (y - y0) / (y1 - y0) + x0:
            inside = not inside                # each crossing flips the answer
    return inside
 
 
def label_point(geom):
    """Find a point INSIDE the shape to put its label/marker on: returns [lat, lon].
 
    The plain centre of a crescent or L-shaped airspace can fall outside it,
    so we check, and if needed fall back to the middle of the widest
    horizontal slice through the centre. Returns None for non-polygon shapes.
    """
    if geom["type"] == "Polygon":
        polys = [geom["coordinates"]]          # normalise to "list of polygons"
    elif geom["type"] == "MultiPolygon":
        polys = geom["coordinates"]
    else:
        return None
    # p[0] is a polygon's outer ring; pick the ring with the most points (the main body).
    ring = max((p[0] for p in polys), key=len)
    cx, cy = _ring_centroid(ring)
    if _inside((cx, cy), ring):                # centre is inside: use it
        return [round(cy, 5), round(cx, 5)]    # note: output is [lat, lon] (y, x)
    # Centre is outside: find where a horizontal line at height cy crosses the outline...
    xs = sorted(
        (x1 - x0) * (cy - y0) / (y1 - y0) + x0
        for (x0, y0), (x1, y1) in zip(ring, ring[1:]) if (y0 > cy) != (y1 > cy)
    )
    if len(xs) >= 2:       # concave shape: middle of the widest horizontal chord through the centroid
        # ...pair crossings up (in, out, in, out...) and take the widest inside stretch.
        lo, hi = max(zip(xs[0::2], xs[1::2]), key=lambda c: c[1] - c[0])
        return [round(cy, 5), round((lo + hi) / 2, 5)]
    return [round(ring[0][1], 5), round(ring[0][0], 5)]   # last resort: first corner
 
 
# ---------- Endpoint ----------
 
# Called like:  GET /api/map/airspace?south=47&north=49&west=10&east=12
# FastAPI reads the four numbers from the URL and passes them in as arguments;
# `: float` makes it check/convert them automatically.
@router.get("/api/map/airspace")
def map_airspace(south: float, north: float, west: float, east: float):
    """Return the airspaces that overlap the visible map rectangle (south/north/west/east in degrees)."""
    with get_conn() as conn:
        _ensure(conn)
        # Rectangle-overlap test using each airspace's bounding box: two rectangles
        # overlap when each one's far edge is beyond the other's near edge.
        # Note: LIMIT is applied BEFORE the type filter below, so on a very crowded
        # map some displayable airspaces could be cut off. LIMIT * 2 is a buffer.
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
        if r["type"] not in SHOWN_TYPES:       # hide types we deliberately exclude
            continue
        # "Other" (type 0) is only shown if it has a real class A-F (numbers 0-5).
        if r["type"] == 0 and cls not in (0, 1, 2, 3, 4, 5):
            continue
        geom = json.loads(r["geometry"])       # stored JSON text -> Python dict
        items.append({
            "id": r["id"], "name": r["name"], "country": r["country"],
            "type": r["type"], "type_name": TYPE_NAMES.get(r["type"], f"Type {r['type']}"),
            "class": CLASS_LETTER.get(cls),    # None if class missing/unknown
            "activity": r["activity"],
            "lower": fmt_limit(r["lower_value"], r["lower_unit"], r["lower_datum"]),   # text for display
            "upper": fmt_limit(r["upper_value"], r["upper_unit"], r["upper_datum"]),
            "lower_ft": to_ft(r["lower_value"], r["lower_unit"]),                      # number for filtering
            "upper_ft": to_ft(r["upper_value"], r["upper_unit"]),
            "notam": bool(r["by_notam"]), "on_request": bool(r["on_request"]),
            "freq": json.loads(r["frequencies"] or "[]")[:3],   # only the first 3 frequencies
            "label": label_point(geom), "geometry": geom,
        })
    return {
        "count": min(len(items), LIMIT),
        "truncated": len(items) > LIMIT,       # tells the map "there were more than we sent"
        "imported_at": stamp["value"] if stamp else None,
        "airspaces": items[:LIMIT],            # [:LIMIT] = keep at most LIMIT items
    }
 
 
# Runs only when started directly: python -m app.airspace de gb
# sys.argv[0] is the script name, so [1:] gives just the country codes.
if __name__ == "__main__":
    main(sys.argv[1:])


FIR_TYPE = 10   # verify with the query above

def _in_polygon(pt, rings):
    """True if pt is inside a polygon: inside the outer ring and not inside any hole."""
    return _inside(pt, rings[0]) and not any(_inside(pt, hole) for hole in rings[1:])


def fir_for_point(conn, lat, lon):
    """Return the FIR containing a coordinate as {"fir_name", "country"}, or None."""
    # Cheap pre-filter: only FIRs whose bounding box contains the point.
    rows = conn.execute(
        """SELECT name, country, geometry FROM airspaces
           WHERE type = ? AND min_lat <= ? AND max_lat >= ? AND min_lon <= ? AND max_lon >= ?""",
        (FIR_TYPE, lat, lat, lon, lon),
    ).fetchall()
    for r in rows:
        geom = json.loads(r["geometry"])
        polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]
        if any(_in_polygon((lon, lat), p) for p in polys):   # ring points are [lon, lat]
            return {"fir_name": r["name"], "country": r["country"]}
    return None