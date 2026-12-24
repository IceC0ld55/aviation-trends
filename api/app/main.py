"""main.py - the entry point of the API.
 
This file creates the FastAPI app, defines the two core endpoints
(/api/health and /api/airports/{code}) and plugs in the other modules
(taxiways, mapdata, airspace) as "routers".
 
Mental model: the browser calls a URL -> FastAPI finds the function decorated
with that URL -> the function returns a dict -> FastAPI turns it into JSON.
"""
import asyncio
import json
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo          # knows time zones like "Europe/Berlin"
 
from fastapi import FastAPI, HTTPException   # HTTPException = send an error like 404
from timezonefinder import TimezoneFinder    # coordinates -> time zone name
 
from .db import get_conn, init_db
from .firs import find_fir
from .notam import refresh_loop
 
# Hand-curated extra data (FIR names etc.) that OurAirports does not provide.
# Path(__file__).parent = the folder this file is in; we read the JSON next to it.
# The result is a dict like {"RJAW": {"fir": "RJJJ", "fir_name": "..."}, ...}.
EXTRA = json.loads((Path(__file__).parent / "airport_extra.json").read_text(encoding="utf-8"))
 
# The (slow to load) time zone finder is created lazily: None until first needed.
_tf = None
 
 
@asynccontextmanager
async def lifespan(app: FastAPI):
    """Runs code at app startup (before `yield`) and shutdown (after `yield`).
 
    Startup makes sure the database tables exist and starts the three-hourly UK NOTAM download.
    """
    init_db()
    notam_task = asyncio.create_task(refresh_loop())
    yield
    notam_task.cancel()
 
 
# Create the application. `title` shows up in the auto-generated docs
# at /docs. lifespan= wires in the startup function above.
app = FastAPI(title="Aviation Stack API", lifespan=lifespan)
 
 
def ft_to_m(ft):
    """Convert feet to whole metres (1 ft = 0.3048 m). Passes None through unchanged."""
    return None if ft is None else round(ft * 0.3048)
 
 
def tz_for(lat, lon):
    """Return the time zone for a coordinate: name, abbreviation, current UTC offset.
 
    Example result: {"name": "Europe/Berlin", "abbr": "CET", "offset_minutes": 60}
    Returns None if the coordinate is missing or no zone is found (e.g. open sea).
    """
    global _tf                          # we assign to the module-level _tf below
    if lat is None or lon is None:
        return None
    if _tf is None:                     # first call only: load the zone database (slow)
        _tf = TimezoneFinder()
    name = _tf.timezone_at(lat=lat, lng=lon)   # note: the library calls longitude "lng"
    if not name:
        return None
    now = datetime.now(ZoneInfo(name))  # current local time there (handles daylight saving)
    return {
        "name": name,
        "abbr": now.tzname(),           # e.g. CET or CEST
        # utcoffset() is a time difference; convert seconds -> minutes.
        "offset_minutes": int(now.utcoffset().total_seconds() // 60),
    }
 
 
def runway_out(r):
    """Prepare one runway database row for the JSON response, adding metric values.
 
    The database stores feet; we keep those AND add *_m metre versions.
    """
    d = dict(r)                         # sqlite Row -> normal dict we can modify
    for key in ("length", "width"):
        d[f"{key}_m"] = ft_to_m(d[f"{key}_ft"])        # adds length_m, width_m
    for end in ("le", "he"):            # both runway ends
        d[f"{end}_displaced_threshold_m"] = ft_to_m(d[f"{end}_displaced_threshold_ft"])
        d[f"{end}_elevation_m"] = ft_to_m(d[f"{end}_elevation_ft"])
    return d
 
 
# @app.get("/path") is a "decorator": it registers the function below as the
# handler for GET requests to that URL.
@app.get("/api/health")
def health():
    """Simple 'is the API alive and does the DB have data?' check."""
    with get_conn() as conn:
        n = conn.execute("SELECT COUNT(*) FROM airports").fetchone()[0]
    return {"status": "ok", "airports_loaded": n}
 
 
# {code} in the URL is a variable; FastAPI passes it in as the `code` argument.
# e.g. GET /api/airports/EDDM  ->  get_airport("EDDM")
@app.get("/api/airports/{code}")
def get_airport(code: str):
    """Look up by ICAO/ident (EDDM), or IATA (MUC); return airport, runways, frequencies, sources."""
    code = code.strip().upper()         # tolerate "  eddm " typed by a human
    with get_conn() as conn:
        # Match the code against any of the three columns. If several match,
        # `ORDER BY (ident = ?) DESC` puts an exact ident match first
        # (True sorts above False), and LIMIT 1 keeps just that one row.
        airport = conn.execute(
            """SELECT * FROM airports
               WHERE ident = ? OR icao_code = ? OR iata_code = ?
               ORDER BY (ident = ?) DESC LIMIT 1""",
            (code, code, code, code),   # one value per "?" above, in order
        ).fetchone()                    # fetchone = first row, or None if nothing found
        if airport is None:
            # Stops the function and sends an HTTP 404 error to the caller.
            raise HTTPException(status_code=404, detail=f"No airport found for '{code}'")
 
        ident = airport["ident"]        # use the canonical ID for the follow-up queries
 
        # Open runways only (closed = 0), longest first.
        runways = conn.execute(
            "SELECT * FROM runways WHERE airport_ident = ? AND closed = 0 ORDER BY length_ft DESC, le_ident",
            (ident,),                   # the trailing comma makes it a 1-item tuple
        ).fetchall()                    # fetchall = list of all rows
        freqs = conn.execute(
            """SELECT type, description, frequency_mhz FROM frequencies
               WHERE airport_ident = ? ORDER BY type, frequency_mhz""",
            (ident,),
        ).fetchall()
        country = conn.execute(
            "SELECT name FROM countries WHERE code = ?", (airport["iso_country"],)
        ).fetchone()
        # When was the OurAirports data last imported? (stored by importer.py)
        imported = conn.execute(
            "SELECT value FROM meta WHERE key = 'ourairports_imported_at'"
        ).fetchone()
 
    # Build the response. The connection is closed by now, which is fine because
    # we already pulled everything we need out of the database.
    a = dict(airport)
    a["elevation_m"] = ft_to_m(a["elevation_ft"])
    a["country_name"] = country["name"] if country else None
    a["timezone"] = tz_for(a["latitude_deg"], a["longitude_deg"])
    # FIR (flight information region) from its outline; the hand-made file covers the few remote islands outside them all.
    fir = find_fir(a["latitude_deg"], a["longitude_deg"]) or {}
    extra = EXTRA.get(a["ident"], {})
    a["fir"] = extra.get("fir") or fir.get("code")
    a["fir_name"] = extra.get("fir_name") or fir.get("name")

    # Data provenance: tells the front end where each piece of info came from.
    sources = [
        {
            "name": "OurAirports",
            "url": "https://ourairports.com/data/",
            "used_for": "Airport details, runways, frequencies, countries",
            "retrieved_at": imported["value"] if imported else None,
        },
        {
            "name": "timezonefinder (timezone-boundary-builder data)",
            "url": "https://github.com/evansiroky/timezone-boundary-builder",
            "used_for": "Local time zone from coordinates",
            "retrieved_at": None,
        },
    ]
    if a["fir"]:
        sources.append(
            {
                "name": "VATSIM VAT-Spy Data Project and Wikipedia",
                "url": "https://github.com/vatsimnetwork/vatspy-data-project",
                "used_for": "FIR outlines and names (CC BY-SA 4.0), not official boundaries",
                "retrieved_at": None,
            }
        )

    # The returned dict is converted to JSON automatically by FastAPI.
    return {
        "airport": a,
        "runways": [runway_out(r) for r in runways],
        "frequencies": [dict(f) for f in freqs],
        "sources": sources,
    }
 
 
# ---------- Plug in the other modules ----------
# Each of these modules defines its own `router` (a bundle of endpoints).
# include_router attaches those endpoints to the main app.
# The imports sit at the BOTTOM on purpose: those modules may import things from
# this file, and importing them only after `app` exists avoids a circular-import
# crash. `# noqa: E402` just tells the code-style checker "yes, I know".
from .taxiways import router as taxiway_router  # noqa: E402
from .mapdata import router as map_router       # noqa: E402
from .airspace import router as airspace_router  # noqa: E402
 
for _router in (taxiway_router, map_router, airspace_router):
    app.include_router(_router)         # same effect as three separate calls

from .metar import router as metar_router  # noqa: E402

app.include_router(metar_router)


from .taf import router as taf_router  # noqa: E402

app.include_router(taf_router)


from .tafnear import router as taf_near_router  # noqa: E402

app.include_router(taf_near_router)


from .notam import router as notam_router  # noqa: E402
from .weatheralerts import router as alerts_router  # noqa: E402

app.include_router(notam_router)
app.include_router(alerts_router)


from .circuit import router as circuit_router  # noqa: E402

app.include_router(circuit_router)

from .firs import router as fir_router  # noqa: E402

app.include_router(fir_router)
