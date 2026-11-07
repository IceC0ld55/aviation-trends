import os
import sqlite3
from contextlib import contextmanager

DB_PATH = os.environ.get("DB_PATH", "/data/aviation.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS countries (
    code TEXT PRIMARY KEY,
    name TEXT,
    continent TEXT
);

CREATE TABLE IF NOT EXISTS airports (
    ident TEXT PRIMARY KEY,
    type TEXT,
    name TEXT,
    latitude_deg REAL,
    longitude_deg REAL,
    elevation_ft INTEGER,
    iso_country TEXT,
    iso_region TEXT,
    municipality TEXT,
    scheduled_service TEXT,
    icao_code TEXT,
    iata_code TEXT,
    local_code TEXT,
    home_link TEXT,
    wikipedia_link TEXT
);
CREATE INDEX IF NOT EXISTS idx_airports_icao ON airports(icao_code);
CREATE INDEX IF NOT EXISTS idx_airports_iata ON airports(iata_code);

CREATE TABLE IF NOT EXISTS runways (
    id INTEGER PRIMARY KEY,
    airport_ident TEXT,
    length_ft INTEGER,
    width_ft INTEGER,
    surface TEXT,
    lighted INTEGER,
    closed INTEGER,
    le_ident TEXT,
    le_latitude_deg REAL,
    le_longitude_deg REAL,
    le_elevation_ft INTEGER,
    le_heading_deg_true REAL,
    le_displaced_threshold_ft INTEGER,
    he_ident TEXT,
    he_latitude_deg REAL,
    he_longitude_deg REAL,
    he_elevation_ft INTEGER,
    he_heading_deg_true REAL,
    he_displaced_threshold_ft INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runways_airport ON runways(airport_ident);

CREATE TABLE IF NOT EXISTS frequencies (
    id INTEGER PRIMARY KEY,
    airport_ident TEXT,
    type TEXT,
    description TEXT,
    frequency_mhz REAL
);
CREATE INDEX IF NOT EXISTS idx_freq_airport ON frequencies(airport_ident);
"""


@contextmanager
def get_conn():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    with get_conn() as conn:
        conn.executescript(SCHEMA)
