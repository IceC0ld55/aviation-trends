"""wxstore.py - stored answers of the weather service, so that pages do not have to wait for it.

An answer that is no longer recent is still handed out at once, marked as outdated. The browser shows it and asks
again with ?fresh=true, which waits for the newest one. prefetch.py fills the store every three hours.
"""
import json
import logging
import time
from collections import defaultdict
from threading import Lock

from .db import get_conn

log = logging.getLogger("uvicorn.error")

SLOT_S = 3 * 3600             # the scheduled downloads: 00:00, 03:00, 06:00 ... UTC
MAX_AGE_S = SLOT_S + 1800     # older than this is never shown; half an hour of room for a slow or failed download
KEEP_S = 86400

SCHEMA = """
CREATE TABLE IF NOT EXISTS wx_store (key TEXT PRIMARY KEY, fetched_at REAL, payload TEXT);
CREATE TABLE IF NOT EXISTS wx_saved (icao TEXT PRIMARY KEY, seen_at REAL);   -- saved airports, see prefetch.py
"""
_locks = defaultdict(Lock)    # one per key: two requests for the same thing share one download


def init_store():
    """Create this module's tables. main.py calls it at start-up."""
    with get_conn() as conn:
        conn.executescript(SCHEMA)


def last_slot():
    """When the latest scheduled download was due. Epoch seconds count from 00:00 UTC, so this is simple division."""
    return time.time() // SLOT_S * SLOT_S


def _read(key):
    """(value, time of download), or None if there is nothing usable."""
    with get_conn() as conn:
        row = conn.execute("SELECT fetched_at, payload FROM wx_store WHERE key = ?", (key,)).fetchone()
    if row is None or time.time() - row["fetched_at"] > MAX_AGE_S:
        return None
    return json.loads(row["payload"]), row["fetched_at"]


def stored(key, load, recent_s, wait=False):
    """(value, time of download, outdated?). load() downloads the value.

    A copy younger than recent_s is used as it is. An older one is returned as outdated, unless wait is set:
    then the value is downloaded again, and the older copy only serves if that fails.
    """
    hit = _read(key)
    if hit and time.time() - hit[1] < recent_s:
        return *hit, False
    if hit and not wait:
        return *hit, True
    with _locks[key]:
        hit = _read(key)                          # another request may have just downloaded it
        if hit and time.time() - hit[1] < recent_s:
            return *hit, False
        try:
            value = load()
        except Exception as e:
            if hit is None:
                raise
            log.warning("%s: using the stored copy: %s", key, getattr(e, "detail", e))
            return *hit, True
        now = time.time()
        with get_conn() as conn:
            conn.execute("INSERT OR REPLACE INTO wx_store VALUES (?,?,?)", (key, now, json.dumps(value)))
        return value, now, False


def prune():
    """Forget answers that are too old to be used."""
    with get_conn() as conn:
        conn.execute("DELETE FROM wx_store WHERE fetched_at < ?", (time.time() - KEEP_S,))
