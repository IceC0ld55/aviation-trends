"""db.py - everything to do with the SQLite database.
 
Other modules never open the database themselves. They call get_conn() from
here, so the file path, row format and commit/close behaviour live in ONE place.
Change them here and the whole project follows.
"""
import os                      # os: talk to the operating system (env variables, folders)
import sqlite3                 # sqlite3: Python's built-in SQLite database driver
from contextlib import contextmanager   # turns a function into a "with ..." block
 
# Where the database file lives.
# os.environ.get("DB_PATH", default) reads the environment variable DB_PATH
# (e.g. set in docker-compose.yml). If it is not set, the default is used.
# Change the default if you want the DB somewhere else when running without Docker.
DB_PATH = os.environ.get("DB_PATH", "/data/aviation.db")
 
# The table definitions, kept as one big SQL string.
# "CREATE TABLE IF NOT EXISTS" means: create it only if it does not exist yet,
# so running this repeatedly is safe and never wipes your data.
SCHEMA = """
-- meta: a tiny key/value store. Used for things like "when did we last import
-- OurAirports data?" (key = 'ourairports_imported_at', value = a timestamp).
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,      -- PRIMARY KEY = unique, and lookups by it are fast
    value TEXT
);
 
-- countries: one row per country (code like 'DE', name like 'Germany').
CREATE TABLE IF NOT EXISTS countries (
    code TEXT PRIMARY KEY,
    name TEXT,
    continent TEXT
);
 
-- airports: one row per airport/airfield (data comes from OurAirports).
-- ident is OurAirports' own ID (usually the ICAO code, e.g. EDDM).
CREATE TABLE IF NOT EXISTS airports (
    ident TEXT PRIMARY KEY,
    type TEXT,                 -- e.g. large_airport, small_airport, heliport
    name TEXT,
    latitude_deg REAL,         -- REAL = decimal number
    longitude_deg REAL,
    elevation_ft INTEGER,      -- INTEGER = whole number
    iso_country TEXT,          -- links to countries.code
    iso_region TEXT,           -- e.g. DE-BY (Bavaria)
    municipality TEXT,         -- nearest town/city
    scheduled_service TEXT,    -- 'yes'/'no': does it have airline service?
    icao_code TEXT,
    iata_code TEXT,            -- the 3-letter code, e.g. MUC
    local_code TEXT,
    home_link TEXT,
    wikipedia_link TEXT
);
-- An INDEX is like the index of a book: it makes searching by that column fast.
-- We search airports by ICAO and IATA code, so those two get an index.
CREATE INDEX IF NOT EXISTS idx_airports_icao ON airports(icao_code);
CREATE INDEX IF NOT EXISTS idx_airports_iata ON airports(iata_code);
 
-- runways: one row per runway. A runway has two ends:
--   le = "low end"  (lower runway number, e.g. 08)
--   he = "high end" (the opposite end, e.g. 26)
CREATE TABLE IF NOT EXISTS runways (
    id INTEGER PRIMARY KEY,
    airport_ident TEXT,        -- links to airports.ident
    length_ft INTEGER,
    width_ft INTEGER,
    surface TEXT,              -- asphalt, grass, ...
    lighted INTEGER,           -- SQLite has no true/false: 1 = yes, 0 = no
    closed INTEGER,            -- 1 = closed, 0 = open
    le_ident TEXT,
    le_latitude_deg REAL,
    le_longitude_deg REAL,
    le_elevation_ft INTEGER,
    le_heading_deg_true REAL,  -- true heading (not magnetic) of the low end
    le_displaced_threshold_ft INTEGER,   -- part of the runway you may not land on
    he_ident TEXT,
    he_latitude_deg REAL,
    he_longitude_deg REAL,
    he_elevation_ft INTEGER,
    he_heading_deg_true REAL,
    he_displaced_threshold_ft INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runways_airport ON runways(airport_ident);
 
-- frequencies: radio frequencies (tower, ground, ATIS...) per airport.
CREATE TABLE IF NOT EXISTS frequencies (
    id INTEGER PRIMARY KEY,
    airport_ident TEXT,
    type TEXT,                 -- TWR, GND, ATIS, ...
    description TEXT,
    frequency_mhz REAL
);
CREATE INDEX IF NOT EXISTS idx_freq_airport ON frequencies(airport_ident);
"""
 
 
@contextmanager
def get_conn():
    """Open a database connection for use in a `with` block.
 
    Usage:
        with get_conn() as conn:
            conn.execute("SELECT ...")
 
    What happens automatically:
      * everything before `yield` runs when the block starts (open the DB),
      * the code inside your `with` block runs at the `yield`,
      * if the block finishes WITHOUT an error -> commit (save the changes),
      * in every case (success or error) -> close the connection.
    If an error happens, commit is skipped, so half-finished changes are discarded.
    """
    conn = sqlite3.connect(DB_PATH)       # open (or create) the database file
    # row_factory = sqlite3.Row makes each result row behave like a dictionary,
    # so you can write row["name"] instead of row[2].
    conn.row_factory = sqlite3.Row
    try:
        yield conn                         # hand the connection to the `with` block
        conn.commit()                      # block finished cleanly: save changes
    finally:
        conn.close()                       # always release the file
 
 
def init_db():
    """Create the database folder and all tables if they do not exist yet.
 
    Safe to call every time the app starts (main.py does exactly that).
    """
    # Make sure the folder holding the DB file exists (e.g. /data).
    # `or "."` is a small fix: if DB_PATH is just a filename with no folder,
    # dirname() returns "" and makedirs("") would crash.
    # exist_ok=True means "no error if the folder is already there".
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    with get_conn() as conn:
        # executescript runs MANY SQL statements at once (execute runs only one).
        conn.executescript(SCHEMA)