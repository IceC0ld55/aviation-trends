"""METAR from the NOAA Aviation Weather Center Data API, decoded for the METAR tab.

Source: https://aviationweather.gov/data/api/ (free, no key). Results are cached for two minutes.
"""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException

router = APIRouter()

AWC_URL = "https://aviationweather.gov/api/data/metar"
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
CACHE_TTL_S = 120
_cache = {}

KT_PER_MPS = 1.943844
KT_PER_KMH = 0.539957
M_PER_SM = 1609.344
INHG_TO_HPA = 33.8639

WX_PHEN = {
    "DZ": "drizzle", "RA": "rain", "SN": "snow", "SG": "snow grains", "IC": "ice crystals", "PL": "ice pellets",
    "GR": "hail", "GS": "small hail", "UP": "unknown precipitation", "BR": "mist", "FG": "fog", "FU": "smoke",
    "VA": "volcanic ash", "DU": "dust", "SA": "sand", "HZ": "haze", "PY": "spray", "PO": "dust whirls",
    "SQ": "squalls", "FC": "funnel cloud", "SS": "sandstorm", "DS": "duststorm",
}
WX_DESC = {"MI": "shallow", "PR": "partial", "BC": "patches of", "DR": "low drifting", "BL": "blowing", "FZ": "freezing"}
WX_RE = re.compile(
    r"^(\+|-|VC)?(MI|PR|BC|DR|BL|SH|TS|FZ)?"
    r"((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)*)$"
)
CAT_ORDER = ["VFR", "MVFR", "IFR", "LIFR"]


def decode_wx(tok):
    m = WX_RE.match(tok)
    if not m:
        return None
    inten, desc, phen = m.groups()
    if not desc and not phen:
        return None
    base = " and ".join(WX_PHEN[phen[i:i + 2]] for i in range(0, len(phen), 2))
    if desc == "TS":
        text = "thunderstorm" + (f" with {base}" if base else "")
    elif desc == "SH":
        text = f"{base} showers" if base else "showers"
    elif desc:
        text = f"{WX_DESC[desc]} {base}".strip()
    else:
        text = base
    if inten == "+":
        text = "heavy " + text
    elif inten == "-":
        text = "light " + text
    elif inten == "VC":
        text += " in the vicinity"
    return text[:1].upper() + text[1:]


def _temp(s):
    if not s or s == "//":
        return None
    return -int(s[1:]) if s.startswith("M") else int(s)


def parse_metar(raw):
    toks = raw.replace("=", " ").split()
    r = {
        "raw": raw.strip(), "type": None, "icao": None, "day": None, "hour": None, "minute": None,
        "auto": False, "cor": False,
        "wind": {"dir": None, "variable": False, "speed_kt": None, "gust_kt": None,
                 "var_from": None, "var_to": None, "calm": False},
        "visibility_m": None, "visibility_plus": False, "cavok": False, "sky_code": None,
        "rvr": [], "weather": [], "clouds": [], "vv_ft": None,
        "temp_c": None, "dewpoint_c": None, "qnh_hpa": None, "trend": None, "remarks": None,
    }
    whole = None
    section = "main"
    trend, rmk = [], []
    for t in toks:
        if section == "rmk":
            rmk.append(t)
            continue
        if t == "RMK":
            section = "rmk"
            continue
        if section == "main" and t in ("NOSIG", "BECMG", "TEMPO", "TREND"):
            section = "trend"
        if section == "trend":
            trend.append(t)
            continue
        if t in ("METAR", "SPECI"):
            r["type"] = t
            continue
        if t == "AUTO":
            r["auto"] = True
            continue
        if t in ("COR", "CCA", "CCB"):
            r["cor"] = True
            continue
        m = re.fullmatch(r"(\d{2})(\d{2})(\d{2})Z", t)
        if m:
            r["day"], r["hour"], r["minute"] = (int(g) for g in m.groups())
            continue
        if r["icao"] is None and re.fullmatch(r"[A-Z]{4}", t):
            r["icao"] = t
            continue
        m = re.fullmatch(r"(\d{3}|VRB|///)(\d{2,3}|//)(?:G(\d{2,3}))?(KT|MPS|KMH)", t)
        if m:
            d, sp, g, unit = m.groups()
            k = 1.0 if unit == "KT" else KT_PER_MPS if unit == "MPS" else KT_PER_KMH
            w = r["wind"]
            if d == "VRB":
                w["variable"] = True
            elif d != "///":
                w["dir"] = int(d)
            if sp != "//":
                w["speed_kt"] = round(int(sp) * k)
            if g:
                w["gust_kt"] = round(int(g) * k)
            if w["speed_kt"] == 0:
                w["calm"] = True
                w["dir"] = None
            continue
        m = re.fullmatch(r"(\d{3})V(\d{3})", t)
        if m:
            r["wind"]["var_from"], r["wind"]["var_to"] = int(m.group(1)), int(m.group(2))
            continue
        if t == "CAVOK":
            r["cavok"] = True
            r["sky_code"] = "CAVOK"
            r["visibility_m"] = 10000
            r["visibility_plus"] = True
            continue
        m = re.fullmatch(r"([MP])?(\d+)(?:/(\d+))?SM", t)
        if m:
            val = int(m.group(2)) / int(m.group(3)) if m.group(3) else int(m.group(2))
            if whole is not None and m.group(3):
                val += whole
            whole = None
            r["visibility_m"] = round(val * M_PER_SM)
            r["visibility_plus"] = m.group(1) == "P"
            continue
        if re.fullmatch(r"\d{1,2}", t):
            whole = int(t)
            continue
        m = re.fullmatch(r"(\d{4})(NDV)?", t)
        if m and r["visibility_m"] is None:
            v = int(m.group(1))
            r["visibility_m"] = 10000 if v >= 9999 else v
            r["visibility_plus"] = v >= 9999
            continue
        if re.fullmatch(r"\d{4}(?:N|NE|E|SE|S|SW|W|NW)", t):
            continue
        m = re.fullmatch(r"R(\d{2}[LCR]?)/([PM])?(\d{4})(?:V([PM])?(\d{4}))?([UDN])?(FT)?", t)
        if m:
            r["rvr"].append({"runway": m.group(1), "value": int(m.group(3)), "prefix": m.group(2) or "",
                             "unit": "ft" if m.group(7) else "m", "trend": m.group(6)})
            continue
        m = re.fullmatch(r"(FEW|SCT|BKN|OVC)(\d{3}|///)(CB|TCU|///)?", t)
        if m:
            base = None if m.group(2) == "///" else int(m.group(2)) * 100
            r["clouds"].append({"cover": m.group(1), "base_ft": base,
                                "type": m.group(3) if m.group(3) in ("CB", "TCU") else None})
            continue
        m = re.fullmatch(r"VV(\d{3}|///)", t)
        if m:
            if m.group(1) != "///":
                r["vv_ft"] = int(m.group(1)) * 100
            continue
        if t in ("SKC", "CLR", "NSC", "NCD"):
            r["sky_code"] = t
            continue
        m = re.fullmatch(r"(M?\d{2}|//)/(M?\d{2}|//)?", t)
        if m:
            r["temp_c"], r["dewpoint_c"] = _temp(m.group(1)), _temp(m.group(2))
            continue
        m = re.fullmatch(r"Q(\d{4})", t)
        if m:
            r["qnh_hpa"] = int(m.group(1))
            continue
        m = re.fullmatch(r"A(\d{4})", t)
        if m:
            r["qnh_hpa"] = round(int(m.group(1)) / 100 * INHG_TO_HPA)
            continue
        text = decode_wx(t)
        if text:
            r["weather"].append({"code": t, "text": text})

    r["trend"] = " ".join(trend) or None
    r["remarks"] = " ".join(rmk) or None
    cands = [(c["base_ft"], c["cover"]) for c in r["clouds"] if c["cover"] in ("BKN", "OVC") and c["base_ft"] is not None]
    if r["vv_ft"] is not None:
        cands.append((r["vv_ft"], "VV"))
    r["ceiling_ft"], r["ceiling_cover"] = min(cands) if cands else (None, None)
    return r


def category(vis_m, ceil_ft):
    """FAA flight categories. Returns (category, list of limiting factors)."""
    cv = cc = 0
    if vis_m is not None:
        cv = 3 if vis_m < 1609 else 2 if vis_m < 4828 else 1 if vis_m <= 8047 else 0
    if ceil_ft is not None:
        cc = 3 if ceil_ft < 500 else 2 if ceil_ft < 1000 else 1 if ceil_ft <= 3000 else 0
    worst = max(cv, cc)
    reasons = []
    if worst > 0:
        if cv == worst:
            reasons.append("visibility")
        if cc == worst:
            reasons.append("ceiling")
    return CAT_ORDER[worst], reasons


def infer_epoch(day, hour, minute):
    """Observation time from DDHHMMZ when the API gave no timestamp."""
    now = datetime.now(timezone.utc)
    year, month = now.year, now.month
    for _ in range(3):
        try:
            cand = datetime(year, month, day, hour, minute, tzinfo=timezone.utc)
        except ValueError:
            cand = None
        if cand is not None and cand <= now + timedelta(hours=3):
            return int(cand.timestamp())
        month -= 1
        if month == 0:
            month, year = 12, year - 1
    return None


def convert(item):
    raw = (item.get("rawOb") or "").strip()
    if not raw:
        return None
    rep = parse_metar(raw)
    epoch = item.get("obsTime")
    if not isinstance(epoch, (int, float)):
        epoch = infer_epoch(rep["day"], rep["hour"], rep["minute"]) if rep["day"] else None
    if epoch is None:
        return None
    rep["obs_epoch"] = int(epoch)
    rep["obs_time"] = datetime.fromtimestamp(int(epoch), timezone.utc).isoformat(timespec="minutes").replace("+00:00", "Z")
    if not rep["type"]:
        rep["type"] = item.get("metarType") or "METAR"
    if rep["temp_c"] is None and isinstance(item.get("temp"), (int, float)):
        rep["temp_c"] = item["temp"]
    if rep["dewpoint_c"] is None and isinstance(item.get("dewp"), (int, float)):
        rep["dewpoint_c"] = item["dewp"]
    if rep["qnh_hpa"] is None and isinstance(item.get("altim"), (int, float)):
        rep["qnh_hpa"] = round(item["altim"])
    rep["flight_category"], rep["category_reasons"] = category(rep["visibility_m"], rep["ceiling_ft"])
    return rep


@router.get("/api/metar/{code}")
def get_metar(code: str, hours: int = 24):
    icao = code.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", icao):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EDDM.")
    hours = max(1, min(hours, 48))
    key = (icao, hours)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_TTL_S:
        return hit[1]

    url = AWC_URL + "?" + urllib.parse.urlencode({"ids": icao, "format": "json", "hours": hours})
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"aviationweather.gov answered HTTP {e.code}.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach aviationweather.gov: {e}")

    try:
        items = json.loads(body) if body.strip() else []      # an empty answer (HTTP 204) means no reports
    except ValueError:
        raise HTTPException(status_code=502, detail="aviationweather.gov returned something that is not JSON.")
    if not isinstance(items, list):
        items = []

    reports = []
    for item in items:
        try:
            rep = convert(item)
        except Exception:
            rep = None
        if rep:
            reports.append(rep)
    reports.sort(key=lambda x: x["obs_epoch"], reverse=True)

    first = items[0] if items and isinstance(items[0], dict) else {}
    data = {
        "station": {"icao": icao, "name": first.get("name"), "lat": first.get("lat"),
                    "lon": first.get("lon"), "elev_m": first.get("elev")},
        "reports": reports,
        "source": {
            "name": "NOAA Aviation Weather Center, Data API",
            "url": "https://aviationweather.gov/data/api/",
            "retrieved_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        },
    }
    if len(_cache) > 200:
        _cache.clear()
    _cache[key] = (time.time(), data)
    return data
