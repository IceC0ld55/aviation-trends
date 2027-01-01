"""prefetch.py - downloads SIGMETs, the flight categories for the map, and the METAR, TAF and past week of saved
airports, before anybody asks for them.

At 00:00 UTC and every three hours after that. UK NOTAMs come as one file for all aerodromes: notam.py downloads it
at the same times.
"""
import asyncio
import re
import time

from fastapi import APIRouter, BackgroundTasks
from pydantic import BaseModel

from . import history, mapwx, metar, taf, weatheralerts
from .db import get_conn
from .wxstore import SLOT_S, last_slot, log, prune, stored

router = APIRouter()

RETRY_S = 600                 # after a failed download
PAUSE_S = 1                   # between two downloads, to go easy on the weather service
SAVED_DAYS = 30               # an airport is dropped when no browser has reported it for this long
SAVED_MAX = 100               # newest first


def _download(jobs):
    """Run the (key, load) jobs that have not been done since the last slot. Returns how many failed."""
    failed = 0
    for key, load in jobs:
        started = time.time()
        try:
            _, at, outdated = stored(key, load, started - last_slot(), wait=True)
        except Exception as e:
            log.warning("%s: %s", key, getattr(e, "detail", e))
            at, outdated = started, True
        failed += outdated
        if at >= started:                         # it was a download, not a copy we already had
            time.sleep(PAUSE_S)
    return failed


def _airport_jobs(codes):
    return [job for c in codes for job in (metar.job(c), taf.job(c), history.job(c))]


def _round():
    """Everything that is due. Returns how many downloads failed."""
    prune()
    with get_conn() as conn:
        conn.execute("DELETE FROM wx_saved WHERE seen_at < ? OR icao NOT IN (SELECT icao FROM wx_saved ORDER BY seen_at DESC LIMIT ?)",
                     (time.time() - SAVED_DAYS * 86400, SAVED_MAX))
        codes = [r["icao"] for r in conn.execute("SELECT icao FROM wx_saved ORDER BY seen_at DESC")]
    return _download(weatheralerts.jobs() + mapwx.jobs() + _airport_jobs(codes))


async def prefetch_loop():
    """Runs for as long as the API does. After a restart it only downloads what is missing."""
    while True:
        try:
            failed = await asyncio.to_thread(_round)
        except Exception as e:
            log.warning("prefetch: %s", e)
            failed = 1
        next_slot = last_slot() + SLOT_S - time.time() + 1
        await asyncio.sleep(min(RETRY_S, next_slot) if failed else next_slot)


class Airports(BaseModel):
    codes: list[str]


@router.post("/api/saved")
def saved(body: Airports, tasks: BackgroundTasks):
    """The saved airports of one browser. New ones are downloaded straight away, after the answer has been sent."""
    codes = list(dict.fromkeys(c for c in body.codes[:SAVED_MAX] if re.fullmatch(r"[A-Z]{4}", c)))
    with get_conn() as conn:
        conn.executemany("INSERT OR REPLACE INTO wx_saved VALUES (?,?)", [(c, time.time()) for c in codes])
    tasks.add_task(_download, _airport_jobs(codes))
    return {"saved": len(codes)}
