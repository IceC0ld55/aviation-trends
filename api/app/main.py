from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException

from .db import get_conn, init_db


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()  # make sure tables exist on startup
    yield


app = FastAPI(title="Aviation Stack API", lifespan=lifespan)


def ft_to_m(ft):
    return None if ft is None else round(ft * 0.3048)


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
            "SELECT * FROM runways WHERE airport_ident = ? AND closed = 0 ORDER BY length_ft DESC",
            (ident,),
        ).fetchall()
        freqs = conn.execute(
            """SELECT type, description, frequency_mhz FROM frequencies
               WHERE airport_ident = ? ORDER BY type, frequency_mhz""",
            (ident,),
        ).fetchall()

    a = dict(airport)
    a["elevation_m"] = ft_to_m(a["elevation_ft"])
    return {
        "airport": a,
        "runways": [
            {
                **dict(r),
                "length_m": ft_to_m(r["length_ft"]),
                "width_m": ft_to_m(r["width_ft"]),
            }
            for r in runways
        ],
        "frequencies": [dict(f) for f in freqs],
    }
