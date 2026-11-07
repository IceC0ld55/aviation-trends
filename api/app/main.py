import json
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException
from timezonefinder import TimezoneFinder

from .db import get_conn, init_db

EXTRA = json.loads((Path(__file__).parent / "airport_extra.json").read_text(encoding="utf-8"))
_tf = None  # created on first use (loading the time zone data takes a moment)


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()  # make sure tables exist on startup
    yield


app = FastAPI(title="Aviation Stack API", lifespan=lifespan)


def ft_to_m(ft):
    return None if ft is None else round(ft * 0.3048)


def tz_for(lat, lon):
    """Time zone name + current UTC offset for a coordinate."""
    global _tf
    if lat is None or lon is None:
        return None
    if _tf is None:
        _tf = TimezoneFinder()
    name = _tf.timezone_at(lat=lat, lng=lon)
    if not name:
        return None
    now = datetime.now(ZoneInfo(name))
    return {
        "name": name,
        "abbr": now.tzname(),
        "offset_minutes": int(now.utcoffset().total_seconds() // 60),
    }


def runway_out(r):
    d = dict(r)
    for key in ("length", "width"):
        d[f"{key}_m"] = ft_to_m(d[f"{key}_ft"])
    for end in ("le", "he"):
        d[f"{end}_displaced_threshold_m"] = ft_to_m(d[f"{end}_displaced_threshold_ft"])
        d[f"{end}_elevation_m"] = ft_to_m(d[f"{end}_elevation_ft"])
    return d


@app.get("/api/health")
def health():
    with get_conn() as conn:
        n = conn.execute("SELECT COUNT(*) FROM airports").fetchone()[0]
    return {"status": "ok", "airports_loaded": n}


@app.get("/api/airports/{code}")
def get_airport(code: str):
    """Look up by ICAO/ident (EDDM), or IATA (MUC)."""
    code = code.strip().upper()
    with get_conn() as conn:
        airport = conn.execute(
            """SELECT * FROM airports
               WHERE ident = ? OR icao_code = ? OR iata_code = ?
               ORDER BY (ident = ?) DESC LIMIT 1""",
            (code, code, code, code),
        ).fetchone()
        if airport is None:
            raise HTTPException(status_code=404, detail=f"No airport found for '{code}'")

        ident = airport["ident"]
        runways = conn.execute(
            "SELECT * FROM runways WHERE airport_ident = ? AND closed = 0 ORDER BY length_ft DESC, le_ident",
            (ident,),
        ).fetchall()
        freqs = conn.execute(
            """SELECT type, description, frequency_mhz FROM frequencies
               WHERE airport_ident = ? ORDER BY type, frequency_mhz""",
            (ident,),
        ).fetchall()
        country = conn.execute(
            "SELECT name FROM countries WHERE code = ?", (airport["iso_country"],)
        ).fetchone()
        imported = conn.execute(
            "SELECT value FROM meta WHERE key = 'ourairports_imported_at'"
        ).fetchone()

    a = dict(airport)
    a["elevation_m"] = ft_to_m(a["elevation_ft"])
    a["country_name"] = country["name"] if country else None
    a["timezone"] = tz_for(a["latitude_deg"], a["longitude_deg"])
    extra = EXTRA.get(a["ident"], {})
    a["fir"] = extra.get("fir")
    a["fir_name"] = extra.get("fir_name")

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
                "name": "Hand-curated file (airport_extra.json)",
                "url": None,
                "used_for": "FIR",
                "retrieved_at": None,
            }
        )

    return {
        "airport": a,
        "runways": [runway_out(r) for r in runways],
        "frequencies": [dict(f) for f in freqs],
        "sources": sources,
    }


# Taxiway endpoint lives in its own module
from .taxiways import router as taxiway_router  # noqa: E402

app.include_router(taxiway_router)
