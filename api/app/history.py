"""history.py - the METARs of the past week for saved airports, for the trend graphs on the METAR tab.

The weather service still has the METARs of the last eight days, so a newly saved airport gets its whole week at once.
After that prefetch.py adds the new ones every three hours, and catches up by itself if the server has been off.
"""
import json
import math
import re
import time

from fastapi import APIRouter, HTTPException

from . import metar
from .db import get_conn
from .wxstore import MAX_AGE_S, log, stored

router = APIRouter()

HOURS = 192                   # seven whole days before today, wherever midnight is
# What the graphs need of a report, under the same names as in /api/metar
FIELDS = ("obs_epoch", "wind", "visibility_m", "visibility_plus", "clouds", "ceiling_ft", "temp_c", "dewpoint_c", "qnh_hpa")

SCHEMA = "CREATE TABLE IF NOT EXISTS wx_history (icao TEXT, obs INTEGER, payload TEXT, PRIMARY KEY (icao, obs))"


def init_history():
    """Create this module's table. main.py calls it at start-up."""
    with get_conn() as conn:
        conn.execute(SCHEMA)


def update(icao):
    """Add the reports since the newest one we have, and forget those that are too old. Returns how many were added."""
    now = time.time()
    with get_conn() as conn:
        newest = conn.execute("SELECT MAX(obs) FROM wx_history WHERE icao = ?", (icao,)).fetchone()[0]
    hours = HOURS if newest is None else min(HOURS, math.ceil((now - newest) / 3600) + 1)
    rows = [(icao, r["obs_epoch"], json.dumps({k: r[k] for k in FIELDS})) for r in metar.load(icao, hours)["reports"]]
    with get_conn() as conn:
        conn.executemany("INSERT OR REPLACE INTO wx_history VALUES (?,?,?)", rows)
        conn.execute("DELETE FROM wx_history WHERE obs < ?", (now - HOURS * 3600,))
    return len(rows)


def job(icao):
    """The key in the store and the function that does the update. The store only remembers that it was done."""
    return f"history:{icao}", lambda: update(icao)


@router.get("/api/metar/{code}/history")
def get_history(code: str):
    """The METARs of the last eight days, oldest first. The browser only asks for its saved airports."""
    icao = code.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", icao):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EDDM.")
    error = None
    try:
        stored(*job(icao), MAX_AGE_S, wait=True)
    except HTTPException as e:
        log.warning("history of %s: %s", icao, e.detail)
        error = e
    with get_conn() as conn:
        rows = conn.execute("SELECT payload FROM wx_history WHERE icao = ? ORDER BY obs", (icao,)).fetchall()
    if error and not rows:
        raise error
    return {"icao": icao, "reports": [json.loads(r["payload"]) for r in rows]}
