"""mapdata.py - the airports shown on the Map tab: what is in view, filtered by zoom level.
 
The idea: when the map is zoomed far out you only want big airports (otherwise
thousands of dots), and as you zoom in progressively more airfields appear.
"""
from fastapi import APIRouter
 
from .db import get_conn
 
# A router bundles this file's endpoints; main.py attaches it with include_router().
router = APIRouter()
# Maximum number of airports returned per request (keeps responses small and the map fast).
LIMIT = 500
 
# A piece of SQL used in ORDER BY: turns the airport type into a sort rank,
# so when the LIMIT cuts the list, the most important airports survive.
# CASE ... WHEN ... THEN ... ELSE ... END is SQL's "if / elif / else".
# 0 = large (first), 1 = medium, 2 = everything else.
RANK = "CASE type WHEN 'large_airport' THEN 0 WHEN 'medium_airport' THEN 1 ELSE 2 END"
 
 
def _where(zoom: int) -> str:
    """Return the SQL filter text (a WHERE condition) that suits a zoom level.
 
    Lower zoom number = further out. Edit the thresholds (5, 7, 9) or the
    conditions to change which airports appear at which zoom.
    This returns a fixed string chosen by us, never user text, so inserting it
    into the query below is safe.
    """
    if zoom <= 5:    # whole-continent view: major airports only
        return "type = 'large_airport' AND iata_code IS NOT NULL"
    if zoom <= 7:    # large, plus medium airports with scheduled service
        return "(type = 'large_airport' OR (type = 'medium_airport' AND scheduled_service = 'yes'))"
    if zoom <= 9:    # all large and medium, plus small ones with scheduled service
        return "(type IN ('large_airport', 'medium_airport') OR (type = 'small_airport' AND scheduled_service = 'yes'))"
    return "type IN ('large_airport', 'medium_airport', 'small_airport')"   # zoomed in: everything
 
 
# Called like: GET /api/map/airports?south=47&north=49&west=10&east=12&zoom=8
# FastAPI reads the values from the URL and converts them to the annotated types.
# `zoom: int = 6` means zoom is optional and defaults to 6.
@router.get("/api/map/airports")
def map_airports(south: float, north: float, west: float, east: float, zoom: int = 6):
    """Return the airports inside the visible map rectangle, filtered for this zoom level."""
    # Clamp the rectangle to valid coordinates (latitude -90..90, longitude -180..180),
    # because a map dragged around the world can report values outside those ranges.
    # sorted(...) puts the two latitudes in order so south <= north even if swapped.
    south, north = sorted((max(-90.0, south), min(90.0, north)))
    west, east = max(-180.0, west), min(180.0, east)
    with get_conn() as conn:
        # Make sure there is an index on latitude so the BETWEEN search is fast.
        # Harmless if it already exists, but it runs on every request;
        # it could move into the SCHEMA in db.py so it only runs once.
        conn.execute("CREATE INDEX IF NOT EXISTS idx_airports_lat ON airports(latitude_deg)")
        # The f-string inserts our own safe text pieces ({_where(zoom)} and {RANK});
        # the user-supplied numbers go through "?" placeholders instead.
        # ORDER BY: biggest type first, then airports with an IATA code, then
        # ones with airline service, then alphabetical by name.
        # (iata_code IS NOT NULL) is 1/0 in SQLite, so DESC puts the 1s first.
        rows = conn.execute(
            f"""SELECT ident, icao_code, iata_code, name, municipality, iso_country, type,
                       scheduled_service, latitude_deg, longitude_deg
                FROM airports
                WHERE latitude_deg BETWEEN ? AND ? AND longitude_deg BETWEEN ? AND ?
                  AND {_where(zoom)}
                ORDER BY {RANK}, (iata_code IS NOT NULL) DESC, (scheduled_service = 'yes') DESC, name
                LIMIT ?""",
            (south, north, west, east, LIMIT),
        ).fetchall()
    return {
        "zoom": zoom,
        # If we got exactly LIMIT rows there are probably more; the front end can warn the user.
        "truncated": len(rows) >= LIMIT,
        # List comprehension: build one small dictionary per database row,
        # renaming columns to the short names the JavaScript uses (e.g. municipality -> city).
        "airports": [
            {
                "ident": r["ident"], "icao": r["icao_code"], "iata": r["iata_code"],
                "name": r["name"], "city": r["municipality"], "country": r["iso_country"],
                "type": r["type"], "scheduled": r["scheduled_service"] == "yes",   # text 'yes' -> True/False
                "lat": r["latitude_deg"], "lon": r["longitude_deg"],
            }
            for r in rows
        ],
    }