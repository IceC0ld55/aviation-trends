"""mapwx.py - keeps the newest METAR of every station up to date (latest.py), which colours the airports on the map.

Source: the Aviation Weather Center's file with the newest METARs. One download covers the whole world.
"""
import asyncio
import csv
import gzip
import os
import time
from datetime import datetime

from fastapi import APIRouter, HTTPException

from . import latest
from .common import fetch, fetch_awc
from .db import get_conn
from .metar import convert
from .wxstore import log

router = APIRouter()

URL = "https://aviationweather.gov/data/cache/metars.cache.csv.gz"
EVERY_S = 60 * max(5, int(os.environ.get("METAR_EVERY_MIN") or 10))
GAP_S = 3600                  # the file only has the reports of about the last hour
DONE_KEY = "metars_updated_at"   # in the table meta: the last round without a failure
BATCH = 100                   # stations per request when filling gaps; an answer has at most 400 reports
PAUSE_S = 1


def _save(reports, known):
    """Decode and store the (raw text, time of observation) reports that are newer than the ones we know."""
    rows = []
    for icao, raw, at in reports:
        if at < known.get(icao, (0,))[0]:
            continue
        try:
            rep = convert({"rawOb": raw, "obsTime": at})
        except (ValueError, TypeError, AttributeError):
            continue                              # one unreadable report does not spoil the rest
        if rep:
            rows.append((icao, rep["obs_epoch"], rep["flight_category"], rep["raw"]))
    latest.save(rows)


def _read_file():
    """The reports in the worldwide file, as (station, raw text, time of observation)."""
    text = gzip.decompress(fetch(URL, timeout=25)).decode("utf-8", "replace")
    found = []
    for row in csv.DictReader(text[max(0, text.find("raw_text,")):].splitlines()):
        try:
            at = datetime.fromisoformat(row["observation_time"].replace("Z", "+00:00")).timestamp()
            found.append((row["station_id"], row["raw_text"], int(at)))
        except (KeyError, ValueError, TypeError, AttributeError):
            continue
    if not found:
        raise ValueError("the file has no METARs")
    return found


def _fill_gaps(known):
    """Ask for the last report of airports with scheduled flights that are not in the file: closed for the night, say."""
    with get_conn() as conn:
        rows = conn.execute("""SELECT DISTINCT COALESCE(icao_code, ident) AS icao FROM airports
                               WHERE scheduled_service = 'yes' AND COALESCE(icao_code, ident) GLOB '[A-Z][A-Z][A-Z][A-Z]'""")
        codes = [r["icao"] for r in rows if r["icao"] not in known]
    failed = 0
    for i in range(0, len(codes), BATCH):
        try:
            # Without a number of hours the service answers with the newest report of each station
            items = fetch_awc("metar", {"ids": ",".join(codes[i:i + BATCH])})
        except HTTPException:
            failed += 1
            continue
        _save([(r["icaoId"], r.get("rawOb"), r["obsTime"]) for r in items if r.get("icaoId") and r.get("obsTime")], known)
        time.sleep(PAUSE_S)
    if failed:
        raise ValueError(f"{failed} requests for older reports failed, trying again in the next round")


def update(fill):
    """One round. fill: also look for reports that are older than the file."""
    _save(_read_file(), latest.everything())
    latest.prune()
    if fill:
        _fill_gaps(latest.everything())
    with get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (DONE_KEY, str(time.time())))


async def refresh_loop():
    """Runs for as long as the API does. The gaps are filled once after the server has been off for a while."""
    with get_conn() as conn:
        done = conn.execute("SELECT value FROM meta WHERE key = ?", (DONE_KEY,)).fetchone()
    fill = done is None or time.time() - float(done["value"]) > GAP_S
    while True:
        try:
            await asyncio.to_thread(update, fill)
            fill = False
        except Exception as e:
            log.warning("METARs for the map: %s", getattr(e, "detail", e))
        await asyncio.sleep(EVERY_S)


@router.get("/api/map/categories")
def map_categories():
    """{station: [flight category or null, time of observation]} of every station with a METAR in the last day."""
    return {"stations": {icao: [category, at] for icao, (at, category) in latest.everything().items()}}
