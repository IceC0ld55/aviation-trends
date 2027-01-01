"""latest.py - the newest METAR of every station, one row each, so that a page never has to wait for the weather service.

mapwx.py fills the table every few minutes, and metar.py adds what it downloads when somebody opens an airport.
"""
import time

from .db import get_conn

KEEP_S = 86400                # a station without a report for this long counts as having no METAR

SCHEMA = "CREATE TABLE IF NOT EXISTS wx_latest (icao TEXT PRIMARY KEY, obs INTEGER, category TEXT, raw TEXT)"


def init_latest():
    """Create this module's table. main.py calls it at start-up."""
    with get_conn() as conn:
        conn.execute(SCHEMA)


def save(rows):
    """Store (icao, time of observation, category, raw text) rows. Only a newer or corrected report replaces a row."""
    with get_conn() as conn:
        conn.executemany(
            """INSERT INTO wx_latest VALUES (?,?,?,?)
               ON CONFLICT(icao) DO UPDATE SET obs = excluded.obs, category = excluded.category, raw = excluded.raw
               WHERE excluded.obs > obs OR (excluded.obs = obs AND excluded.raw <> raw)""", rows)


def prune():
    """Forget the stations that have stopped reporting."""
    with get_conn() as conn:
        conn.execute("DELETE FROM wx_latest WHERE obs < ?", (time.time() - KEEP_S,))


def everything():
    """{icao: (time of observation, category)} of every station with a report in the last day."""
    with get_conn() as conn:
        rows = conn.execute("SELECT icao, obs, category FROM wx_latest WHERE obs >= ?", (time.time() - KEEP_S,)).fetchall()
    return {r["icao"]: (r["obs"], r["category"]) for r in rows}


def one(icao):
    """(time of observation, raw text) of one station, or None."""
    with get_conn() as conn:
        row = conn.execute("SELECT obs, raw FROM wx_latest WHERE icao = ? AND obs >= ?",
                           (icao, time.time() - KEEP_S)).fetchone()
    return (row["obs"], row["raw"]) if row else None
