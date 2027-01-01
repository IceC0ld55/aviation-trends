"""point.py - what is at a point picked on the Map tab: its name, FIR, nearest airports and weather.

Place names: Nominatim (OpenStreetMap, https://operations.osmfoundation.org/policies/nominatim/).
Weather: Open-Meteo (https://open-meteo.com, CC BY 4.0), a weather model, so it works far away from any airport too.
Both are asked by this server, one point at a time, and their answers are stored.
"""
import json
import math
import time
import urllib.parse
from threading import Lock

from fastapi import APIRouter, HTTPException, Query

from . import firs
from .common import KM_PER_NM, compass_point, distance_km, fetch
from .db import get_conn
from .tafnear import bearing_deg
from .wxstore import stored

router = APIRouter()

AIRPORTS = 5
RADII_KM = [50, 150, 500, 1500, 5000, 20100]     # widen the search until there are enough; the last is the whole world
PLACE_RECENT_S = 3 * 3600
WEATHER_RECENT_S = 900                           # Open-Meteo works in steps of 15 minutes
NOMINATIM_GAP_S = 1.1                            # its rules allow one request per second
_nominatim = {"lock": Lock(), "at": 0.0}

Lat = Query(ge=-90, le=90)
Lon = Query(ge=-180, le=180)

# WMO weather codes: (text, icon of the TAF table)
WMO = {
    0: ("Clear sky", "clear"), 1: ("Mostly clear", "partly"), 2: ("Partly cloudy", "partly"), 3: ("Overcast", "cloud"),
    45: ("Fog", "fog"), 48: ("Freezing fog", "fog"),
    51: ("Light drizzle", "rain"), 53: ("Drizzle", "rain"), 55: ("Heavy drizzle", "rain"),
    56: ("Light freezing drizzle", "rain"), 57: ("Freezing drizzle", "rain"),
    61: ("Light rain", "rain"), 63: ("Rain", "rain"), 65: ("Heavy rain", "rain"),
    66: ("Light freezing rain", "rain"), 67: ("Freezing rain", "rain"),
    71: ("Light snow", "snow"), 73: ("Snow", "snow"), 75: ("Heavy snow", "snow"), 77: ("Snow grains", "snow"),
    80: ("Light rain showers", "rain"), 81: ("Rain showers", "rain"), 82: ("Heavy rain showers", "rain"),
    85: ("Light snow showers", "snow"), 86: ("Heavy snow showers", "snow"),
    95: ("Thunderstorm", "storm"), 96: ("Thunderstorm with hail", "storm"), 99: ("Thunderstorm with heavy hail", "storm"),
}


def _get(service, url, params):
    """JSON from one of the two services. Any failure becomes an HTTP 502 with a readable message."""
    try:
        return json.loads(fetch(url + "?" + urllib.parse.urlencode(params), timeout=12))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach {service}: {e}")


def _nearest(lat, lon):
    """The closest airports, nearest first. Heliports, seaplane bases and closed airfields do not count."""
    for radius in RADII_KM:
        dlat = radius / 110
        # Near the poles, and for the widest searches, every longitude can be close enough
        dlon = 360 if abs(lat) + dlat > 80 else dlat / math.cos(math.radians(abs(lat) + dlat))
        with get_conn() as conn:
            rows = conn.execute(
                """SELECT ident, COALESCE(icao_code, ident) AS code, name, latitude_deg AS lat, longitude_deg AS lon
                   FROM airports WHERE type IN ('large_airport', 'medium_airport', 'small_airport')
                     AND latitude_deg BETWEEN ? AND ?
                     AND MIN(ABS(longitude_deg - ?), 360 - ABS(longitude_deg - ?)) <= ?""",
                (lat - dlat, lat + dlat, lon, lon, dlon)).fetchall()
        near = sorted(((distance_km((lat, lon), (r["lat"], r["lon"])), r) for r in rows), key=lambda x: x[0])
        near = [x for x in near if x[0] <= radius][:AIRPORTS]
        if len(near) == AIRPORTS:
            break
    found = []
    for km, r in near:
        bearing = bearing_deg(lat, lon, r["lat"], r["lon"])
        found.append({"ident": r["ident"], "code": r["code"], "name": r["name"], "distance_nm": round(km / KM_PER_NM, 1),
                      "bearing": round(bearing), "direction": compass_point(bearing)})
    return found


@router.get("/api/point")
def point(lat: float = Lat, lon: float = Lon):
    """The FIR and the nearest airports. Both come from our own data, so this is quick."""
    fir = firs.find_fir(lat, lon)
    return {"fir": {"code": fir["code"], "name": fir["name"]} if fir else None, "airports": _nearest(lat, lon)}


def _load_place(lat, lon):
    with _nominatim["lock"]:
        time.sleep(max(0, _nominatim["at"] + NOMINATIM_GAP_S - time.time()))
        try:
            hit = _get("OpenStreetMap", "https://nominatim.openstreetmap.org/reverse",
                       {"format": "jsonv2", "lat": lat, "lon": lon, "zoom": 14, "accept-language": "en"})
        finally:
            _nominatim["at"] = time.time()
    a = hit.get("address") or {}
    if not a:
        return {"name": None, "place": ""}                 # open water, usually
    kinds = ("village", "town", "suburb", "city_district", "borough", "hamlet", "city", "municipality", "county", "state", "country")
    name = next((a[k] for k in kinds if a.get(k)), None)
    parts = [a.get("city") or a.get("town") or a.get("municipality") or a.get("county"), a.get("state"), a.get("country")]
    return {"name": name, "place": ", ".join(dict.fromkeys(p for p in parts if p and p != name))}


@router.get("/api/point/place")
def point_place(lat: float = Lat, lon: float = Lon):
    """The name of the place, and the city, region and country it is in. name is null on open water."""
    lat, lon = round(lat, 3), round(lon, 3)
    return stored(f"place:{lat}:{lon}", lambda: _load_place(lat, lon), PLACE_RECENT_S)[0]


def _load_weather(lat, lon):
    now = _get("Open-Meteo", "https://api.open-meteo.com/v1/forecast", {
        "latitude": lat, "longitude": lon, "wind_speed_unit": "kn", "timeformat": "unixtime",
        "current": "temperature_2m,weather_code,is_day,wind_speed_10m,wind_direction_10m,wind_gusts_10m"}).get("current")
    if not now or now.get("weather_code") is None:
        raise HTTPException(status_code=502, detail="Open-Meteo has no weather for this point.")
    text, icon = WMO.get(now["weather_code"], ("Unknown", "cloud"))
    return {"text": text, "icon": icon, "day": bool(now["is_day"]), "temp_c": now["temperature_2m"],
            "wind_kt": now["wind_speed_10m"], "gust_kt": now["wind_gusts_10m"], "wind_dir": now["wind_direction_10m"],
            "epoch": now["time"]}


@router.get("/api/point/weather")
def point_weather(lat: float = Lat, lon: float = Lon):
    """The general weather now, from the model. Points about a kilometre apart share an answer."""
    lat, lon = round(lat, 2), round(lon, 2)
    return stored(f"pointwx:{lat}:{lon}", lambda: _load_weather(lat, lon), WEATHER_RECENT_S, wait=True)[0]
