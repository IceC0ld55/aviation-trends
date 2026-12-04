"""NOTAMs via the ICAO API Data Service (it relays the FAA's DINS feed), decoded for the NOTAM tab.

Needs a free ICAO API key (100 free calls, then paid booster packs). The key stays on the server:
set ICAO_API_KEY in the environment, or paste it into the NOTAM tab (saved in data/icao_api_key.txt).
Results are cached in SQLite for three hours, so page visits and restarts do not use up calls.
"""
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .db import get_conn
from .taf import parse_time

router = APIRouter()

ICAO_URL = "https://applications.icao.int/dataservices/api/notams-realtime-list"
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
KEY_FILE = Path(os.environ.get("DB_PATH", "/data/aviation.db")).parent / "icao_api_key.txt"
NOTAM_TTL_S = 3 * 3600

# Q-code subjects (2nd and 3rd letters) and conditions (4th and 5th letters), common ones only
SUBJECTS = {
    "AC": "Control zone", "AD": "Air defence identification zone", "AE": "Control area", "AF": "Flight information region",
    "AH": "Upper control area", "AL": "Minimum usable flight level", "AN": "Area navigation route", "AO": "Oceanic control area",
    "AP": "Reporting point", "AR": "ATS route", "AT": "Terminal control area", "AU": "Upper flight information region",
    "AV": "Upper advisory area", "AX": "Significant point", "AZ": "Aerodrome traffic zone",
    "CA": "Air/ground facility", "CE": "En-route surveillance radar", "CG": "GCA system", "CL": "Selective calling system",
    "CM": "Surface movement radar", "CP": "Precision approach radar", "CR": "Surveillance radar element of PAR",
    "CS": "Secondary surveillance radar", "CT": "Terminal area surveillance radar",
    "FA": "Aerodrome", "FB": "Braking action measurement equipment", "FC": "Ceiling measurement equipment",
    "FD": "Docking system", "FF": "Fire fighting and rescue", "FG": "Ground movement control",
    "FH": "Helicopter alighting area", "FL": "Landing direction indicator", "FM": "Meteorological service",
    "FO": "Fog dispersal system", "FP": "Heliport", "FS": "Snow removal equipment", "FT": "Transmissometer",
    "FU": "Fuel availability", "FW": "Wind direction indicator", "FZ": "Customs",
    "IC": "Instrument landing system", "ID": "DME associated with ILS", "IG": "Glide path", "II": "Inner marker",
    "IL": "Localizer", "IM": "Middle marker", "IO": "Outer marker", "IS": "ILS category I", "IT": "ILS category II",
    "IU": "ILS category III", "IW": "Microwave landing system",
    "LA": "Approach lighting system", "LB": "Aerodrome beacon", "LC": "Runway centre line lights",
    "LD": "Landing direction indicator lights", "LE": "Runway edge lights", "LF": "Sequenced flashing lights",
    "LH": "High intensity runway lights", "LI": "Runway end identifier lights", "LJ": "Runway alignment indicator lights",
    "LL": "Low intensity runway lights", "LM": "Medium intensity runway lights", "LP": "PAPI",
    "LR": "All landing area lighting", "LS": "Stopway lights", "LT": "Threshold lights", "LV": "VASIS",
    "LW": "Heliport lighting", "LX": "Taxiway centre line lights", "LY": "Taxiway edge lights",
    "LZ": "Runway touchdown zone lights",
    "MA": "Movement area", "MB": "Bearing strength", "MC": "Clearway", "MD": "Declared distances",
    "MG": "Taxiing guidance system", "MH": "Runway arresting gear", "MK": "Parking area", "MM": "Daylight markings",
    "MN": "Apron", "MO": "Stopbar", "MP": "Aircraft stands", "MR": "Runway", "MS": "Stopway", "MT": "Threshold",
    "MU": "Runway turning bay", "MW": "Strip/shoulder", "MX": "Taxiway", "MY": "Rapid exit taxiway",
    "NA": "All radio navigation facilities", "NB": "Non-directional beacon", "ND": "DME", "NF": "Fan marker",
    "NL": "Locator", "NM": "VOR/DME", "NN": "TACAN", "NT": "VORTAC", "NV": "VOR", "NX": "Direction finding station",
    "PA": "Standard instrument arrival", "PD": "Standard instrument departure", "PF": "Flow control procedure",
    "PH": "Holding procedure", "PI": "Instrument approach procedure", "PK": "VFR approach procedure",
    "PM": "Aerodrome operating minima", "PN": "Noise operating restriction", "PO": "Obstacle clearance altitude",
    "PR": "Radio failure procedure", "PT": "Transition altitude/level", "PU": "Missed approach procedure",
    "PX": "Minimum holding altitude", "PZ": "ADIZ procedure",
    "RA": "Airspace reservation", "RD": "Danger area", "RM": "Military operating area", "RP": "Prohibited area",
    "RR": "Restricted area", "RT": "Temporary restricted area",
    "SA": "ATIS", "SB": "ATS reporting office", "SC": "Area control centre", "SE": "Flight information service",
    "SF": "Aerodrome flight information service", "SL": "Flow control centre", "SO": "Oceanic area control centre",
    "SP": "Approach control service", "SS": "Flight service station", "ST": "Aerodrome control tower",
    "SU": "Upper area control centre", "SV": "VOLMET broadcast", "SY": "Upper advisory service",
    "WA": "Air display", "WB": "Aerobatics", "WC": "Captive balloon or kite", "WD": "Demolition of explosives",
    "WE": "Exercises", "WF": "Air refuelling", "WG": "Glider flying", "WJ": "Banner/target towing",
    "WL": "Ascent of free balloon", "WM": "Missile, gun or rocket firing",
    "WP": "Parachute jumping, paragliding or hang gliding", "WS": "Burning or blowing gas",
    "WT": "Mass movement of aircraft", "WV": "Formation flight", "WZ": "Model flying",
    "OA": "Aeronautical information service", "OB": "Obstacle", "OL": "Obstacle lights",
}
CONDITIONS = {
    "AC": "withdrawn for maintenance", "AD": "available for daylight operation", "AF": "flight checked and reliable",
    "AG": "operating, ground checked only", "AH": "hours of service changed", "AK": "resumed normal operation",
    "AL": "operative subject to published limitations", "AM": "military operations only",
    "AN": "available for night operation", "AO": "operational", "AP": "available, prior permission required",
    "AR": "available on request", "AS": "unserviceable", "AU": "not available", "AW": "completely withdrawn",
    "AX": "previous shutdown cancelled",
    "CA": "activated", "CC": "completed", "CD": "deactivated", "CE": "erected", "CF": "frequency changed",
    "CG": "downgraded", "CH": "changed", "CL": "realigned", "CM": "displaced", "CN": "cancelled", "CO": "operating",
    "CP": "operating on reduced power", "CR": "temporarily replaced", "CS": "installed", "CT": "on test, do not use",
    "HG": "grass cutting in progress", "HV": "work completed", "HW": "work in progress", "HX": "concentration of birds",
    "LA": "operating on auxiliary power", "LB": "reserved for aircraft based there", "LC": "closed", "LD": "unsafe",
    "LE": "operating without auxiliary power", "LF": "interference", "LH": "unserviceable for heavy aircraft",
    "LI": "closed to IFR operations", "LN": "closed to night operations", "LP": "prohibited",
    "LR": "aircraft restricted to runways and taxiways", "LS": "subject to interruption", "LT": "limited",
    "LV": "closed to VFR operations", "LW": "will take place", "LX": "operating, caution advised",
}
GROUPS = {
    "M": ("movement", "Runways and movement area"), "F": ("services", "Aerodrome and services"),
    "L": ("lighting", "Lighting"), "N": ("navaids", "Navigation aids"), "I": ("navaids", "Navigation aids"),
    "C": ("comms", "Communications and ATS"), "S": ("comms", "Communications and ATS"),
    "P": ("procedures", "Procedures"), "A": ("airspace", "Airspace and warnings"),
    "R": ("airspace", "Airspace and warnings"), "W": ("airspace", "Airspace and warnings"),
    "O": ("other", "Obstacles and other"),
}
CLOSED = {"LC", "AU", "AW", "LP"}
UNSERVICEABLE = {"AS", "AC", "CT", "LD"}
LIMITED = {"LT", "LR", "LI", "LV", "LN", "LH", "LS", "LX", "AM", "AP", "AR", "AL", "CP", "HX", "AN", "AD", "LF", "LB"}
ACTIVITY = {"CA", "LW"}
WORK = {"HW", "HG"}
INFO = {"CC", "CD", "CN", "CH", "CF", "CG", "CL", "CM", "CO", "CR", "CS", "AF", "AG", "AH", "AK", "AO", "AX", "HV", "LA", "LE"}
TRAFFIC = {"I": "IFR", "V": "VFR", "K": "checklist"}
PURPOSE = {"N": "immediate attention", "B": "pre-flight briefing", "O": "flight operations", "M": "miscellaneous", "K": "checklist"}
SCOPE = {"A": "aerodrome", "E": "en-route", "W": "navigation warning", "K": "checklist"}
SEV_RANK = {"closed": 0, "unserviceable": 1, "limited": 2, "activity": 3, "work": 4, "info": 5}


def to_epoch(v):
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str):
        s = v.strip()
        if re.fullmatch(r"\d{9,11}", s):
            return int(s)
        return parse_time(s)
    return None


def dt10(s):
    """YYMMDDHHMM (UTC) to epoch seconds."""
    m = re.match(r"(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})", (s or "").strip())
    if not m:
        return None
    yy, mo, dd, hh, mi = (int(x) for x in m.groups())
    try:
        return int(datetime(2000 + yy, mo, dd, hh, mi, tzinfo=timezone.utc).timestamp())
    except ValueError:
        return None


def clean_lines(s):
    return "\n".join(re.sub(r"[ \t]+", " ", ln).strip() for ln in (s or "").splitlines() if ln.strip())


def split_fields(text):
    """The ICAO fields Q) A) B) C) D) E) F) G), found in that order."""
    marks = []
    pos = 0
    for f in "QABCDEFG":
        m = re.compile(r"(?:^|\s)" + f + r"\)\s*").search(text, pos)
        if m:
            marks.append((f, m.start(), m.end()))
            pos = m.end()
    out = {}
    for i, (f, _, e) in enumerate(marks):
        end = marks[i + 1][1] if i + 1 < len(marks) else len(text)
        out[f] = text[e:end].strip()
    return out


def parse_q(q):
    parts = [p.strip() for p in q.split("/")]
    d = {"fir": None, "qcode": None, "traffic": None, "purpose": None, "scope": None,
         "lower_fl": None, "upper_fl": None, "lat": None, "lon": None, "radius_nm": None}
    if len(parts) >= 2:
        d["fir"], d["qcode"] = parts[0] or None, (parts[1].upper() or None)
    if len(parts) >= 3 and parts[2]:
        d["traffic"] = " and ".join(TRAFFIC.get(c, c) for c in parts[2])
    if len(parts) >= 4 and parts[3]:
        d["purpose"] = ", ".join(PURPOSE.get(c, c) for c in parts[3])
    if len(parts) >= 5 and parts[4]:
        d["scope"] = " and ".join(SCOPE.get(c, c) for c in parts[4])
    if len(parts) >= 6 and parts[5].isdigit():
        d["lower_fl"] = int(parts[5])
    if len(parts) >= 7 and parts[6].isdigit():
        d["upper_fl"] = int(parts[6])
    if len(parts) >= 8:
        m = re.match(r"(\d{2})(\d{2})([NS])(\d{3})(\d{2})([EW])(\d{3})?", parts[7])
        if m:
            d["lat"] = (int(m.group(1)) + int(m.group(2)) / 60) * (1 if m.group(3) == "N" else -1)
            d["lon"] = (int(m.group(4)) + int(m.group(5)) / 60) * (1 if m.group(6) == "E" else -1)
            d["radius_nm"] = int(m.group(7)) if m.group(7) else None
            d["lat"], d["lon"] = round(d["lat"], 4), round(d["lon"], 4)
    return d


def blank():
    return {
        "id": None, "type": None, "replaces": None, "location": None, "fir": None, "qcode": None,
        "traffic": None, "purpose": None, "scope": None, "lower_fl": None, "upper_fl": None,
        "lat": None, "lon": None, "radius_nm": None, "from": None, "to": None, "permanent": False,
        "estimated": False, "schedule": None, "text": "", "lower_text": None, "upper_text": None,
    }


def parse_icao(raw):
    body = raw.replace("\r", "").strip()
    if body.startswith("(") and body.endswith(")"):
        body = body[1:-1].strip()
    m = re.match(r"([A-Z]\d{4}/\d{2})\s+NOTAM([NRC])(?:\s+([A-Z]\d{4}/\d{2}))?", body)
    if not m:
        return None
    f = split_fields(body[m.end():])
    if "Q" not in f and "A" not in f:
        return None
    n = blank()
    n["id"] = m.group(1)
    n["type"] = {"N": "NEW", "R": "REPLACE", "C": "CANCEL"}[m.group(2)]
    n["replaces"] = m.group(3)
    n.update(parse_q(f.get("Q", "")))
    n["location"] = f["A"].split()[0] if f.get("A") else None
    n["from"] = dt10(f.get("B"))
    c = (f.get("C") or "").strip().upper()
    n["permanent"] = c.startswith("PERM")
    n["estimated"] = c.endswith("EST")
    n["to"] = None if n["permanent"] else dt10(c)
    n["schedule"] = clean_lines(f.get("D", "")) or None
    n["text"] = clean_lines(f.get("E", ""))
    n["lower_text"] = (f.get("F") or "").strip() or None
    n["upper_text"] = (f.get("G") or "").strip() or None
    return n


def parse_faa(raw):
    """US domestic format, e.g.  !JFK 12/045 JFK RWY 13L/31R CLSD 2612010600-2612051800EST"""
    m = re.match(r"!?\s*([A-Z0-9]{3,4})\s+(\d{2}/\d{3})\s+(.*?)\s+(\d{10})-(\d{10}|PERM)(EST)?\s*$", raw.strip(), re.S)
    if not m:
        return None
    n = blank()
    n["location"], n["id"], n["text"] = m.group(1), m.group(2), clean_lines(m.group(3))
    n["from"] = dt10(m.group(4))
    n["permanent"] = m.group(5) == "PERM"
    n["to"] = None if n["permanent"] else dt10(m.group(5))
    n["estimated"] = bool(m.group(6))
    return n


def classify(qcode, text):
    q = (qcode or "").upper()
    subj, cond = (q[1:3], q[3:5]) if len(q) == 5 and q[0] == "Q" else ("", "")
    if cond in CLOSED:
        return "closed"
    if cond in UNSERVICEABLE:
        return "unserviceable"
    if cond in LIMITED:
        return "limited"
    if cond in ACTIVITY:
        return "activity"
    if cond in WORK:
        return "work"
    if cond in INFO:
        return "info"
    if subj[:1] in ("W", "R"):
        return "activity"
    t = (text or "").upper()
    if re.search(r"\b(CLSD|CLOSED)\b", t):
        return "closed"
    if re.search(r"\bU/S\b|UNSERVICEABLE|OUT OF SERVICE", t):
        return "unserviceable"
    if re.search(r"\bWIP\b|WORK IN PROGRESS|MAINT", t):
        return "work"
    if re.search(r"RESTRICT|LIMITED|CAUTION|\bPPR\b|PROHIBIT", t):
        return "limited"
    return "info"


def normalise(item):
    raw = (item.get("all") or item.get("message") or "").strip()
    if not raw:
        return None
    n = parse_icao(raw) or parse_faa(raw)
    if n is None:
        n = blank()
        n["text"] = clean_lines(raw)
    n["id"] = n["id"] or item.get("id")
    n["location"] = n["location"] or item.get("location")
    if not n["qcode"] and isinstance(item.get("Qcode"), str) and item["Qcode"].strip():
        n["qcode"] = item["Qcode"].strip().upper()
    if n["from"] is None:
        n["from"] = to_epoch(item.get("startdate"))
    if n["to"] is None and not n["permanent"]:
        ed = to_epoch(item.get("enddate"))
        if ed and n["from"] and ed - n["from"] > 40 * 365 * 86400:
            n["permanent"] = True                     # the provider marks PERM as start + 100 years
        else:
            n["to"] = ed
    n["published"] = to_epoch(item.get("Created")) or n["from"]
    crit = item.get("criticality")
    n["criticality"] = crit if isinstance(crit, (int, float)) else None

    q = n["qcode"] or ""
    subj = SUBJECTS.get(q[1:3]) if len(q) == 5 and q[0] == "Q" else None
    cond = CONDITIONS.get(q[3:5]) if len(q) == 5 and q[0] == "Q" else None
    if n["type"] == "CANCEL":
        n["title"] = f"Cancels {n['replaces'] or 'an earlier NOTAM'}"
        n["severity"] = "info"
    else:
        n["title"] = f"{subj} — {cond}" if subj and cond else subj or item.get("Subject") or item.get("Area") or "NOTAM"
        n["severity"] = classify(q, n["text"])
    grp = GROUPS.get(q[1], ("other", "Other")) if len(q) == 5 and q[0] == "Q" else ("other", "Other")
    n["group"], n["group_label"] = grp
    n["raw"] = raw
    return n


class KeyIn(BaseModel):
    key: str


def get_key():
    k = os.environ.get("ICAO_API_KEY", "").strip()
    if k:
        return k
    try:
        return KEY_FILE.read_text().strip()
    except OSError:
        return ""


def ensure(conn):
    conn.execute("CREATE TABLE IF NOT EXISTS notam_cache (icao TEXT PRIMARY KEY, fetched_at INTEGER, payload TEXT)")
    conn.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")


def call_count(conn):
    row = conn.execute("SELECT value FROM meta WHERE key = 'icao_calls'").fetchone()
    return int(row["value"]) if row else 0


@router.get("/api/notam-key")
def key_status():
    env = os.environ.get("ICAO_API_KEY", "").strip()
    source = "environment" if env else None
    if not env:
        try:
            source = "file" if KEY_FILE.read_text().strip() else None
        except OSError:
            source = None
    with get_conn() as conn:
        ensure(conn)
        calls = call_count(conn)
    return {"set": bool(source), "source": source, "calls_used": calls}


@router.post("/api/notam-key")
def save_key(body: KeyIn):
    key = body.key.strip()
    if not re.fullmatch(r"[A-Za-z0-9._\-]{8,200}", key):
        raise HTTPException(status_code=400, detail="That does not look like an API key (letters, digits, - _ . only).")
    KEY_FILE.write_text(key + "\n")
    try:
        os.chmod(KEY_FILE, 0o600)
    except OSError:
        pass
    return {"set": True}


@router.delete("/api/notam-key")
def delete_key():
    try:
        KEY_FILE.unlink()
    except OSError:
        pass
    return {"set": bool(os.environ.get("ICAO_API_KEY", "").strip())}


@router.get("/api/notams/{icao}")
def get_notams(icao: str, refresh: bool = False):
    code = icao.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", code):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EDDM.")
    with get_conn() as conn:
        ensure(conn)
        row = conn.execute("SELECT fetched_at, payload FROM notam_cache WHERE icao = ?", (code,)).fetchone()
        calls = call_count(conn)
    if row and not refresh and time.time() - row["fetched_at"] < NOTAM_TTL_S:
        data = json.loads(row["payload"])
        data["cached"] = True
        data["calls_used"] = calls
        return data
    key = get_key()
    if not key:
        return {"needs_key": True, "icao": code, "notams": [], "calls_used": calls}

    url = ICAO_URL + "?" + urllib.parse.urlencode({"api_key": key, "format": "json", "criticality": "", "locations": code})
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=40) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 429):
            raise HTTPException(status_code=502, detail=f"The ICAO API refused the request (HTTP {e.code}). Check the API key and its remaining free calls.")
        raise HTTPException(status_code=502, detail=f"The ICAO API answered HTTP {e.code}.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach the ICAO API: {e}")
    try:
        parsed = json.loads(body)
    except ValueError:
        raise HTTPException(status_code=502, detail=f"The ICAO API did not return JSON: {body.strip()[:160]}")

    items = parsed if isinstance(parsed, list) else None
    if items is None and isinstance(parsed, dict):
        lists = [v for v in parsed.values() if isinstance(v, list)]
        if lists:
            items = lists[0]
        elif parsed:
            raise HTTPException(status_code=502, detail=f"The ICAO API said: {str(parsed)[:160]}")
    items = [i for i in (items or []) if isinstance(i, dict)]

    notams = []
    for it in items:
        try:
            n = normalise(it)
        except Exception:
            n = None
        if n:
            notams.append(n)
    notams.sort(key=lambda n: (SEV_RANK.get(n["severity"], 9), n["from"] or 0))

    now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    with get_conn() as conn:
        ensure(conn)
        calls = call_count(conn) + 1
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('icao_calls', ?)", (str(calls),))
    data = {
        "icao": code, "fetched_at": now_iso, "cached": False, "count": len(notams), "notams": notams,
        "calls_used": calls,
        "source": {"name": "ICAO API Data Service (FAA DINS feed)", "url": "https://icao.int/safety/iStars/Pages/Get-NOTAM-Data.aspx"},
        "sample": [{k: (v if len(str(v)) < 400 else str(v)[:400]) for k, v in it.items()} for it in items[:2]],
    }
    with get_conn() as conn:
        ensure(conn)
        conn.execute("INSERT OR REPLACE INTO notam_cache VALUES (?,?,?)", (code, int(time.time()), json.dumps(data)))
    return data
