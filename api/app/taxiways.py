"""taxiways.py - taxiways, aprons and runway exits from OpenStreetMap (via the Overpass API).
 
Everything is converted to "runway coordinates": s = metres along the runway from the 'le' end,
c = metres across it (positive = left of travel, le -> he).
 
Big picture of what this file does, in order:
  1. Download OSM ways (lines) tagged taxiway/taxilane/apron/runway around an airport (Overpass).
  2. Cache the result in SQLite for 30 days so we don't hammer the free service.
  3. Project lat/lon into flat metres (x east, y north), which makes geometry simple.
  4. For each runway, work out which taxiways join it and where (junctions).
  5. For single-runway airports, also build a clipped "airfield picture" in runway coordinates.
  6. Expose it through two endpoints at the bottom.
 
Geometry vocabulary used below:
  * "polyline" = a list of points joined by straight lines (a road).
  * "polygon"  = a closed polyline (an apron outline).
  * a point is a tuple (x, y) in metres, or (s, c) in runway coordinates.
"""
import json
import math
import re                               # re: regular expressions (text pattern matching)
import time
import urllib.parse
import urllib.request
from collections import Counter         # Counter: counts how often each item occurs
from datetime import datetime, timezone
 
from fastapi import APIRouter, HTTPException
 
from .db import get_conn
 
# Bundle of this file's endpoints; main.py attaches it with include_router().
router = APIRouter()
 
# Two public Overpass servers: if the first fails we try the second.
OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
CACHE_TTL_S = 30 * 24 * 3600   # how long cached OSM data is trusted: 30 days in seconds
CACHE_VERSION = 2          # bump when the cached data format changes
ARM_R = 220                # how far (m) an exit road is followed away from the runway
ALONG_PAD = 250            # airfield view: metres shown beyond each runway end
ACROSS_MAX = 600           # airfield view: metres shown either side of the runway
 
# Spoken taxiway names -> letters, e.g. OSM may say "Foxtrot" instead of "F".
NATO = {
    "ALPHA": "A", "ALFA": "A", "BRAVO": "B", "CHARLIE": "C", "DELTA": "D", "ECHO": "E",
    "FOXTROT": "F", "GOLF": "G", "HOTEL": "H", "INDIA": "I", "JULIET": "J", "JULIETT": "J",
    "KILO": "K", "LIMA": "L", "MIKE": "M", "NOVEMBER": "N", "OSCAR": "O", "PAPA": "P",
    "QUEBEC": "Q", "ROMEO": "R", "SIERRA": "S", "TANGO": "T", "UNIFORM": "U", "VICTOR": "V",
    "WHISKEY": "W", "XRAY": "X", "X-RAY": "X", "YANKEE": "Y", "ZULU": "Z",
}
 
 
# ---------- Overpass + cache ----------
 
def fetch_overpass(south, west, north, east):
    """Ask the Overpass API for all taxiway/taxilane/apron/runway lines in a bounding box.
 
    Returns the raw list of OSM "elements".
    """
    # Overpass has its own query language. Reading it:
    #   [out:json][timeout:40]   -> answer as JSON, give up after 40 s
    #   way["aeroway"~"^(...)$"](bbox) -> every "way" whose aeroway tag matches one of the four values
    #   out geom;                -> include the coordinates of each way
    return run_overpass(
        "[out:json][timeout:40];("
        f'way["aeroway"~"^(taxiway|taxilane|apron|runway)$"]({south},{west},{north},{east});'
        ");out geom;"
    )
 
 
def run_overpass(query, timeout=60):
    """Send a query to Overpass and return its "elements". Raises RuntimeError if every server fails."""
    body = urllib.parse.urlencode({"data": query}).encode()   # form-encode, then to bytes (makes it a POST)
    last_err = None
    for url in OVERPASS_URLS:             # try each mirror in turn
        try:
            req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))["elements"]
        except Exception as e:  # try the next mirror
            last_err = e
    raise RuntimeError(str(last_err))
 
 
def slim(elements):
    """Keep only what we need, to keep the cache small.
 
    Reduces each OSM way to: type of aeroway, ref (designator), name, and a
    list of [lat, lon] points. Drops everything else (other tags, node IDs...).
    """
    out = []
    for el in elements:
        if el.get("type") != "way":       # ignore anything that is not a line
            continue
        tags = el.get("tags", {})
        geom = [[g["lat"], g["lon"]] for g in el.get("geometry", [])]
        if len(geom) < 2:                 # a line needs at least two points
            continue
        out.append(
            {
                "aeroway": tags.get("aeroway"),
                "ref": (tags.get("ref") or "").strip(),     # `or ""` guards against a missing tag
                "name": (tags.get("name") or "").strip(),
                "geometry": geom,
            }
        )
    return out
 
 
def label_from(ref, name):
    """Taxiway designator from OSM tags: ref first, then a name like 'Foxtrot' or 'Taxiway F'."""
    ref = (ref or "").strip()
    if ref:                               # the proper tag wins
        return ref
    name = (name or "").strip()
    if not name:
        return ""
    up = name.upper()
    # Regex 1: optional "TAXIWAY"/"TWY", then 1-2 letters and up to 2 digits ("F", "TWY A12").
    m = re.match(r"^(?:TAXIWAY|TWY)?\s*([A-Z]{1,2}\d{0,2})$", up)
    if m:
        return m.group(1)                 # group(1) = the part in the first ( )
    # Regex 2: a spoken word with an optional number ("Foxtrot 2"); look it up in NATO.
    m = re.match(r"^(?:TAXIWAY\s+)?([A-Z\-]+?)(?:\s+(\d{1,2}))?$", up)
    if m and m.group(1) in NATO:
        return NATO[m.group(1)] + (m.group(2) or "")
    return name if len(name) <= 4 else ""  # short names are probably designators; long ones are not
 
 
def natural(s):
    """Sort key for 'natural' ordering: A, A1, A2, A10, B (not A, A1, A10, A2).
 
    Splits the text into digit and non-digit chunks; digits become numbers so they compare numerically.
    Use as: sorted(labels, key=natural)
    """
    return [int(t) if t.isdigit() else t.upper() for t in re.split(r"(\d+)", s)]
 
 
# ---------- Geometry ----------
 
def norm_rwy(s):
    """'08L' and '8L' should match."""
    s = (s or "").strip().upper()
    while len(s) > 1 and s[0] == "0" and s[1].isdigit():   # strip leading zeros
        s = s[1:]
    return s
 
 
def bearing(p, q):
    """Compass-style direction (degrees, 0-360) from point p to point q.
 
    Points are (x east, y north), so atan2(dx, dy) gives angle clockwise from north.
    """
    return math.degrees(math.atan2(q[0] - p[0], q[1] - p[1])) % 360
 
 
def ang_diff(a, b):
    """Smallest difference between two angles, 0-180 (handles wrap-around: 350 vs 10 = 20)."""
    d = abs(a - b) % 360
    return min(d, 360 - d)
 
 
def runway_axis(rw, osm_runways, proj):
    """Return (p1, p2, source) in metres, oriented so p1 is the 'le' end, or None.
 
    Prefers the runway line drawn in OpenStreetMap (usually more accurate);
    falls back to the end coordinates from OurAirports. `proj` converts
    lat/lon to metres. `source` says which one was used.
    """
    want = {norm_rwy(rw["le_ident"]), norm_rwy(rw["he_ident"])}    # e.g. {"8L", "26R"}
    le_hdg = rw["le_heading_deg_true"]
    has_coords = all(
        rw[k] is not None
        for k in ("le_latitude_deg", "le_longitude_deg", "he_latitude_deg", "he_longitude_deg")
    )
    for w in osm_runways:
        refs = {norm_rwy(x) for x in w["ref"].split("/")}          # OSM writes "08L/26R"
        if refs == want:                                           # this OSM line is our runway
            pts = [proj(lat, lon) for lat, lon in w["geometry"]]
            p1, p2 = pts[0], pts[-1]                               # first and last point
            # OSM draws the line in either direction, so make sure p1 really is the "le" end:
            if le_hdg is not None:
                # Use the known heading: if the line points the opposite way, swap.
                if ang_diff(bearing(p1, p2), le_hdg) > 90:
                    p1, p2 = p2, p1
            elif has_coords:
                # No heading: whichever end is closer to the known le coordinate is p1.
                le = proj(rw["le_latitude_deg"], rw["le_longitude_deg"])
                if math.dist(p1, le) > math.dist(p2, le):
                    p1, p2 = p2, p1
            return p1, p2, "OpenStreetMap"
    if has_coords:                                                 # fallback: OurAirports ends
        return (
            proj(rw["le_latitude_deg"], rw["le_longitude_deg"]),
            proj(rw["he_latitude_deg"], rw["he_longitude_deg"]),
            "OurAirports",
        )
    return None
 
 
def _pt_seg(p, a, b):
    """Distance from point p to the line SEGMENT a-b (not the infinite line)."""
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy                                # squared segment length
    # t = how far along the segment the closest point is (0 = at a, 1 = at b), clamped to 0..1
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2))
    return math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy))
 
 
def _ccw(a, b, c):
    """Cross-product test: sign tells which side of line a->b the point c is on.
 
    Positive/negative = left/right (or the reverse), 0 = exactly on the line.
    Used to detect whether two segments cross.
    """
    return (c[1] - a[1]) * (b[0] - a[0]) - (b[1] - a[1]) * (c[0] - a[0])
 
 
def seg_seg_dist(p, q, a, b):
    """Shortest distance between segment p-q and segment a-b (0 if they cross)."""
    # If a and b are on opposite sides of p-q AND p and q are on opposite sides of a-b, they cross.
    if _ccw(p, q, a) * _ccw(p, q, b) < 0 and _ccw(a, b, p) * _ccw(a, b, q) < 0:
        return 0.0  # they cross
    # Otherwise the closest approach is at one of the four endpoints.
    return min(_pt_seg(p, a, b), _pt_seg(q, a, b), _pt_seg(a, p, q), _pt_seg(b, p, q))
 
 
def polyline_dist(pts, a, b):
    """Shortest distance between a polyline (list of points) and the segment a-b."""
    best = float("inf")                                   # start with "infinitely far"
    for p, q in zip(pts, pts[1:]):                        # each piece of the polyline
        best = min(best, seg_seg_dist(p, q, a, b))
    return best
 
 
def clip_segment(a, b, box):
    """Cut the segment a-b to a rectangle (Liang-Barsky algorithm).
 
    box = (xmin, xmax, ymin, ymax). Returns the part inside as (start, end),
    or None if the segment is entirely outside.
    """
    xmin, xmax, ymin, ymax = box
    x0, y0 = a
    x1, y1 = b
    dx, dy = x1 - x0, y1 - y0
    t0, t1 = 0.0, 1.0                  # the visible part is from t0 to t1 along the segment
    # Check each of the 4 box edges in turn, shrinking [t0, t1] as needed.
    for p, q in ((-dx, x0 - xmin), (dx, xmax - x0), (-dy, y0 - ymin), (dy, ymax - y0)):
        if p == 0:                     # segment parallel to this edge
            if q < 0:                  # ...and outside it: nothing visible
                return None
        else:
            r = q / p
            if p < 0:                  # segment is entering the box through this edge
                if r > t1:
                    return None
                t0 = max(t0, r)
            else:                      # segment is leaving the box through this edge
                if r < t0:
                    return None
                t1 = min(t1, r)
    return (x0 + t0 * dx, y0 + t0 * dy), (x0 + t1 * dx, y0 + t1 * dy)
 
 
def clip_polyline(pts, box):
    """Clip a polyline to a rectangle. Returns a LIST of runs (a road can leave and re-enter the box)."""
    runs, cur = [], []
    for a, b in zip(pts, pts[1:]):
        seg = clip_segment(a, b, box)
        if seg is None:                       # this piece is outside: close the current run
            if len(cur) >= 2:
                runs.append(cur)
            cur = []
            continue
        p, q = seg
        if cur and math.dist(cur[-1], p) < 0.5:   # continues from where the last piece ended
            cur.append(q)
        else:                                     # a new, separate run starts
            if len(cur) >= 2:
                runs.append(cur)
            cur = [p, q]
    if len(cur) >= 2:
        runs.append(cur)
    return runs
 
 
def clip_polygon(pts, box):
    """Sutherland-Hodgman clip of a polygon to a rectangle.
 
    Clips against one box edge at a time. For each corner of the polygon:
    keep it if inside; add intersection points where the outline crosses the edge.
    """
    xmin, xmax, ymin, ymax = box
 
    def x_int(a, b, x):
        """Point where segment a-b crosses the vertical line at x."""
        t = (x - a[0]) / (b[0] - a[0])
        return (x, a[1] + t * (b[1] - a[1]))
 
    def y_int(a, b, y):
        """Point where segment a-b crosses the horizontal line at y."""
        t = (y - a[1]) / (b[1] - a[1])
        return (a[0] + t * (b[0] - a[0]), y)
 
    # For each of the 4 edges: (is this point on the inside?, where does a segment cross the edge?)
    # `lambda` = a tiny one-line function.
    edges = [
        (lambda p: p[0] >= xmin, lambda a, b: x_int(a, b, xmin)),
        (lambda p: p[0] <= xmax, lambda a, b: x_int(a, b, xmax)),
        (lambda p: p[1] >= ymin, lambda a, b: y_int(a, b, ymin)),
        (lambda p: p[1] <= ymax, lambda a, b: y_int(a, b, ymax)),
    ]
    out = list(pts)
    for inside, inter in edges:
        src, out = out, []                    # last round's output is this round's input
        if not src:
            break
        for i, cur in enumerate(src):
            prev = src[i - 1]                 # i = 0 wraps to the last point, closing the polygon
            if inside(cur):
                if not inside(prev):          # entering: add the crossing point first
                    out.append(inter(prev, cur))
                out.append(cur)
            elif inside(prev):                # leaving: add the crossing point
                out.append(inter(prev, cur))
    return out
 
 
def dedupe(pts):
    """Remove consecutive duplicate points (rounding can create repeats)."""
    out = []
    for p in pts:
        if not out or p != out[-1]:
            out.append(p)
    return out
 
 
# ---------- Runway exits ----------
 
def far_c(pts):
    """The 'across' (c) value of the point furthest from the runway centreline."""
    return max(pts, key=lambda p: abs(p[1]))[1]
 
 
def outward_arms(rel, best, leave):
    """From the node nearest the runway centreline, follow the taxiway outwards in both directions.
 
    rel   = taxiway points in runway coordinates [(s, c), ...]
    best  = index of the point closest to the centreline (the junction)
    leave = how far from the centreline an arm must get to count as really leaving the runway
    Returns a list of arms (each a list of points), at most two (one per direction).
    """
    n = len(rel)
    arms = []
    for step in (-1, 1):                      # walk backwards, then forwards along the way
        pts = [rel[best]]
        k = best + step
        while 0 <= k < n:
            pts.append(rel[k])
            if abs(rel[k][1]) >= ARM_R:       # far enough away: stop following
                break
            k += step
        if len(pts) >= 2 and abs(far_c(pts)) > leave:
            arms.append(pts)
    return arms
 
 
def find_junctions(p1, p2, width_m, taxiways):
    """Where do named taxiways join or cross the runway? Returns (length, junctions, rejected).
 
    p1, p2   = runway ends in metres; width_m = runway width
    taxiways = list of {"label", "pts"} dicts
    junctions = accepted joins, sorted along the runway
    rejected  = taxiways considered but dropped, each with a human-readable reason
    """
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    length = math.hypot(dx, dy)
    if length < 100:                          # too short to be a meaningful runway
        return length, [], []
    ux, uy = dx / length, dy / length         # unit vector ALONG the runway
    nx, ny = -uy, ux  # left of travel (le -> he)   # unit vector ACROSS (to the left)
    edge = width_m / 2                        # runway edge distance from the centreline
    # Distance thresholds (metres from centreline), all relative to the runway edge:
    zone, connect, leave = edge + 60, edge + 35, edge + 15
    #   zone    = how close a taxiway point must be to be looked at at all
    #   connect = a taxiway must come at least this close to count as joining
    #   leave   = an arm must reach beyond this to count as an actual exit
 
    found, rejected = [], []
    for tw in taxiways:
        rel = []
        for x, y in tw["pts"]:
            rx, ry = x - p1[0], y - p1[1]
            # Dot products convert (x, y) to runway coordinates: (along, across).
            rel.append((rx * ux + ry * uy, rx * nx + ry * ny))  # (along, across)
        n = len(rel)
        # True for each point that lies within the zone around the runway.
        inside = [(-40 <= s <= length + 40 and abs(c) <= zone) for s, c in rel]
 
        i = 0
        while i < n:
            # Find a consecutive run of "inside" points (i..j): one visit of the taxiway to the runway.
            if not inside[i]:
                i += 1
                continue
            j = i
            while j + 1 < n and inside[j + 1]:
                j += 1
            run = list(range(i, j + 1))
            i = j + 1
 
            along = [rel[k][0] for k in run]
            across = [abs(rel[k][1]) for k in run]
            # Rejection test 1: never gets close enough to touch the runway edge.
            if min(across) > connect:
                rejected.append({"ref": tw["label"], "why": f"its nearest point is {round(min(across))} m from the runway centreline, so it never reaches the runway edge"})
                continue
            # Rejection test 2: long in the 'along' direction but barely changes 'across' = a parallel taxiway.
            if max(along) - min(along) > 160 and max(across) - min(across) < 25:
                rejected.append({"ref": tw["label"], "why": "it runs alongside the runway instead of joining it"})
                continue
            best = min(run, key=lambda k: abs(rel[k][1]))     # the point nearest the centreline
            arms = outward_arms(rel, best, leave)
            if not arms:
                rejected.append({"ref": tw["label"], "why": "no road leaves the runway area from the joining point"})
                continue
            # Which side(s) of the runway do the arms go to?
            sides = {"left" if far_c(a) > 0 else "right" for a in arms}
            side = "both" if len(sides) == 2 else next(iter(sides))
            found.append(
                {
                    "ref": tw["label"],
                    "side": side,
                    "s": rel[best][0],
                    "arms": [[[round(s), round(c)] for s, c in a] for a in arms],
                }
            )
 
    found.sort(key=lambda j: j["s"])          # order along the runway, le -> he
    # Merge duplicates: the same taxiway, same side, within 40 m is probably split OSM ways.
    merged = []
    for j in found:
        if any(
            m["ref"] == j["ref"] and m["side"] == j["side"] and abs(m["s"] - j["s"]) < 40
            for m in merged
        ):
            continue
        merged.append(j)
    return length, merged, rejected
 
 
# ---------- Full airfield (single-runway airports) ----------
 
def build_airfield(p1, p2, length, width_m, source, ways, aprons):
    """Build the whole-airfield picture in runway coordinates, clipped to a viewing box.
 
    Returns taxiway runs, apron polygons, the extent (bounding box) of everything
    drawn, and the list of taxiway labels - ready for the front end to draw.
    """
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    ux, uy = dx / length, dy / length
    nx, ny = -uy, ux
 
    def rc(p):
        """Convert a metric point (x, y) to runway coordinates (s, c)."""
        rx, ry = p[0] - p1[0], p[1] - p1[1]
        return (rx * ux + ry * uy, rx * nx + ry * ny)
 
    # The visible window: a bit beyond each runway end, and ACROSS_MAX each side.
    box = (-ALONG_PAD, length + ALONG_PAD, -ACROSS_MAX, ACROSS_MAX)
    ext = [-60.0, length + 60.0, -width_m / 2 - 10, width_m / 2 + 10]  # s_min, s_max, c_min, c_max
 
    def grow(s, c):
        """Stretch the extent list so it includes the point (s, c)."""
        ext[0] = min(ext[0], s)
        ext[1] = max(ext[1], s)
        ext[2] = min(ext[2], c)
        ext[3] = max(ext[3], c)
 
    tw_out = []
    for w in ways:
        runs_out = []
        for run in clip_polyline([rc(p) for p in w["pts"]], box):
            r = dedupe([[round(s), round(c)] for s, c in run])   # whole metres are plenty
            if len(r) >= 2:
                runs_out.append(r)
                for s, c in r:
                    grow(s, c)
        if runs_out:
            tw_out.append({"label": w["label"], "kind": w["aeroway"], "runs": runs_out})
 
    ap_out = []
    for poly in aprons:
        clipped = clip_polygon([rc(p) for p in poly], box)
        if len(clipped) < 3:                  # a polygon needs 3+ points
            continue
        r = dedupe([[round(s), round(c)] for s, c in clipped])
        if len(r) < 3:
            continue
        if len(r) > 800:                      # too detailed: keep every n-th point
            r = r[:: math.ceil(len(r) / 800)]
        ap_out.append(r)
        for s, c in r:
            grow(s, c)
 
    # Unique, naturally sorted list of taxiway names to show in a legend.
    labels = sorted({t["label"] for t in tw_out if t["kind"] == "taxiway" and t["label"]}, key=natural)
    return {
        "length_m": round(length),
        "width_m": round(width_m),
        "axis_source": source,
        "extent": {                           # +/-20 m margin around everything drawn
            "s_min": round(ext[0] - 20), "s_max": round(ext[1] + 20),
            "c_min": round(ext[2] - 20), "c_max": round(ext[3] + 20),
        },
        "taxiways": tw_out,
        "aprons": ap_out,
        "labels": labels,
    }
 
 
# ---------- Shared loading ----------
 
def _context(code, refresh):
    """Load everything both endpoints need: airport, runways, and OSM data (cached or fresh).
 
    code    = ICAO/IATA code from the URL
    refresh = True forces a new download, ignoring the cache
    Raises HTTPException: 404 unknown airport, 422 no coordinates, 502 Overpass failed.
    NOTE: the airport lookup SQL is the same as in main.py's get_airport; a shared
    helper in db.py would remove that duplicate.
    """
    code = code.strip().upper()
    with get_conn() as conn:
        # The cache table: one row per airport holding when we fetched and the JSON payload.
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
 
    # Collect every known coordinate of this airport (centre + all runway ends)...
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
    # ...and make a search box around them (~2 km north/south, ~2 km east/west margin).
    south, north = min(lats) - 0.02, max(lats) + 0.02
    west, east = min(lons) - 0.03, max(lons) + 0.03
 
    now = int(time.time())                    # current time in seconds
    elements, fetched_at = None, now
    stale = None                              # an old copy, for when the download fails
    if cached:
        try:
            payload = json.loads(cached["payload"])
            # Ignore caches written by an older data format (see CACHE_VERSION).
            if isinstance(payload, dict) and payload.get("v") == CACHE_VERSION:
                stale = payload["elements"]
                # Use the cache directly only if no refresh was asked for and it is younger than the TTL.
                if not refresh and now - cached["fetched_at"] < CACHE_TTL_S:
                    elements, fetched_at = stale, cached["fetched_at"]
        except ValueError:                    # corrupt JSON: fall through and re-download
            pass
    if elements is None:                      # no usable cache: download and store
        try:
            elements = slim(fetch_overpass(south, west, north, east))
        except Exception as e:
            if stale is None:
                raise HTTPException(
                    status_code=502, detail=f"Could not get data from the OpenStreetMap Overpass service: {e}"
                )
            elements, fetched_at = stale, cached["fetched_at"]     # old taxiways are better than none
        else:
            with get_conn() as conn:
                conn.execute(
                    "INSERT OR REPLACE INTO osm_cache VALUES (?,?,?)",
                    (ident, fetched_at, json.dumps({"v": CACHE_VERSION, "elements": elements})),
                )
    return {
        "ident": ident, "runways": runways, "elements": elements,
        "fetched_at": fetched_at, "lats": lats, "lons": lons,
    }
 
 
def _projection(ctx):
    """Build the local flat-map conversion for an airport: returns (proj, unproj).
 
    A flat approximation is accurate enough over a few km. It centres on the
    average coordinate (lat0, lon0); one degree of longitude is shorter the
    further you are from the equator (hence the cosine). 111320 and 110540 are
    metres per degree of longitude (at the equator) and latitude.
      proj(lat, lon)   -> (x east in m, y north in m)
      unproj(x, y)     -> (lat, lon)   (the inverse)
    Refinement: this logic used to be written twice (in _prepare and _unproj);
    now both come from this single function.
    """
    lats, lons = ctx["lats"], ctx["lons"]
    lat0, lon0 = sum(lats) / len(lats), sum(lons) / len(lons)
    kx, ky = 111320.0 * math.cos(math.radians(lat0)), 110540.0
 
    def proj(lat, lon):
        return ((lon - lon0) * kx, (lat - lat0) * ky)
 
    def unproj(x, y):
        return (lat0 + y / ky, lon0 + x / kx)
 
    return proj, unproj
 
 
def _prepare(ctx, proj):
    """Turn the loaded data into metric geometry: returns (ways, aprons, axes).
 
    ways   = taxiways/taxilanes with label and points in metres
    aprons = apron polygons in metres
    axes   = list of (runway row, axis) where axis comes from runway_axis()
    """
    elements = ctx["elements"]
    # Runway lines from OSM that have a ref (e.g. "08/26") so they can be matched.
    osm_runways = [e for e in elements if e["aeroway"] == "runway" and e["ref"]]
    ways, aprons = [], []
    for e in elements:
        if e["aeroway"] in ("taxiway", "taxilane"):
            ways.append(
                {
                    "aeroway": e["aeroway"],
                    "label": label_from(e["ref"], e["name"]),
                    "pts": [proj(a, b) for a, b in e["geometry"]],
                }
            )
        elif e["aeroway"] == "apron":
            aprons.append([proj(a, b) for a, b in e["geometry"]])
    axes = [(rw, runway_axis(rw, osm_runways, proj)) for rw in ctx["runways"]]
    return ways, aprons, axes
 
 
def _width(rw):
    """Runway width in metres; assumes 150 ft if the data has none."""
    return (rw["width_ft"] or 150) * 0.3048
 
 
def _source(ctx):
    """The attribution block for OpenStreetMap data (required by its licence) with fetch time."""
    return {
        "name": "OpenStreetMap contributors (via Overpass API)",
        "url": "https://www.openstreetmap.org/copyright",
        "retrieved_at": datetime.fromtimestamp(ctx["fetched_at"], timezone.utc).isoformat(timespec="seconds"),
    }
 
 
def _airfield_for(axes, ways, aprons):
    """Build the airfield picture, but only for airports with exactly ONE usable runway.
 
    (With several runways the single runway-based coordinate system no longer makes sense.)
    Returns None otherwise.
    """
    if len(axes) == 1 and axes[0][1] is not None:
        rw, (p1, p2, source) = axes[0]
        length = math.dist(p1, p2)
        if length >= 100:
            return build_airfield(p1, p2, length, _width(rw), source, ways, aprons)
    return None
 
 
# ---------- Endpoints ----------
 
# Called like: GET /api/airports/EDDM/taxiways   (add ?refresh=true to bypass the cache)
@router.get("/api/airports/{code}/taxiways")
def airport_taxiways(code: str, refresh: bool = False):
    """Main endpoint: per-runway taxiway junctions, plus the airfield picture if single-runway."""
    ctx = _context(code, refresh)
    proj, unproj = _projection(ctx)
    ways, aprons, axes = _prepare(ctx, proj)
    # Only named taxiways (not taxilanes/unnamed) are used to detect junctions.
    labelled = [w for w in ways if w["aeroway"] == "taxiway" and w["label"]]
 
    out = []
    for rw, axis in axes:
        entry = {
            "le_ident": rw["le_ident"], "he_ident": rw["he_ident"],
            "length_m": None, "axis_source": None, "axis": None, "junctions": [], "note": None,
        }
        if axis is None:
            entry["note"] = "No runway coordinates available."
        else:
            p1, p2, source = axis
            length, juncs, _ = find_junctions(p1, p2, _width(rw), labelled)   # `_` = ignore the rejected list
            entry["length_m"] = round(length)
            entry["axis_source"] = source
            # `*unproj(*p1)`: the star unpacks the (x, y) tuple into two arguments.
            entry["axis"] = {"le": [round(v, 6) for v in unproj(*p1)], "he": [round(v, 6) for v in unproj(*p2)]}
            for j in juncs:
                s = min(max(j["s"], 0), length)        # clamp into 0..length
                entry["junctions"].append(
                    {
                        "ref": j["ref"], "side": j["side"],
                        "distance_from_le_m": round(s),
                        "distance_to_he_m": round(length - s),
                        "arms": j["arms"],
                    }
                )
        out.append(entry)
 
    return {
        "airport": ctx["ident"],
        "source": _source(ctx),
        "runways": out,
        "airfield": _airfield_for(axes, ways, aprons),
    }
 
 
@router.get("/api/airports/{code}/taxiways/check")
def airport_taxiways_check(code: str):
    """Double-check report: what does OSM have, and why is each taxiway on or off the diagram?"""
    ctx = _context(code, False)               # never forces a refresh
    proj, _ = _projection(ctx)                # we only need proj here
    ways, aprons, axes = _prepare(ctx, proj)
    taxi = [w for w in ways if w["aeroway"] == "taxiway"]
    named = [w for w in taxi if w["label"]]
    per_label = Counter(w["label"] for w in named)    # e.g. {"A": 3, "B": 1}: OSM ways per designator
 
    runways_out = []
    for rw, axis in axes:
        entry = {
            "runway": f'{rw["le_ident"]}/{rw["he_ident"]}',
            "le_ident": rw["le_ident"], "he_ident": rw["he_ident"],
            "touching": [], "rejected": [], "nearest": {},
        }
        if axis is not None:
            p1, p2, _ = axis
            length, juncs, rejected = find_junctions(p1, p2, _width(rw), named)
            entry["touching"] = [
                {"ref": j["ref"], "distance_from_le_m": round(min(max(j["s"], 0), length))} for j in juncs
            ]
            # Remove duplicate (taxiway, reason) pairs from the rejected list.
            seen = set()
            for x in rejected:
                key = (x["ref"], x["why"])
                if key not in seen:
                    seen.add(key)
                    entry["rejected"].append(x)
            # Closest approach of each named taxiway to the runway centreline.
            nearest = {}
            for w in named:
                d = polyline_dist(w["pts"], p1, p2)
                if w["label"] not in nearest or d < nearest[w["label"]]:
                    nearest[w["label"]] = d
            entry["nearest"] = {k: round(v) for k, v in nearest.items()}
        runways_out.append(entry)
 
    af = _airfield_for(axes, ways, aprons)
    return {
        "airport": ctx["ident"],
        "retrieved_at": _source(ctx)["retrieved_at"],
        "osm": {
            "named_ways": len(named),
            "unnamed_ways": len(taxi) - len(named),
            "labels": sorted(per_label, key=natural),
            "ways_per_label": dict(per_label),
        },
        "airfield_labels": af["labels"] if af else None,
        "runways": runways_out,
    }