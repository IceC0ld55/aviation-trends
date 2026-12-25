"""common.py - small helpers that several modules share: downloading, the weather service, distances and shapes."""
import json
import math
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException

# Sent with every download, so that the free services can see what kind of program is asking.
USER_AGENT = "aviation-dashboard/1.0"

AWC_URL = "https://aviationweather.gov/api/data/"
COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
KM_PER_NM = 1.852
EARTH_DIAMETER_KM = 12742.0

# Hand-made additions per airport (FIR, circuit side) that OurAirports does not provide, for example
# {"RJAW": {"fir": "RJJJ", "fir_name": "..."}, ...}
AIRPORT_EXTRA = json.loads((Path(__file__).parent / "airport_extra.json").read_text(encoding="utf-8"))


# ---------- Downloading ----------

def fetch(url, data=None, headers=None, timeout=20, max_bytes=None):
    """Download a URL and return the bytes. With data (bytes) it is a POST. Raises an exception if it fails."""
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read() if max_bytes is None else resp.read(max_bytes)


def fetch_awc(kind, params):
    """A list of reports from the NOAA Aviation Weather Center. kind is "metar", "taf", "isigmet" or "airsigmet".

    Any failure becomes an HTTP 502 with a readable message ("the service behind us did not work").
    """
    url = AWC_URL + kind + "?" + urllib.parse.urlencode({**params, "format": "json"})
    try:
        body = fetch(url, headers={"Accept": "application/json"}, timeout=25).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"aviationweather.gov answered HTTP {e.code}.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach aviationweather.gov: {e}")
    try:
        reports = json.loads(body) if body.strip() else []      # an empty answer (HTTP 204) means no reports
    except ValueError:
        raise HTTPException(status_code=502, detail="aviationweather.gov returned something that is not JSON.")
    if isinstance(reports, dict):                               # sometimes the list is wrapped in an object
        reports = next((v for v in reports.values() if isinstance(v, list)), [])
    return [r for r in reports if isinstance(r, dict)] if isinstance(reports, list) else []


def awc_header(icao, reports):
    """The part that the METAR and TAF answers have in common: the station and the source."""
    first = reports[0] if reports else {}
    return {
        "station": {"icao": icao, "name": first.get("name"), "lat": first.get("lat"),
                    "lon": first.get("lon"), "elev_m": first.get("elev")},
        "source": {
            "name": "NOAA Aviation Weather Center, Data API",
            "url": "https://aviationweather.gov/data/api/",
            "retrieved_at": now_utc(),
        },
    }


def now_utc():
    """The current time as text, for example 2026-01-31T12:00:00Z."""
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


# ---------- Distances and shapes ----------

def distance_km(a, b):
    """Shortest distance over the globe between two (lat, lon) points (haversine formula)."""
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return EARTH_DIAMETER_KM * math.asin(min(1, math.sqrt(h)))


def compass_point(bearing):
    """The nearest of the eight compass points for a bearing in degrees: 50 -> "NE"."""
    return COMPASS[round(bearing / 45) % 8]


def in_ring(x, y, ring):
    """Is the point inside this outline? Counts how many edges a line to the right crosses: odd means inside."""
    inside = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]):
        if (y0 > y) != (y1 > y) and x < (x1 - x0) * (y - y0) / (y1 - y0) + x0:
            inside = not inside
    return inside
