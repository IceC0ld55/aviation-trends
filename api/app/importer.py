"""Download OurAirports CSVs and load them into SQLite.

Run with:  docker compose exec api python -m app.importer
"""
import csv
import io
import urllib.request
from datetime import datetime, timezone

from .db import get_conn, init_db

BASE_URL = "https://davidmegginson.github.io/ourairports-data/"


def fetch_csv(name):
    print(f"Downloading {name} ...")
    with urllib.request.urlopen(BASE_URL + name, timeout=60) as resp:
        data = resp.read().decode("utf-8")
    return list(csv.DictReader(io.StringIO(data)))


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


def runway_row(r):
    row = {
        "id": to_int(r["id"]),
        "airport_ident": r["airport_ident"],
        "length_ft": to_int(r.get("length_ft")),
        "width_ft": to_int(r.get("width_ft")),
        "surface": text(r.get("surface")),
        "lighted": 1 if r.get("lighted") == "1" else 0,
        "closed": 1 if r.get("closed") == "1" else 0,
    }
    for end in ("le", "he"):
        row[f"{end}_ident"] = text(r.get(f"{end}_ident"))
        row[f"{end}_latitude_deg"] = num(r.get(f"{end}_latitude_deg"))
        row[f"{end}_longitude_deg"] = num(r.get(f"{end}_longitude_deg"))
        row[f"{end}_elevation_ft"] = to_int(r.get(f"{end}_elevation_ft"))
        row[f"{end}_heading_deg_true"] = num(r.get(f"{end}_heading_degT"))
        row[f"{end}_displaced_threshold_ft"] = to_int(r.get(f"{end}_displaced_threshold_ft"))
    return row


def main():
    init_db()
    countries = fetch_csv("countries.csv")
    airports = fetch_csv("airports.csv")
    runways = fetch_csv("runways.csv")
    freqs = fetch_csv("airport-frequencies.csv")

    with get_conn() as conn:
        for table in ("countries", "airports", "runways", "frequencies"):
            conn.execute(f"DELETE FROM {table}")

        conn.executemany(
            "INSERT OR REPLACE INTO countries VALUES (?,?,?)",
            [(r["code"], text(r.get("name")), text(r.get("continent"))) for r in countries],
        )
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

        rows = [runway_row(r) for r in runways]
        cols = list(rows[0].keys())
        sql = (
            f"INSERT OR REPLACE INTO runways ({', '.join(cols)}) "
            f"VALUES ({', '.join(':' + c for c in cols)})"
        )
        conn.executemany(sql, rows)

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

        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('ourairports_imported_at', ?)", (stamp,))

    print(
        f"Imported {len(countries)} countries, {len(airports)} airports, "
        f"{len(runways)} runways, {len(freqs)} frequencies."
    )


if __name__ == "__main__":
    main()
