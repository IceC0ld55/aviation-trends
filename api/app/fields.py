"""fields.py - helipads and microlight airfields for the Map tab, shown together with the airspace.

Helipads come from OurAirports. Microlight airfields come from openAIP (type 6), stored with the waypoints of a country
by airspace.py; where OurAirports has the same airfield, its ident is added, so that the map can open it.
"""
from fastapi import APIRouter

from .common import distance_km
from .db import get_conn

router = APIRouter()

LIMIT = 600
SAME_KM = 1.0                 # an OurAirports airfield this close to an openAIP one is the same airfield


@router.get("/api/map/fields")
def map_fields(south: float, north: float, west: float, east: float):
    """The helipads and microlight airfields in the visible part of the map."""
    box = (south, north, west, east)
    with get_conn() as conn:
        pads = conn.execute(
            """SELECT ident, icao_code, iata_code, name, municipality, latitude_deg AS lat, longitude_deg AS lon FROM airports
               WHERE type = 'heliport' AND latitude_deg BETWEEN ? AND ? AND longitude_deg BETWEEN ? AND ? LIMIT ?""",
            (*box, LIMIT)).fetchall()
        sites = conn.execute(
            """SELECT name, elevation_m, lat, lon FROM waypoints
               WHERE kind = 'ul' AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? LIMIT ?""", (*box, LIMIT)).fetchall()
        near = conn.execute(
            """SELECT ident, icao_code, iata_code, name, municipality, latitude_deg AS lat, longitude_deg AS lon FROM airports
               WHERE type = 'small_airport' AND latitude_deg BETWEEN ? AND ? AND longitude_deg BETWEEN ? AND ?""",
            (south - 0.01, north + 0.01, west - 0.03, east + 0.03)).fetchall() if sites else []

    def entry(kind, r, lat, lon):
        return {"kind": kind, "ident": r["ident"], "icao": r["icao_code"], "iata": r["iata_code"], "name": r["name"],
                "city": r["municipality"], "lat": lat, "lon": lon}

    found = [entry("heli", r, r["lat"], r["lon"]) for r in pads]
    for s in sites:
        here = (s["lat"], s["lon"])
        km, same = min(((distance_km(here, (r["lat"], r["lon"])), r) for r in near), key=lambda x: x[0], default=(99, None))
        if km <= SAME_KM:
            found.append(entry("ul", same, *here))
        else:
            found.append({"kind": "ul", "ident": None, "name": (s["name"] or "Microlight airfield").title(),
                          "elevation_m": s["elevation_m"], "lat": s["lat"], "lon": s["lon"]})
    return {"fields": found}
