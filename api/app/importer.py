"""Download OurAirports CSVs and load them into SQLite.

Run with:  docker compose exec api python -m app.importer
"""
import csv
import io
import urllib.request

from .db import get_conn, init_db

BASE_URL = "https://davidmegginson.github.io/ourairports-data/"


def fetch_csv(name):
    print(f"Downloading {name} ...")
    with urllib.request.urlopen(BASE_URL + name, timeout=60) as resp:
        text = resp.read().decode("utf-8")
    return list(csv.DictReader(io.StringIO(text)))


def num(value, cast=float):
    """Convert a CSV string to a number, or None if empty/invalid."""
    try:
        return cast(value)
    except (TypeError, ValueError):
        return None


def to_int(value):
    n = num(value, float)
    return None if n is None else int(n)


def text(value):
    """Empty string -> None, so SQL NULL checks work properly."""
    return value.strip() or None if value else None


def main():
    init_db()
    airports = fetch_csv("airports.csv")
    runways = fetch_csv("runways.csv")
    freqs = fetch_csv("airport-frequencies.csv")

    with get_conn() as conn:
        conn.execute("DELETE FROM airports")
        conn.execute("DELETE FROM runways")
        conn.execute("DELETE FROM frequencies")

        conn.executemany(
            "INSERT OR REPLACE INTO airports VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    r["ident"], text(r.get("type")), text(r.get("name")),
                    num(r.get("latitude_deg")), num(r.get("longitude_deg")),
                    to_int(r.get("elevation_ft")),
                    text(r.get("iso_country")), text(r.get("iso_region")),
                    text(r.get("municipality")), text(r.get("scheduled_service")),
                    text(r.get("icao_code")) or text(r.get("gps_code")),
                    text(r.get("iata_code")), text(r.get("local_code")),
                    text(r.get("home_link")), text(r.get("wikipedia_link")),
                )
                for r in airports
            ],
        )
        conn.executemany(
            "INSERT OR REPLACE INTO runways VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    to_int(r["id"]), r["airport_ident"],
                    to_int(r.get("length_ft")), to_int(r.get("width_ft")),
                    text(r.get("surface")),
                    1 if r.get("lighted") == "1" else 0,
                    1 if r.get("closed") == "1" else 0,
                    text(r.get("le_ident")), num(r.get("le_heading_degT")),
                    text(r.get("he_ident")), num(r.get("he_heading_degT")),
                )
                for r in runways
            ],
        )
        conn.executemany(
            "INSERT OR REPLACE INTO frequencies VALUES (?,?,?,?,?)",
            [
                (
                    to_int(r["id"]), r["airport_ident"], text(r.get("type")),
                    text(r.get("description")), num(r.get("frequency_mhz")),
                )
                for r in freqs
            ],
        )

    print(f"Imported {len(airports)} airports, {len(runways)} runways, {len(freqs)} frequencies.")


if __name__ == "__main__":
    main()
