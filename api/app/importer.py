"""importer.py - download the OurAirports CSV files and load them into SQLite.
 
Run with:  docker compose exec api python -m app.importer
 
What "import" means here: we download 4 spreadsheet-like files (CSV), clean
each row a little, then wipe the old tables and insert the fresh data.
Re-running it simply refreshes everything.
"""
import csv                     # csv: read comma-separated files
import io                      # io: lets us treat a string like a file
import urllib.request          # urllib: download things from the internet
from datetime import datetime, timezone
 
from .db import get_conn, init_db   # the leading dot = "from this same package"
 
# Base web address where OurAirports publishes its CSV files.
BASE_URL = "https://davidmegginson.github.io/ourairports-data/"
 
 
def fetch_csv(name):
    """Download one CSV file and return it as a list of dictionaries.
 
    Each dictionary is one row: {"column name": "value", ...}.
    All values come back as strings, which is why the helpers below
    (num, to_int, text) exist to convert them.
    """
    print(f"Downloading {name} ...")
    # Open the URL; timeout=60 gives up after 60 seconds instead of hanging forever.
    with urllib.request.urlopen(BASE_URL + name, timeout=60) as resp:
        data = resp.read().decode("utf-8")      # bytes -> text
    # StringIO wraps the text so DictReader can read it as if it were a file.
    # DictReader uses the first line (the header) as the dictionary keys.
    return list(csv.DictReader(io.StringIO(data)))
 
 
def num(value, cast=float):
    """Convert a CSV string to a number, or None if empty/invalid.
 
    cast is the conversion function: float (default) or int.
    Example: num("12.5") -> 12.5,  num("") -> None,  num("abc") -> None
    Returning None stores a proper SQL NULL ("no value") instead of crashing.
    """
    try:
        return cast(value)
    except (TypeError, ValueError):   # None or text that is not a number
        return None
 
 
def to_int(value):
    """Convert a CSV string to a whole number, or None.
 
    Goes through float first because some files write whole numbers as
    "1500.0", which int("1500.0") alone would reject.
    """
    n = num(value, float)
    return None if n is None else int(n)
 
 
def text(value):
    """Clean a text value: strip spaces; empty string -> None.
 
    Turning "" into None means SQL checks like `WHERE x IS NULL` work properly.
    Read the one-liner as:  (value.strip() or None) if value else None
    """
    return value.strip() or None if value else None
 
 
def runway_row(r):
    """Turn one raw runways.csv row into a clean dictionary matching the runways table.
 
    The CSV has near-identical columns for both runway ends (le_* and he_*),
    so a loop builds both instead of copy-pasting each line twice.
    """
    row = {
        "id": to_int(r["id"]),
        "airport_ident": r["airport_ident"],
        "length_ft": to_int(r.get("length_ft")),   # .get() returns None if column missing
        "width_ft": to_int(r.get("width_ft")),
        "surface": text(r.get("surface")),
        # The CSV uses "1"/"0" text; we store a real integer 1/0.
        "lighted": 1 if r.get("lighted") == "1" else 0,
        "closed": 1 if r.get("closed") == "1" else 0,
    }
    for end in ("le", "he"):                        # low end, then high end
        row[f"{end}_ident"] = text(r.get(f"{end}_ident"))
        row[f"{end}_latitude_deg"] = num(r.get(f"{end}_latitude_deg"))
        row[f"{end}_longitude_deg"] = num(r.get(f"{end}_longitude_deg"))
        row[f"{end}_elevation_ft"] = to_int(r.get(f"{end}_elevation_ft"))
        # Careful: the CSV column is spelled "heading_degT" (capital T),
        # but our database column is "heading_deg_true".
        row[f"{end}_heading_deg_true"] = num(r.get(f"{end}_heading_degT"))
        row[f"{end}_displaced_threshold_ft"] = to_int(r.get(f"{end}_displaced_threshold_ft"))
    return row
 
 
def main():
    """Download all four CSVs and replace the contents of the database tables."""
    init_db()                                   # make sure the tables exist first
    countries = fetch_csv("countries.csv")
    airports = fetch_csv("airports.csv")
    runways = fetch_csv("runways.csv")
    freqs = fetch_csv("airport-frequencies.csv")
 
    # Everything below happens in ONE transaction: if anything fails halfway,
    # nothing is committed and the old data stays intact (see get_conn in db.py).
    with get_conn() as conn:
        # Wipe the old data. The table names come from this fixed list,
        # never from user input, so the f-string is safe here.
        for table in ("countries", "airports", "runways", "frequencies"):
            conn.execute(f"DELETE FROM {table}")
 
        # executemany runs the same INSERT once per row in the list.
        # "?" are placeholders filled in from each tuple, in order. Always use
        # placeholders (never paste values into SQL text) to avoid SQL injection.
        # INSERT OR REPLACE = if the primary key already exists, overwrite it.
        conn.executemany(
            "INSERT OR REPLACE INTO countries VALUES (?,?,?)",
            [(r["code"], text(r.get("name")), text(r.get("continent"))) for r in countries],
        )
 
        # 15 values per airport, in the SAME ORDER as the airports table columns in db.py.
        # If you add a column to the table, add a "?" and a value here too.
        conn.executemany(
            "INSERT OR REPLACE INTO airports VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    r["ident"], text(r.get("type")), text(r.get("name")),
                    num(r.get("latitude_deg")), num(r.get("longitude_deg")),
                    to_int(r.get("elevation_ft")),
                    text(r.get("iso_country")), text(r.get("iso_region")),
                    text(r.get("municipality")), text(r.get("scheduled_service")),
                    # Use the ICAO code if present, otherwise fall back to the GPS code.
                    text(r.get("icao_code")) or text(r.get("gps_code")),
                    text(r.get("iata_code")), text(r.get("local_code")),
                    text(r.get("home_link")), text(r.get("wikipedia_link")),
                )
                for r in airports
            ],
        )
 
        # Runways use NAMED placeholders (:column_name) instead of "?", because
        # there are 19 columns and matching them by position would be error-prone.
        rows = [runway_row(r) for r in runways]
        cols = list(rows[0].keys())                 # column names, taken from the first row
        sql = (
            f"INSERT OR REPLACE INTO runways ({', '.join(cols)}) "
            f"VALUES ({', '.join(':' + c for c in cols)})"
        )
        conn.executemany(sql, rows)                 # each dict fills its :names
 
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
 
        # Remember WHEN we imported, so the API can show data freshness
        # (read back in main.py as "retrieved_at").
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('ourairports_imported_at', ?)", (stamp,))
 
    print(
        f"Imported {len(countries)} countries, {len(airports)} airports, "
        f"{len(runways)} runways, {len(freqs)} frequencies."
    )
 
 
# This block runs only when you start the file directly
# (python -m app.importer), NOT when another file imports it.
if __name__ == "__main__":
    main()