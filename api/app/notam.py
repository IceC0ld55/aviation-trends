"""NOTAMs for UK aerodromes, from the pre-flight information bulletin (PIB) that NATS publishes as one XML file.

NATS renews the file about a minute after every full hour. It is downloaded three minutes past, and kept in the data folder, so restarts do not download it again.
"""
import asyncio
import logging
import math
import os
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException

from .common import KM_PER_NM, distance_km, fetch
from .db import get_conn

router = APIRouter()
log = logging.getLogger("uvicorn.error")

PIB_URL = "https://pibs.nats.co.uk/operational/pibs/PIB.xml"
PIB_FILE = Path(os.environ.get("DB_PATH", "/data/aviation.db")).parent / "uk_pib.xml"
SLOT_S, PAST_S = 3600, 180    # every hour, at three minutes past
RETRY_S = 600                 # after a failed download
MAX_BYTES = 30_000_000
NEAR_NM = 10                  # airspace warnings are listed when their area comes this close to the aerodrome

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
    "WO": "Lasers or searchlights", "WU": "Unmanned aircraft", "WY": "Aerial survey", "GW": "GNSS (GPS) signal",
    "FI": "Aircraft de-icing", "RO": "Overflying restriction",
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
    "TT": "AIP change coming into force",
}
CLOSED = {"LC", "AU", "AW", "LP"}
UNSERVICEABLE = {"AS", "AC", "CT", "LD"}
LIMITED = {"LT", "LR", "LI", "LV", "LN", "LH", "LS", "LX", "AM", "AP", "AR", "AL", "CP", "HX", "AN", "AD", "LF", "LB"}
ACTIVITY = {"CA", "LW"}
WORK = {"HW", "HG"}
INFO = {"CC", "CE", "CD", "CN", "CH", "CF", "CG", "CL", "CM", "CO", "CR", "CS", "AF", "AG", "AH", "AK", "AO", "AX", "HV", "LA", "LE", "TT"}
SEV_RANK = {"closed": 0, "unserviceable": 1, "limited": 2, "activity": 3, "work": 4, "info": 5}


# ---------- download ----------
def last_slot():
    """When the latest scheduled download was due."""
    return (time.time() - PAST_S) // SLOT_S * SLOT_S + PAST_S


def file_age():
    """Age of the downloaded file in seconds; infinite if there is none."""
    try:
        return time.time() - PIB_FILE.stat().st_mtime
    except OSError:
        return math.inf


def download():
    """Fetch the bulletin and replace the old file, but only if the new one looks right."""
    body = fetch(PIB_URL, timeout=60, max_bytes=MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError("the file is unexpectedly large")
    if ET.fromstring(body).find("FIRSection/ADSection") is None:      # never replace a good file with an error page
        raise ValueError("the file has no aerodrome sections")
    tmp = PIB_FILE.with_suffix(".tmp")
    tmp.write_bytes(body)
    tmp.replace(PIB_FILE)
    bulletin()                                    # decode it now, so that the first visitor does not wait


async def refresh_loop():
    """Runs for as long as the API does. main.py starts it."""
    while True:
        failed = False
        if time.time() - file_age() < last_slot():
            try:
                await asyncio.to_thread(download)
            except Exception as e:
                log.warning("UK NOTAM download failed: %s", e)
                failed = True
        next_slot = last_slot() + SLOT_S - time.time() + 1
        await asyncio.sleep(min(RETRY_S, next_slot) if failed else next_slot)


# ---------- decoding ----------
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
    """Text without empty lines and repeated spaces."""
    return "\n".join(re.sub(r"[ \t]+", " ", ln).strip() for ln in (s or "").splitlines() if ln.strip())


def classify(qcode, text):
    """How serious a NOTAM is: from its Q-code if it has a useful one, else from words in the text."""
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


def coordinates(s):
    """"5320N00251W" -> (53.33, -2.85), or None."""
    m = re.fullmatch(r"(\d{2})(\d{2})([NS])(\d{3})(\d{2})([EW])", (s or "").strip())
    if not m:
        return None
    lat = (int(m.group(1)) + int(m.group(2)) / 60) * (1 if m.group(3) == "N" else -1)
    lon = (int(m.group(4)) + int(m.group(5)) / 60) * (1 if m.group(6) == "E" else -1)
    return lat, lon


def convert(el):
    """One <Notam> element. area is (position, radius in NM) and stays on the server."""
    def text(path):
        return (el.findtext(path) or "").strip()

    subject, condition = SUBJECTS.get(text("QLine/Code23")), CONDITIONS.get(text("QLine/Code45"))
    title = f"{subject}: {condition}" if subject and condition else subject or "Notice"
    body = clean_lines(text("ItemE"))
    end = text("EndValidity")
    radius = text("Radius")
    return {
        "id": f"{text('Series')}{text('Number').zfill(4)}/{text('Year')}",
        "title": title,
        "severity": classify(f"Q{text('QLine/Code23')}{text('QLine/Code45')}", body),
        "text": body,
        "from": dt10(text("StartValidity")),
        "to": dt10(end),
        "permanent": end == "PERM",
        "estimated": text("Estimation") == "EST",
        "schedule": clean_lines(text("ItemD")) or None,
        "lower": text("ItemF") or None,
        "upper": text("ItemG") or None,
        "area": (coordinates(text("Coordinates")), int(radius) if radius.isdigit() else None),
    }


_parsed = {"mtime": None, "data": None}


def bulletin():
    """The decoded file, or None before the first download. It is only decoded again after it has changed."""
    try:
        mtime = PIB_FILE.stat().st_mtime
    except OSError:
        return None
    if _parsed["mtime"] != mtime:
        root = ET.parse(PIB_FILE).getroot()
        aerodromes = {}
        for ad in root.iterfind("FIRSection/ADSection"):
            aerodromes[ad.findtext("Code")] = {
                "notams": [convert(n) for n in ad.iterfind("NotamList/Notam")],
                # The first item only repeats the location
                "snowtam": [i.text.strip() for m in ad.iterfind("Snowtam/TAMMessage")
                            for i in m.findall("TAMItemList/TAMItem")[1:] if i.text],
            }
        warnings = {n["id"]: n for n in map(convert, root.iterfind("FIRSection/Warnings/NotamList/Notam"))}
        _parsed["data"] = {"issued": root.findtext("AreaPIBHeader/Issued"), "aerodromes": aerodromes, "warnings": list(warnings.values())}
        _parsed["mtime"] = mtime
    return _parsed["data"]


@router.get("/api/notams/{icao}")
def get_notams(icao: str):
    """NOTAMs of one UK aerodrome, and airspace warnings near it."""
    code = icao.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", code):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EGLL.")
    data = bulletin()
    if data is None:
        raise HTTPException(status_code=503, detail="The UK NOTAM file has not been downloaded yet. Try again in a few minutes.")
    with get_conn() as conn:
        row = conn.execute("SELECT latitude_deg, longitude_deg FROM airports WHERE icao_code = ? OR ident = ? LIMIT 1", (code, code)).fetchone()
    here = (row["latitude_deg"], row["longitude_deg"]) if row and row["latitude_deg"] is not None else None

    now = time.time()

    def listed(notams):
        live = [n for n in notams if n["permanent"] or n["to"] is None or n["to"] > now]
        live.sort(key=lambda n: ((n["from"] or 0) > now, SEV_RANK[n["severity"]], n["from"] or 0))
        return [{k: v for k, v in n.items() if k != "area"} for n in live]

    def near(n):
        centre, radius = n["area"]
        return centre and radius is not None and radius < 999 and distance_km(here, centre) <= (radius + NEAR_NM) * KM_PER_NM

    ad = data["aerodromes"].get(code)
    own = {n["id"] for n in ad["notams"]} if ad else set()
    return {
        "icao": code,
        "covered": ad is not None,
        "issued": data["issued"],
        "stale": file_age() > 2 * SLOT_S,
        "notams": listed(ad["notams"]) if ad else [],
        "nearby": listed([n for n in data["warnings"] if n["id"] not in own and near(n)]) if here else [],
        "near_nm": NEAR_NM,
        "snowtam": ad["snowtam"] if ad else [],
    }
