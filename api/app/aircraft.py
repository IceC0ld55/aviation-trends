"""aircraft.py - one aircraft by its registration: what it is, where it is now and its last flights.

Sources, all free:
  registry    tar1090-db (Mictronics): registration, type, year and owner of about 650,000 aircraft. Refreshed weekly.
  details     adsbdb.com: exact model, operator and country, and the usual route of a callsign.
  live        adsb.lol, or adsb.fi if that does not answer: position, speeds, wind.
  history     OpenSky Network, only with a free account (OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET in .env),
              plus the flights recorded here for aircraft that were opened or marked as flown (record_loop).
"""
import asyncio
import csv
import gzip
import io
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .common import distance_km, fetch
from .db import get_conn

router = APIRouter()

REGISTRY_URL = "https://raw.githubusercontent.com/wiedehopf/tar1090-db/csv/aircraft.csv.gz"
REGISTRY_TTL = 7 * 86400
ADSBDB = "https://api.adsbdb.com/v0"
LIVE_URLS = ("https://api.adsb.lol/v2/hex/", "https://opendata.adsb.fi/api/v2/hex/")
OPENSKY = "https://opensky-network.org/api"
OPENSKY_AUTH = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"

FLIGHTS_SHOWN = 5
HISTORY_DAYS = 14            # how far back to look; OpenSky charges per calendar day
RECORD_EVERY = 60            # seconds between two looks at the watched aircraft
WATCH_DAYS = 30              # an opened aircraft is recorded for this long
WATCH_MAX = 200              # newest first; the oldest are dropped
LOST_AFTER = 20 * 60         # no signal for this long ends a flight that was low ...
LOST_AFTER_HIGH = 4 * 3600   # ... and this long if it was high, for example over an ocean

TYPES = json.loads((Path(__file__).parent / "aircraft_types.json").read_text(encoding="utf-8"))["types"]
ENGINE_KIND = {"P": "piston", "T": "turboprop", "J": "jet", "E": "electric", "R": "rocket"}
# Registration prefix -> country, longest first when looking up. adsbdb's country is the fallback.
PREFIXES = {
    "G": "United Kingdom", "M": "Isle of Man", "2": "Guernsey", "ZJ": "Jersey", "D": "Germany", "F": "France", "N": "United States",
    "EI": "Ireland", "EJ": "Ireland", "PH": "Netherlands", "OO": "Belgium", "LX": "Luxembourg", "HB": "Switzerland", "OE": "Austria",
    "I": "Italy", "EC": "Spain", "CS": "Portugal", "SE": "Sweden", "LN": "Norway", "OY": "Denmark", "OH": "Finland", "TF": "Iceland",
    "SP": "Poland", "OK": "Czechia", "OM": "Slovakia", "HA": "Hungary", "YR": "Romania", "LZ": "Bulgaria", "SX": "Greece",
    "TC": "Turkey", "9A": "Croatia", "S5": "Slovenia", "YU": "Serbia", "E7": "Bosnia and Herzegovina", "ES": "Estonia", "YL": "Latvia",
    "LY": "Lithuania", "9H": "Malta", "5B": "Cyprus", "T7": "San Marino", "UR": "Ukraine", "RA": "Russia", "C": "Canada",
    "VH": "Australia", "ZK": "New Zealand", "ZS": "South Africa", "JA": "Japan", "HL": "South Korea", "B": "China", "VT": "India",
    "HS": "Thailand", "9M": "Malaysia", "9V": "Singapore", "PK": "Indonesia", "RP": "Philippines", "VN": "Vietnam", "A6": "United Arab Emirates",
    "A7": "Qatar", "HZ": "Saudi Arabia", "4X": "Israel", "SU": "Egypt", "CN": "Morocco", "5Y": "Kenya", "ET": "Ethiopia", "5N": "Nigeria",
    "PP": "Brazil", "PR": "Brazil", "PS": "Brazil", "PT": "Brazil", "LV": "Argentina", "CC": "Chile", "HK": "Colombia", "HP": "Panama",
    "XA": "Mexico", "XB": "Mexico", "XC": "Mexico", "VP-B": "Bermuda", "VQ-B": "Bermuda", "VP-C": "Cayman Islands",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS ac_registry (hex TEXT PRIMARY KEY, reg TEXT, reg_key TEXT, type TEXT, name TEXT, year TEXT, owner TEXT);
CREATE INDEX IF NOT EXISTS idx_ac_reg ON ac_registry(reg_key);
CREATE TABLE IF NOT EXISTS ac_cache (key TEXT PRIMARY KEY, fetched_at REAL, payload TEXT);
CREATE TABLE IF NOT EXISTS ac_watch (hex TEXT PRIMARY KEY, reg TEXT, seen_at REAL);
CREATE TABLE IF NOT EXISTS ac_flights (
    id INTEGER PRIMARY KEY, hex TEXT, source TEXT, callsign TEXT,
    start REAL, end REAL, dep TEXT, arr TEXT,
    open INTEGER DEFAULT 0, path TEXT DEFAULT '[]'      -- path: [[time, lat, lon, altitude ft or null], ...]
);
CREATE INDEX IF NOT EXISTS idx_ac_flights ON ac_flights(hex, start);
CREATE TABLE IF NOT EXISTS ac_history_days (hex TEXT, day INTEGER, PRIMARY KEY (hex, day));
"""


def init_aircraft():
    """Create this module's tables. main.py calls it at start-up."""
    with get_conn() as conn:
        conn.executescript(SCHEMA)


def reg_key(reg):
    """G-RVRM and grvrm are the same aircraft."""
    return re.sub(r"[^A-Z0-9]", "", (reg or "").upper())


def _cached(key, ttl, load):
    """load() at most once per ttl seconds. If it fails, an older answer is better than none."""
    with get_conn() as conn:
        row = conn.execute("SELECT fetched_at, payload FROM ac_cache WHERE key = ?", (key,)).fetchone()
    if row and time.time() - row["fetched_at"] < ttl:
        return json.loads(row["payload"])
    try:
        value = load()
    except Exception as e:
        print(f"aircraft: {key}: {e}")
        return json.loads(row["payload"]) if row else None
    with get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO ac_cache VALUES (?,?,?)", (key, time.time(), json.dumps(value)))
    return value


# ---------- Registry ----------

def refresh_registry():
    """Download the aircraft list if it is missing or a week old."""
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM meta WHERE key = 'ac_registry_at'").fetchone()
    if row and time.time() - float(row["value"]) < REGISTRY_TTL:
        return
    text = gzip.decompress(fetch(REGISTRY_URL, timeout=120)).decode("utf-8", "replace")
    rows = []
    for r in csv.reader(io.StringIO(text), delimiter=";", quoting=csv.QUOTE_NONE):
        r += [""] * (7 - len(r))
        if r[1]:                                    # hex; registration; type; flags; type name; year; owner
            rows.append((r[0].upper(), r[1], reg_key(r[1]), r[2], r[4], r[5].strip(), r[6].strip()))
    if len(rows) < 100_000:
        raise ValueError(f"aircraft list looks incomplete ({len(rows)} rows)")
    with get_conn() as conn:
        conn.execute("DELETE FROM ac_registry")
        conn.executemany("INSERT OR REPLACE INTO ac_registry VALUES (?,?,?,?,?,?,?)", rows)
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('ac_registry_at', ?)", (str(time.time()),))
    print(f"aircraft: registry refreshed, {len(rows)} aircraft")


def _adsbdb(path, key):
    """An adsbdb answer, or {} if it does not know the aircraft or callsign."""
    def load():
        try:
            return json.loads(fetch(f"{ADSBDB}/{path}"))["response"]
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return {}
            raise
    value = _cached(key, 7 * 86400, load)
    return value if isinstance(value, dict) else {}


def find_aircraft(code):
    """{hex, reg, type, name, year, owner, details} for a registration, or None."""
    key = reg_key(code)
    if len(key) < 2 or len(key) > 10:
        return None
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM ac_registry WHERE reg_key = ? LIMIT 1", (key,)).fetchone()
    known = dict(row) if row else None
    if not known and "-" not in code and not re.fullmatch(r"N\d[0-9A-Z]{0,4}", key):
        return None                                 # not in the list and does not look like a registration
    reg = known["reg"] if known else code.strip().upper()
    details = _adsbdb(f"aircraft/{urllib.parse.quote(reg)}", f"adsbdb:{key}").get("aircraft") or {}
    if not known and not details:
        return None
    known = known or {"hex": details["mode_s"].upper(), "reg": details["registration"], "type": details.get("icao_type"),
                      "name": None, "year": "", "owner": ""}
    return {**known, "details": details}


def _country(reg, fallback):
    """Country of registration from the prefix (G-, D-, N...), or the fallback if the prefix is not listed."""
    for n in (4, 2, 1):
        if reg[:n] in PREFIXES and (n != 1 or reg[1:2] == "-" or reg[0] in "N2"):
            return PREFIXES[reg[:n]]
    return fallback


def _engine(model, icao_type):
    """(engine, exact). The Airbus variant number names the engine maker: A320-214 has CFM engines, A320-232 IAE."""
    t = TYPES.get(icao_type or "", {})
    m = re.search(r"\b2(\d)\d[A-Z]*$", model or "")
    if icao_type in ("A319", "A320", "A321") and re.search(r"\b[12](\d)\d", (model or "")[4:]):
        maker = re.search(r"\b[12](\d)\d", model[4:]).group(1)
        if maker in "13":
            return ("CFM56-5" if maker == "1" else "IAE V2500"), True
    if icao_type in ("A19N", "A20N", "A21N") and m and m.group(1) in "57":
        return ("CFM LEAP-1A" if m.group(1) == "5" else "Pratt & Whitney PW1100G"), True
    if t.get("engine"):
        return t["engine"], False
    kind = t.get("class", "")
    return (f"{ENGINE_KIND[kind[2]].capitalize()}", False) if len(kind) == 3 and kind[2] in ENGINE_KIND else (None, False)


@router.get("/api/aircraft/{code}")
def get_aircraft(code: str):
    """What is known about one aircraft. Opening it also starts the recording of its flights."""
    ac = find_aircraft(code)
    if ac is None:
        raise HTTPException(status_code=404, detail=f"No aircraft found for '{code.strip().upper()}'")
    _watch([(ac["hex"], ac["reg"])])
    d, t = ac["details"], TYPES.get(ac["type"] or "", {})
    model = re.sub(r"^(A3\d\d|7\d7|PA-\d\d) (\d)", r"\1-\2", d.get("type") or "")       # "A320 214" -> "A320-214"
    engine, exact = _engine(model, ac["type"])
    count = t.get("class", "")[1:2]
    year = int(ac["year"]) if re.fullmatch(r"(19|20)\d\d", ac["year"] or "") else None
    return {
        "registration": ac["reg"], "hex": ac["hex"],
        "type_code": ac["type"], "type_name": t.get("name") or ac["name"] or model or None,
        "model": " ".join(x for x in (d.get("manufacturer"), model) if x) or None,
        "class": t.get("class"), "sketch": t.get("sketch"),
        "year": year, "country": _country(ac["reg"], d.get("registered_owner_country_name")),
        "operator": d.get("registered_owner") or ac["owner"].title() or None,
        "engine": engine, "engine_exact": exact, "engine_count": int(count) if count.isdigit() else None,
    }


@router.get("/api/search")
def search(q: str):
    """What a code typed into the search box is: an airport (tried first) or an aircraft."""
    code = q.strip().upper()
    with get_conn() as conn:
        row = conn.execute("SELECT ident, icao_code FROM airports WHERE ident = ? OR icao_code = ? OR iata_code = ? "
                           "ORDER BY (ident = ?) DESC LIMIT 1", (code,) * 4).fetchone()
    if row:
        return {"kind": "airport", "code": row["icao_code"] or row["ident"]}
    ac = find_aircraft(code)
    if ac:
        return {"kind": "aircraft", "code": ac["reg"]}
    raise HTTPException(status_code=404, detail=f"No airport or aircraft found for '{code}'")


# ---------- Live position ----------

_live_lock = threading.Lock()
_live_cache = {}                                    # hex -> (time, state or None)
_live_last = 0.0


def _number(v):
    """The value if it is a number, else None: the feed sometimes sends text such as "ground"."""
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _state(a, now):
    """One aircraft from the live feed, in our own field names. Missing values stay None: not every aircraft sends all."""
    last = a.get("lastPosition") or {}
    ground = a.get("alt_baro") == "ground"
    rate = _number(a.get("baro_rate"))
    wind = {"dir": a["wd"], "speed_kt": a["ws"]} if _number(a.get("wd")) is not None and _number(a.get("ws")) is not None else None
    return {
        "callsign": (a.get("flight") or "").strip() or None,
        "lat": _number(a.get("lat", last.get("lat"))), "lon": _number(a.get("lon", last.get("lon"))),
        "on_ground": ground, "alt_ft": 0 if ground else _number(a.get("alt_baro")) or _number(a.get("alt_geom")),
        "track": _number(a.get("track")), "heading": _number(a.get("true_heading")),
        "vs_fpm": rate if rate is not None else _number(a.get("geom_rate")),
        "gs_kt": _number(a.get("gs")), "tas_kt": _number(a.get("tas")), "ias_kt": _number(a.get("ias")), "mach": _number(a.get("mach")),
        "squawk": a.get("squawk"), "wind": wind, "oat_c": _number(a.get("oat")),
        "time": round(now - (_number(a.get("seen")) or 0)),
    }


def live_states(hexes, max_age=8):
    """{hex: state or None}. One request for all of them, and never more than one request a second."""
    global _live_last
    with _live_lock:
        now = time.time()
        wanted = [h for h in hexes if h not in _live_cache or now - _live_cache[h][0] > max_age]
        if wanted:
            time.sleep(max(0, 1.1 - (now - _live_last)))
            error = None
            for url in LIVE_URLS:
                try:
                    body = json.loads(fetch(url + ",".join(h.lower() for h in wanted), timeout=10))
                    break
                except Exception as e:
                    error = e
            else:
                _live_last = time.time()
                raise RuntimeError(f"live position service: {error}")
            now = _live_last = time.time()
            found = {a.get("hex", "").upper(): _state(a, now) for a in body.get("ac") or []}
            if len(_live_cache) > 2000:
                _live_cache.clear()
            _live_cache.update({h: (now, found.get(h)) for h in wanted})
        return {h: _live_cache[h][1] for h in hexes if h in _live_cache}


def _flying(s):
    """Is this state (see _state) a recent one of an aircraft in the air?"""
    return bool(s and not s["on_ground"] and s["lat"] is not None and (s["gs_kt"] or 0) > 30 and time.time() - s["time"] < 120)


# ---------- Airports along the way ----------

def nearest_airport(lat, lon, alt_ft):
    """The airport an aircraft is at, if it is low and close to one. Bigger airports win a near tie."""
    if lat is None or alt_ft is None:
        return None
    dlat, dlon = 0.12, 0.12 / max(0.1, math.cos(math.radians(lat)))
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT ident, type, latitude_deg, longitude_deg, elevation_ft FROM airports WHERE type LIKE '%_airport' "
            "AND latitude_deg BETWEEN ? AND ? AND longitude_deg BETWEEN ? AND ?",
            (lat - dlat, lat + dlat, lon - dlon, lon + dlon)).fetchall()
    bonus = {"large_airport": 4, "medium_airport": 2}
    near = [(distance_km((lat, lon), (r["latitude_deg"], r["longitude_deg"])) - bonus.get(r["type"], 0), r["ident"])
            for r in rows if alt_ft - (r["elevation_ft"] or 0) < 3000]
    return min(near)[1] if near and min(near)[0] < 9 else None


def _airport(code):
    """The airport details the page needs for a code, or None."""
    if not code:
        return None
    with get_conn() as conn:
        r = conn.execute("SELECT ident, name, iata_code, municipality, latitude_deg, longitude_deg FROM airports "
                         "WHERE ident = ? OR icao_code = ? ORDER BY (ident = ?) DESC LIMIT 1", (code,) * 3).fetchone()
    return r and {"code": r["ident"], "iata": r["iata_code"], "name": r["name"], "city": r["municipality"],
                  "lat": r["latitude_deg"], "lon": r["longitude_deg"]}


def _expected_route(callsign, position, dep):
    """(from, to) usually flown under this callsign, if it fits where the aircraft is. Callsigns get reused, so check."""
    if not callsign:
        return None, None
    route = _adsbdb(f"callsign/{urllib.parse.quote(callsign)}", f"route:{callsign}").get("flightroute") or {}
    a, b = _airport((route.get("origin") or {}).get("icao_code")), _airport((route.get("destination") or {}).get("icao_code"))
    if not a or not b or (dep and dep["code"] != a["code"]):
        return None, None
    direct = distance_km((a["lat"], a["lon"]), (b["lat"], b["lon"]))
    via = distance_km((a["lat"], a["lon"]), position) + distance_km(position, (b["lat"], b["lon"]))
    return (a, b) if via < direct * 1.15 + 100 else (None, None)


# ---------- OpenSky ----------

_token = {"value": None, "until": 0}


def _opensky_account():
    """Have the OpenSky details been filled in?"""
    return bool(os.environ.get("OPENSKY_CLIENT_ID") and os.environ.get("OPENSKY_CLIENT_SECRET"))


def _opensky(path, params):
    """Ask OpenSky, logged in if there is an account. The login token lasts about half an hour."""
    headers = {}
    if _opensky_account():
        if time.time() > _token["until"]:
            body = json.loads(fetch(OPENSKY_AUTH, data=urllib.parse.urlencode({
                "grant_type": "client_credentials", "client_id": os.environ["OPENSKY_CLIENT_ID"],
                "client_secret": os.environ["OPENSKY_CLIENT_SECRET"]}).encode()))
            _token.update(value=body["access_token"], until=time.time() + body.get("expires_in", 1800) - 60)
        headers["Authorization"] = f"Bearer {_token['value']}"
    try:
        return json.loads(fetch(f"{OPENSKY}/{path}?{urllib.parse.urlencode(params)}", headers=headers))
    except urllib.error.HTTPError as e:
        if e.code == 404:                           # OpenSky's way of saying "nothing found"
            return None
        raise


def _load_history(hexcode):
    """Fetch the past days OpenSky has not been asked for yet, two at a time, until there are enough flights.

    Whole UTC days, because the price depends on how many calendar days a request touches. Past days never change,
    so each is asked for once. Yesterday is left open for a day, in case the nightly update was not finished.
    """
    today = int(time.time() // 86400)
    with get_conn() as conn:
        done = {r["day"] for r in conn.execute("SELECT day FROM ac_history_days WHERE hex = ?", (hexcode,))}
    for last in range(today - 1, today - 1 - HISTORY_DAYS, -2):
        with get_conn() as conn:
            n = conn.execute("SELECT COUNT(*) FROM ac_flights WHERE hex = ? AND source = 'opensky' AND start >= ?",
                             (hexcode, (last + 1) * 86400)).fetchone()[0]
        if n >= FLIGHTS_SHOWN:
            return
        days = [d for d in (last - 1, last) if d not in done]
        if not days:
            continue
        found = _cached(f"opensky:{hexcode}:{days[0]}:{days[-1]}", 6 * 3600, lambda: _opensky("flights/aircraft", {
            "icao24": hexcode.lower(), "begin": days[0] * 86400, "end": (days[-1] + 1) * 86400 - 1}) or [])
        if found is None:
            raise RuntimeError("OpenSky did not answer")
        with get_conn() as conn:
            for f in found:
                known = conn.execute("SELECT 1 FROM ac_flights WHERE hex = ? AND source = 'opensky' AND start = ?",
                                     (hexcode, f["firstSeen"])).fetchone()
                if not known:
                    conn.execute("INSERT INTO ac_flights (hex, source, callsign, start, end, dep, arr) VALUES (?,'opensky',?,?,?,?,?)",
                                 (hexcode, (f.get("callsign") or "").strip() or None, f["firstSeen"], f["lastSeen"],
                                  f.get("estDepartureAirport"), f.get("estArrivalAirport")))
            conn.executemany("INSERT OR IGNORE INTO ac_history_days VALUES (?,?)",
                             [(hexcode, d) for d in days if d < today - 1])


def _track(hexcode):
    """The current flight so far, as [[time, lat, lon, altitude ft], ...]."""
    body = _cached(f"track:{hexcode}", 300, lambda: _opensky("tracks/all", {"icao24": hexcode.lower(), "time": 0}) or {}) or {}
    if time.time() - (body.get("endTime") or 0) > 3600:
        return []
    return [[p[0], p[1], p[2], None if p[3] is None else round(p[3] * 3.28084)] for p in body.get("path") or [] if p[1] is not None]


# ---------- Recording flights ----------

def _watch(pairs):
    """Record flights for these (hex, registration) pairs from now on, and forget the oldest ones."""
    with get_conn() as conn:
        conn.executemany("INSERT OR REPLACE INTO ac_watch VALUES (?,?,?)", [(h, r, time.time()) for h, r in pairs])
        conn.execute("DELETE FROM ac_watch WHERE seen_at < ? OR hex NOT IN (SELECT hex FROM ac_watch ORDER BY seen_at DESC LIMIT ?)",
                     (time.time() - WATCH_DAYS * 86400, WATCH_MAX))


class Registrations(BaseModel):
    registrations: list[str]


@router.post("/api/aircraft/watch")
def watch(body: Registrations):
    """Keep recording these aircraft. The browser sends the ones marked as flown."""
    keys = [reg_key(r) for r in body.registrations[:100]]
    with get_conn() as conn:
        rows = [r for k in keys for r in conn.execute("SELECT hex, reg FROM ac_registry WHERE reg_key = ? LIMIT 1", (k,))]
    _watch([(r["hex"], r["reg"]) for r in rows])
    return {"watched": len(rows)}


def record(hexcode, s):
    """Update the recorded flight of one aircraft from its latest state (None = not received)."""
    now = time.time()
    with get_conn() as conn:
        f = conn.execute("SELECT * FROM ac_flights WHERE hex = ? AND open = 1", (hexcode,)).fetchone()
    if _flying(s):
        point = [s["time"], round(s["lat"], 4), round(s["lon"], 4), s["alt_ft"]]
        if f is None:
            dep = nearest_airport(s["lat"], s["lon"], s["alt_ft"])
            with get_conn() as conn:
                conn.execute("INSERT INTO ac_flights (hex, source, callsign, start, end, dep, open, path) VALUES (?,'recorded',?,?,?,?,1,?)",
                             (hexcode, s["callsign"], s["time"], s["time"], dep, json.dumps([point])))
            return
        path = json.loads(f["path"])
        if point[0] > path[-1][0]:
            path.append(point)
        with get_conn() as conn:
            conn.execute("UPDATE ac_flights SET path = ?, end = ?, callsign = COALESCE(callsign, ?) WHERE id = ?",
                         (json.dumps(path), s["time"], s["callsign"], f["id"]))
        return
    if f is None:
        return
    last = json.loads(f["path"])[-1]
    landed = bool(s and s["on_ground"])
    if landed or now - last[0] > (LOST_AFTER_HIGH if (last[3] or 0) > 10000 else LOST_AFTER):
        at = (s["lat"], s["lon"], 0) if landed and s["lat"] is not None else last[1:]
        with get_conn() as conn:
            arr = nearest_airport(*at)
            conn.execute("UPDATE ac_flights SET open = 0, end = ?, arr = ? WHERE id = ?", (s["time"] if landed else last[0], arr, f["id"]))


def _record_all():
    """One round of the recorder: look at every watched aircraft."""
    with get_conn() as conn:
        hexes = [r["hex"] for r in conn.execute("SELECT hex FROM ac_watch ORDER BY seen_at DESC")]
    for i in range(0, len(hexes), 100):
        for h, s in live_states(hexes[i:i + 100], max_age=20).items():
            record(h, s)


async def record_loop():
    """Runs for as long as the API does. A failed round is simply tried again a minute later."""
    while True:
        for job in (refresh_registry, _record_all):
            try:
                await asyncio.to_thread(job)
            except Exception as e:
                print(f"aircraft: {job.__name__}: {e}")
        await asyncio.sleep(RECORD_EVERY)


# ---------- Flights of one aircraft ----------

def _merge(flights):
    """Newest first. A flight known from both sources is listed once: OpenSky's, with gaps filled from ours."""
    out = []
    for f in sorted(flights, key=lambda x: (x["source"] != "opensky", -x["start"])):
        same = next((o for o in out if f["start"] < o["end"] + 600 and o["start"] < f["end"] + 600), None)
        if same is None:
            out.append(dict(f))
        elif f["source"] != same["source"]:
            for k in ("dep", "arr", "callsign"):
                same[k] = same[k] or f[k]
    return sorted(out, key=lambda x: -x["start"])


@router.get("/api/aircraft/{code}/flights")
def get_flights(code: str):
    """The flight in progress, if any, and the last completed ones: five in total."""
    ac = find_aircraft(code)
    if ac is None:
        raise HTTPException(status_code=404, detail="No such aircraft")
    history = "ok" if _opensky_account() else "no_account"
    if history == "ok":
        try:
            _load_history(ac["hex"])
        except Exception as e:
            print(f"aircraft: history of {ac['reg']}: {e}")
            history = "error"
    with get_conn() as conn:
        rows = conn.execute("SELECT source, callsign, start, end, dep, arr FROM ac_flights WHERE hex = ? AND open = 0 "
                            "AND end - start >= 120 ORDER BY start DESC LIMIT 30", (ac["hex"],)).fetchall()
    current, live = None, "ok"
    try:
        current = _current_flight(ac["hex"])
    except Exception as e:
        print(f"aircraft: live state of {ac['reg']}: {e}")
        live = "error"
    past = [f for f in _merge([dict(r) for r in rows]) if not current or f["end"] < current["start"] + 600]
    flights = [{**f, "dep": _airport(f["dep"]), "arr": _airport(f["arr"])} for f in past[:FLIGHTS_SHOWN - bool(current)]]
    return {"current": current, "flights": flights, "history": history, "live": live}


def _current_flight(hexcode):
    """The flight in progress with its path so far, or None if the aircraft is not in the air."""
    s = live_states([hexcode])[hexcode]
    if not _flying(s):
        return None
    record(hexcode, s)
    with get_conn() as conn:
        f = conn.execute("SELECT * FROM ac_flights WHERE hex = ? AND open = 1", (hexcode,)).fetchone()
    path, dep = json.loads(f["path"]), f["dep"]
    if dep is None:                                 # recording began in mid-air: OpenSky may have seen the start
        track = _track(hexcode)
        if track and track[0][0] < path[0][0]:
            path = track + [p for p in path if p[0] > track[-1][0]]
            dep = nearest_airport(*path[0][1:])
            with get_conn() as conn:
                conn.execute("UPDATE ac_flights SET start = ?, dep = ?, path = ? WHERE id = ?", (path[0][0], dep, json.dumps(path), f["id"]))
    dep = _airport(dep)
    usual_from, to = _expected_route(s["callsign"], (s["lat"], s["lon"]), dep)
    return {
        "callsign": s["callsign"], "start": path[0][0], "end": None, "state": s, "path": path,
        "dep": dep or usual_from, "dep_expected": dep is None, "arr": to, "arr_expected": True,
    }
