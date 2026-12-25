"""Nearest airports that have a TAF, for the 'nearby TAFs' drop-down on the TAF tab.

Which airports have a TAF comes from the Aviation Weather Center's cache of all current TAFs
(https://aviationweather.gov/data/cache/tafs.cache.xml.gz, updated about once a minute).
Positions come from OurAirports. Distances are great-circle distances from the airport you looked up.
"""
import gzip
import math
import re
import time

from fastapi import APIRouter, HTTPException

from .common import KM_PER_NM, compass_point, distance_km, fetch
from .db import get_conn

router = APIRouter()

CACHE_URL = "https://aviationweather.gov/data/cache/tafs.cache.xml.gz"
LIST_TTL_S = 1800
RADII_KM = [150, 300, 600, 1200, 2500]      # widen the search until enough airports are found
_taf_set = {"at": 0.0, "ids": set()}


def taf_stations():
    """ICAO codes of every station with a current TAF (cached for 30 minutes)."""
    now = time.time()
    if _taf_set["ids"] and now - _taf_set["at"] < LIST_TTL_S:
        return _taf_set["ids"]
    try:
        blob = fetch(CACHE_URL, timeout=40)
    except Exception as e:
        if _taf_set["ids"]:
            return _taf_set["ids"]               # keep using the old list
        raise HTTPException(status_code=502, detail=f"Could not download the list of TAF stations: {e}")
    try:
        data = gzip.decompress(blob)
    except OSError:
        data = blob                              # already unpacked on the way
    text = data.decode("utf-8", errors="ignore")

    ids = set(re.findall(r"<station_id>\s*([A-Z0-9]{4})\s*</station_id>", text))
    if not ids:                                  # fall back to the first word of each TAF
        for raw in re.findall(r"<raw_text>(.*?)</raw_text>", text, flags=re.S):
            m = re.match(r"\s*(?:TAF\s+)?(?:(?:AMD|COR|RTD)\s+)?([A-Z0-9]{4})\b", raw)
            if m:
                ids.add(m.group(1))
    if not ids:
        raise HTTPException(status_code=502, detail="The list of TAF stations was empty or in an unexpected format.")
    _taf_set["at"], _taf_set["ids"] = now, ids
    return ids


def bearing_deg(lat1, lon1, lat2, lon2):
    """Direction from the first point to the second, in degrees from north."""
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def entry(r, code, dist_km, brg, origin=False):
    """One airport for the drop-down."""
    return {
        "icao": code, "iata": r["iata_code"], "name": r["name"], "city": r["municipality"],
        "country": r["iso_country"], "distance_km": round(dist_km, 1), "distance_nm": round(dist_km / KM_PER_NM, 1),
        "bearing": round(brg), "direction": compass_point(brg), "origin": origin,
    }


def search(conn, lat, lon, radius_km, ids, origin_ident):
    """Airports with a TAF within a radius, nearest first."""
    dlat = radius_km / 110.54
    dlon = radius_km / (111.32 * max(0.2, math.cos(math.radians(lat))))
    rows = conn.execute(
        """SELECT ident, icao_code, iata_code, name, municipality, iso_country, latitude_deg, longitude_deg
           FROM airports
           WHERE latitude_deg BETWEEN ? AND ? AND longitude_deg BETWEEN ? AND ?
             AND type IN ('large_airport', 'medium_airport', 'small_airport')""",
        (lat - dlat, lat + dlat, lon - dlon, lon + dlon),
    ).fetchall()
    found = {}
    for r in rows:
        if r["ident"] == origin_ident:
            continue
        code = r["icao_code"] if r["icao_code"] in ids else r["ident"] if r["ident"] in ids else None
        if not code or code in found:
            continue
        d = distance_km((lat, lon), (r["latitude_deg"], r["longitude_deg"]))
        if d <= radius_km:
            found[code] = entry(r, code, d, bearing_deg(lat, lon, r["latitude_deg"], r["longitude_deg"]))
    return sorted(found.values(), key=lambda s: s["distance_km"])


@router.get("/api/taf/near/{code}")
def taf_near(code: str, limit: int = 10):
    """The nearest airports with a TAF, after the airport itself if it has one."""
    limit = max(1, min(limit, 30))
    ids = taf_stations()
    q = code.strip().upper()
    with get_conn() as conn:
        o = conn.execute(
            """SELECT ident, icao_code, iata_code, name, municipality, iso_country, latitude_deg, longitude_deg
               FROM airports WHERE ident = ? OR icao_code = ? OR iata_code = ?
               ORDER BY (ident = ?) DESC LIMIT 1""",
            (q, q, q, q),
        ).fetchone()
        if o is None:
            raise HTTPException(status_code=404, detail=f"No airport found for '{q}'")
        own = o["icao_code"] if o["icao_code"] in ids else o["ident"] if o["ident"] in ids else None
        stations = []
        if o["latitude_deg"] is not None and o["longitude_deg"] is not None:
            for radius in RADII_KM:
                stations = search(conn, o["latitude_deg"], o["longitude_deg"], radius, ids, o["ident"])
                if len(stations) >= limit:
                    break
        stations = stations[:limit]
        if own:
            stations.insert(0, entry(o, own, 0.0, 0.0, origin=True))
    return {
        "origin": {"icao": o["icao_code"] or o["ident"], "name": o["name"], "has_taf": bool(own)},
        "stations": stations,
        "known_taf_stations": len(ids),
    }
