"""Runway conditions: how wet, icy or snowy the runways of an airport are.

There are two free sources. UK airports send a SNOWTAM, which is part of the bulletin that notam.py downloads. Some
other airports, mostly in Russia and Central Asia, add a group such as R06R/590330 to their METAR. Everywhere else
nothing is published freely, and then the answer is an empty list: that means "not known", never "dry".
"""
import re
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException

from . import latest
from .notam import bulletin

router = APIRouter()

SNOWTAM_OLD_S = 8 * 3600      # a SNOWTAM is valid for 8 hours at most
METAR_OLD_S = 90 * 60         # as for the rest of the METAR, see MT_OLD in metar.js

# ---------- SNOWTAM ----------
# For example "01020050 02 5/1/5 100/100/100 NR/NR/NR WET/ICE/WET": time, runway, and for each third of the runway
# the condition code, the percentage covered, the depth in mm and the surface. The long names come first in the pattern
SURFACES = sorted((
    "COMPACTED SNOW", "DRY", "DRY SNOW", "DRY SNOW ON TOP OF COMPACTED SNOW", "DRY SNOW ON TOP OF ICE", "FROST", "ICE",
    "SLIPPERY WET", "SLUSH", "SPECIALLY PREPARED WINTER RUNWAY", "STANDING WATER", "WATER ON TOP OF COMPACTED SNOW",
    "WET", "WET ICE", "WET SNOW", "WET SNOW ON TOP OF COMPACTED SNOW", "WET SNOW ON TOP OF ICE", "NR"), key=len, reverse=True)


def thirds(part):
    return rf"((?:{part})(?:\s*/\s*(?:{part})){{2}})"


SNOWTAM = re.compile(
    rf"\b(\d{{8}}) (\d{{2}}[LCR]?) {thirds('[0-6]|NR')}(?: {thirds(r'[0-9]{2,3}|NR')})?(?: {thirds(r'[0-9]{2,3}|NR')})?"
    rf"(?: {thirds('|'.join(SURFACES))})?(?: (\d{{2,3}})(?![\w/]))?")


def number(text):
    return int(text) if text.isdigit() else None


def snowtam_time(mmddhhmm, now):
    """The report gives no year: it is the latest one that does not lie in the future."""
    limit = datetime.fromtimestamp(now, timezone.utc) + timedelta(days=1)
    for year in (limit.year, limit.year - 1):
        try:
            t = datetime.strptime(f"{year}{mmddhhmm}", "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
        except ValueError:                        # 29 February in another year
            continue
        if t <= limit:
            return int(t.timestamp())
    return None


def from_snowtam(lines, now):
    """(reports, remarks) from the lines of the SNOWTAMs of one airport."""
    text = re.sub(r"\s+", " ", " ".join(lines))
    newest = {}
    for m in SNOWTAM.finditer(text):
        at = snowtam_time(m[1], now)
        if at is None or (m[2] in newest and newest[m[2]]["obs"] >= at):
            continue
        split = [[v.strip() for v in re.split(r"\s*/\s*", g)] if g else ["NR"] * 3 for g in m.group(3, 4, 5, 6)]
        parts = [{"code": number(code), "cover": number(cover), "depth_mm": number(depth),
                  "surface": None if surface == "NR" else surface.capitalize()} for code, cover, depth, surface in zip(*split)]
        codes = [p["code"] for p in parts]
        newest[m[2]] = {"runway": m[2], "obs": at, "old": now - at > SNOWTAM_OLD_S, "parts": parts,
                        "least": min((c for c in codes if c is not None), default=None),
                        "complete": None not in codes, "width_m": number(m[7] or "")}
    remarks = re.sub(r"\s+", " ", SNOWTAM.sub(" ", text)).strip()
    return list(newest.values()), remarks


# ---------- METAR ----------
# For example R06R/590330: runway, deposit (5), how much is covered (9), depth (03), friction or braking action (30)
GROUP = re.compile(r"(?<!\S)R(\d{2}[LCR]?)/(?:([\d/])([\d/])([\d/]{2})|(CLRD))([\d/]{2})(?!\S)")
DEPOSITS = {"0": "Clear and dry", "1": "Damp", "2": "Wet", "3": "Frost", "4": "Dry snow", "5": "Wet snow", "6": "Slush",
            "7": "Ice", "8": "Compacted snow", "9": "Frozen ruts or ridges"}
EXTENTS = {"1": "up to 10%", "2": "11–25%", "5": "26–50%", "9": "51–100%"}
DEEP_CM = {92: 10, 93: 15, 94: 20, 95: 25, 96: 30, 97: 35, 98: 40}
BRAKING = {91: "Poor", 92: "Medium to poor", 93: "Medium", 94: "Good to medium", 95: "Good"}


def metar_depth(text):
    n = number(text)
    if n is None or n == 91:
        return None
    if n in DEEP_CM:
        return f"{DEEP_CM[n]} cm{' or more' if n == 98 else ''}"
    return "under 1 mm" if n == 0 else f"{n} mm" if n <= 90 else None


def from_metar(obs, raw, now):
    reports = []
    for runway, deposit, extent, depth, cleared, friction in GROUP.findall(re.split(r" RMK\b", raw)[0]):
        number_of = int(runway[:2])
        if 51 <= number_of <= 86:                 # the old way to write the right one of two runways: 76 is 26R
            runway = f"{number_of - 50:02d}R"
        elif number_of == 88:
            runway = "all"
        elif number_of > 36:                      # 99: the last report once more, there is no new one
            continue
        grip = number(friction)
        closed = depth == "99"
        if deposit in ("", "/") and not cleared and grip is None and not closed:
            continue                              # nothing but slashes
        normal = grip is None or grip == 95 or 40 <= grip <= 90
        depth_mm = number(depth) if depth else None
        reports.append({
            "runway": runway, "obs": obs, "old": now - obs > METAR_OLD_S, "closed": closed,
            "surface": "Cleared" if cleared else DEPOSITS.get(deposit), "cover": EXTENTS.get(extent), "depth": metar_depth(depth),
            "braking": BRAKING.get(grip) or (f"Friction 0.{grip:02d}" if grip is not None and grip <= 90 else None),
            # A METAR gives no condition code. Only these simple cases are certain: dry is 6, damp or wet up to 3 mm is 5
            "complete": True,
            "least": None if closed or not normal else 6 if deposit == "0" else 5 if deposit in ("1", "2") and (depth_mm or 0) <= 3 else None,
        })
    return reports


@router.get("/api/runwaycond/{icao}")
def get_runway_conditions(icao: str):
    """The latest runway conditions of one airport. uk: it is in the bulletin, so a report would be there if one was sent."""
    code = icao.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", code):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EGLL.")
    now = time.time()
    data = bulletin()
    ad = data["aerodromes"].get(code) if data else None
    out = {"icao": code, "uk": ad is not None, "source": None, "issued": data["issued"] if ad else None, "reports": [], "remarks": ""}
    if ad and ad["snowtam"]:
        reports, remarks = from_snowtam(ad["snowtam"], now)
        if reports:
            return {**out, "source": "SNOWTAM", "reports": reports, "remarks": remarks}
    newest = latest.one(code)
    reports = from_metar(*newest, now) if newest else []
    return {**out, "source": "METAR", "reports": reports} if reports else out
