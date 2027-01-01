"""mapwx.py - the flight category of every airport that reports weather, for the colours on the Map tab.

Source: the Aviation Weather Center's file with the newest METAR of each station. One download covers the whole world.
"""
import csv
import gzip
import time
from datetime import datetime

from fastapi import APIRouter, HTTPException

from .common import fetch
from .metar import convert
from .wxstore import stored

router = APIRouter()

URL = "https://aviationweather.gov/data/cache/metars.cache.csv.gz"
RECENT_S = 300                # a stored list younger than this counts as current
REPORT_MAX_S = 2 * 3600       # an older report says too little about the weather now


def _report(row):
    """(station, category, time of observation), or None if the report does not give the visibility."""
    at = datetime.fromisoformat(row["observation_time"].replace("Z", "+00:00")).timestamp()
    rep = convert({"rawOb": row["raw_text"], "obsTime": at})
    if rep is None or rep["visibility_m"] is None:
        return None
    return row["station_id"], rep["flight_category"], int(at)


def load():
    """Download and decode the newest report of every station: {station: [category, time of observation]}."""
    try:
        text = gzip.decompress(fetch(URL, timeout=25)).decode("utf-8", "replace")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach aviationweather.gov: {e}")
    found = {}
    for row in csv.DictReader(text[max(0, text.find("raw_text,")):].splitlines()):
        try:
            hit = _report(row)
        except (KeyError, ValueError, TypeError, AttributeError):
            continue                              # one unreadable report does not spoil the rest
        if hit and hit[2] > found.get(hit[0], (None, 0))[1]:
            found[hit[0]] = hit[1:]
    if not found:
        raise HTTPException(status_code=502, detail="aviationweather.gov returned no METARs.")
    return found


def jobs():
    """The download that prefetch.py does on schedule."""
    return [("mapwx", load)]


@router.get("/api/map/categories")
def map_categories(fresh: bool = False):
    """{station: "VFR", "MVFR", "IFR" or "LIFR"}. An outdated list comes at once; fresh waits for the newest."""
    data, _, outdated = stored("mapwx", load, RECENT_S, wait=fresh)
    oldest = time.time() - REPORT_MAX_S
    return {"categories": {k: cat for k, (cat, at) in data.items() if at >= oldest}, "outdated": outdated}
