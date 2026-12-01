"""TAF from the NOAA Aviation Weather Center Data API, decoded into an hourly timeline for the TAF tab.

Source: https://aviationweather.gov/data/api/ (free, no key). Results are cached for five minutes.
The raw TAF text is decoded here, which keeps metric visibility and the change groups exact.
"""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException

from .metar import KT_PER_KMH, KT_PER_MPS, M_PER_SM, category, decode_wx

router = APIRouter()

AWC_URL = "https://aviationweather.gov/api/data/taf"
USER_AGENT = "aviation-stack-learning/0.1 (personal home-lab project)"
CACHE_TTL_S = 300
MAX_BINS = 80
_cache = {}

PERIOD_RE = re.compile(r"(\d{2})(\d{2})/(\d{2})(\d{2})")
WIND_RE = re.compile(r"(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)")
FM_RE = re.compile(r"FM(\d{2})(\d{2})(\d{2})")


def parse_time(s):
    if not isinstance(s, str):
        return None
    s = s.strip().replace("Z", "")
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S"):
        try:
            return int(datetime.strptime(s, fmt).replace(tzinfo=timezone.utc).timestamp())
        except ValueError:
            pass
    return None


def resolve(day, hour, minute, ref):
    """Epoch of the first day-of-month DD at HH:MM that falls at or after `ref` (hour 24 rolls into the next day)."""
    r = datetime.fromtimestamp(ref, timezone.utc)
    base = datetime(r.year, r.month, r.day, tzinfo=timezone.utc)
    for d in range(0, 62):
        c = base + timedelta(days=d)
        if c.day == day:
            t = c + timedelta(hours=hour, minutes=minute)
            if t.timestamp() >= ref - 60:
                return int(t.timestamp())
    return None


def empty_state():
    return {"wind": None, "visibility_m": None, "visibility_plus": False, "cavok": False,
            "weather": [], "clouds": [], "vv_ft": None, "sky_code": None}


def parse_elements(tokens):
    """Weather elements of one TAF group. None means 'not stated in this group'."""
    e = {"wind": None, "visibility_m": None, "visibility_plus": False, "cavok": False,
         "weather": None, "clouds": None, "vv_ft": None, "sky_code": None}
    whole = None
    for t in tokens:
        m = WIND_RE.fullmatch(t)
        if m:
            d, sp, g, unit = m.groups()
            k = 1.0 if unit == "KT" else KT_PER_MPS if unit == "MPS" else KT_PER_KMH
            w = {"dir": None, "variable": d == "VRB", "speed_kt": round(int(sp) * k),
                 "gust_kt": round(int(g) * k) if g else None, "calm": False}
            if d != "VRB":
                w["dir"] = int(d)
            if w["speed_kt"] == 0:
                w["calm"], w["dir"] = True, None
            e["wind"] = w
            continue
        if t == "CAVOK":
            e.update(cavok=True, visibility_m=10000, visibility_plus=True, weather=[], clouds=[], sky_code="CAVOK")
            continue
        if t == "NSW":
            e["weather"] = []
            continue
        m = re.fullmatch(r"([MP])?(\d+)(?:/(\d+))?SM", t)
        if m:
            val = int(m.group(2)) / int(m.group(3)) if m.group(3) else int(m.group(2))
            if whole is not None and m.group(3):
                val += whole
            whole = None
            e["visibility_m"] = round(val * M_PER_SM)
            e["visibility_plus"] = m.group(1) == "P"
            continue
        if re.fullmatch(r"\d{1,2}", t):
            whole = int(t)
            continue
        m = re.fullmatch(r"(\d{4})", t)
        if m:
            v = int(m.group(1))
            e["visibility_m"] = 10000 if v >= 9999 else v
            e["visibility_plus"] = v >= 9999
            continue
        m = re.fullmatch(r"(FEW|SCT|BKN|OVC)(\d{3}|///)(CB|TCU|///)?", t)
        if m:
            if e["clouds"] is None:
                e["clouds"] = []
            base = None if m.group(2) == "///" else int(m.group(2)) * 100
            e["clouds"].append({"cover": m.group(1), "base_ft": base,
                                "type": m.group(3) if m.group(3) in ("CB", "TCU") else None})
            continue
        m = re.fullmatch(r"VV(\d{3}|///)", t)
        if m:
            if m.group(1) != "///":
                e["vv_ft"] = int(m.group(1)) * 100
            if e["clouds"] is None:
                e["clouds"] = []
            continue
        if t in ("SKC", "CLR", "NSC", "NCD"):
            e["clouds"], e["sky_code"] = [], t
            continue
        text = decode_wx(t)
        if text:
            if e["weather"] is None:
                e["weather"] = []
            e["weather"].append({"code": t, "text": text})
    return e


def merge_state(state, e, mode):
    """Apply a group's stated elements on top of a state. mode 'FM' also clears weather that is not restated."""
    s = dict(state)
    if e["wind"] is not None:
        s["wind"] = e["wind"]
    if e["visibility_m"] is not None:
        s["visibility_m"], s["visibility_plus"] = e["visibility_m"], e["visibility_plus"]
    if e["weather"] is not None:
        s["weather"] = list(e["weather"])
    elif mode == "FM":
        s["weather"] = []
    if e["clouds"] is not None:
        s["clouds"] = list(e["clouds"])
        s["vv_ft"] = e["vv_ft"]
        s["sky_code"] = e["sky_code"]
    if e["cavok"]:
        s["cavok"] = True
    elif e["clouds"] is not None or e["visibility_m"] is not None:
        s["cavok"] = False
    return s


def finish(state):
    s = dict(state)
    cands = [(c["base_ft"], c["cover"]) for c in s["clouds"] if c["cover"] in ("BKN", "OVC") and c["base_ft"] is not None]
    if s["vv_ft"] is not None:
        cands.append((s["vv_ft"], "VV"))
    s["ceiling_ft"], s["ceiling_cover"] = min(cands) if cands else (None, None)
    s["flight_category"], s["category_reasons"] = category(s["visibility_m"], s["ceiling_ft"])
    return s


def parse_taf(raw, valid_from=None, valid_to=None):
    toks = raw.replace("=", " ").split()
    amended = "AMD" in toks[:4]
    corrected = "COR" in toks[:4]
    idx = 0
    while idx < len(toks) and toks[idx] in ("TAF", "AMD", "COR", "RTD"):
        idx += 1
    if idx < len(toks) and re.fullmatch(r"[A-Z]{4}", toks[idx]):
        idx += 1
    if idx < len(toks) and re.fullmatch(r"\d{6}Z", toks[idx]):
        idx += 1
    hv = None
    m = PERIOD_RE.fullmatch(toks[idx]) if idx < len(toks) else None
    if m:
        hv = tuple(int(x) for x in m.groups())
        idx += 1
    rest = toks[idx:]

    if (not valid_from or not valid_to) and hv:
        valid_from = resolve(hv[0], hv[1], 0, int(time.time()) - 2 * 86400)
        valid_to = resolve(hv[2], hv[3], 0, valid_from) if valid_from else None
    if not valid_from or not valid_to:
        return None

    # split into the base forecast and its change groups
    groups = []
    cur = {"kind": "BASE", "prob": None, "period": None, "fm": None, "tokens": []}
    groups.append(cur)
    i = 0
    while i < len(rest):
        t = rest[i]
        mf = FM_RE.fullmatch(t)
        if mf:
            cur = {"kind": "FM", "prob": None, "period": None, "fm": tuple(int(x) for x in mf.groups()), "tokens": []}
            groups.append(cur)
            i += 1
            continue
        if t in ("BECMG", "TEMPO") or re.fullmatch(r"PROB[34]0", t):
            prob, kind = None, t
            if t.startswith("PROB"):
                prob, kind = int(t[4:]), "PROB"
                if i + 1 < len(rest) and rest[i + 1] == "TEMPO":
                    kind = "TEMPO"
                    i += 1
            period = None
            mp = PERIOD_RE.fullmatch(rest[i + 1]) if i + 1 < len(rest) else None
            if mp:
                period = tuple(int(x) for x in mp.groups())
                i += 1
            cur = {"kind": kind, "prob": prob, "period": period, "fm": None, "tokens": []}
            groups.append(cur)
            i += 1
            continue
        if t == "RMK":
            break
        cur["tokens"].append(t)
        i += 1

    out = []
    for g in groups:
        e = parse_elements(g["tokens"])
        if g["kind"] == "BASE":
            f, to = valid_from, valid_to
        elif g["kind"] == "FM":
            d, h, mi = g["fm"]
            f, to = resolve(d, h, mi, valid_from), valid_to
        elif g["period"]:
            d1, h1, d2, h2 = g["period"]
            f = resolve(d1, h1, 0, valid_from)
            to = resolve(d2, h2, 0, f) if f is not None else None
        else:
            f, to = valid_from, valid_to
        if f is None or to is None:
            continue
        label = f"PROB{g['prob']}" + (" TEMPO" if g["kind"] == "TEMPO" else "") if g["prob"] else g["kind"]
        out.append({"kind": g["kind"], "label": label, "from": f, "to": to, "e": e})

    base = next((g for g in out if g["kind"] == "BASE"), None)
    state0 = merge_state(empty_state(), base["e"], "FM") if base else empty_state()

    # FM changes the forecast at its start; BECMG once its period has ended
    events = sorted(
        [(g["from"], n, g) for n, g in enumerate(out) if g["kind"] == "FM"]
        + [(g["to"], n, g) for n, g in enumerate(out) if g["kind"] == "BECMG"],
        key=lambda x: (x[0], x[1]),
    )
    bins = []
    t = valid_from - valid_from % 3600
    while t < valid_to and len(bins) < MAX_BINS:
        end, mid = t + 3600, t + 1800
        state = state0
        for when, _, g in events:
            if when > mid:
                break
            state = merge_state(state, g["e"], "FM" if g["kind"] == "FM" else "BECMG")
        overlays = []
        for g in out:
            if g["kind"] not in ("TEMPO", "PROB", "BECMG"):
                continue
            if not (g["from"] < end and g["to"] > t):
                continue
            if g["kind"] == "BECMG" and g["to"] <= mid:
                continue                                    # already in force: not an overlay any more
            e = g["e"]
            overlays.append({
                "label": g["label"], "kind": g["kind"], "from": g["from"], "to": g["to"],
                "given": {"wind": e["wind"] is not None, "visibility": e["visibility_m"] is not None,
                          "weather": e["weather"] is not None, "clouds": e["clouds"] is not None},
                "state": finish(merge_state(state, e, "TEMPO")),
            })
        bins.append({
            "start": t, "end": end, "state": finish(state), "overlays": overlays,
            "fm": any(g["kind"] == "FM" and t <= g["from"] < end for g in out),
        })
        t = end

    return {
        "amended": amended, "corrected": corrected, "valid_from": valid_from, "valid_to": valid_to,
        "groups": [{"label": g["label"], "from": g["from"], "to": g["to"]} for g in out],
        "bins": bins,
    }


def format_raw(raw):
    """One change group per line, for the 'Original' box."""
    s = re.sub(r"\s+", " ", raw.replace("=", " ")).strip()
    if not s.startswith("TAF"):
        s = "TAF " + s
    s = re.sub(r"(PROB[34]0) (TEMPO)", "\\1\u00a0\\2", s)
    s = re.sub(r" (?=(?:FM\d{6}|BECMG|TEMPO|PROB[34]0)\b)", "\n", s)
    return s.replace("\u00a0", " ")


@router.get("/api/taf/{code}")
def get_taf(code: str):
    icao = code.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", icao):
        raise HTTPException(status_code=400, detail="Use a four-character ICAO code, e.g. EDDM.")
    hit = _cache.get(icao)
    if hit and time.time() - hit[0] < CACHE_TTL_S:
        return hit[1]

    url = AWC_URL + "?" + urllib.parse.urlencode({"ids": icao, "format": "json"})
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"aviationweather.gov answered HTTP {e.code}.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not reach aviationweather.gov: {e}")
    try:
        items = json.loads(body) if body.strip() else []        # an empty answer (HTTP 204) means no TAF
    except ValueError:
        raise HTTPException(status_code=502, detail="aviationweather.gov returned something that is not JSON.")
    items = [i for i in (items if isinstance(items, list) else []) if isinstance(i, dict) and i.get("rawTAF")]

    first = items[0] if items else {}
    data = {
        "station": {"icao": icao, "name": first.get("name"), "lat": first.get("lat"),
                    "lon": first.get("lon"), "elev_m": first.get("elev")},
        "source": {
            "name": "NOAA Aviation Weather Center, Data API",
            "url": "https://aviationweather.gov/data/api/",
            "retrieved_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        },
        "available": bool(items), "raw": None, "taf": None,
    }
    if items:
        it = max(items, key=lambda i: i.get("validTimeFrom") or 0)
        raw = it["rawTAF"].strip()
        data["raw"] = format_raw(raw)
        vf, vt = it.get("validTimeFrom"), it.get("validTimeTo")
        parsed = parse_taf(raw, vf if isinstance(vf, int) else None, vt if isinstance(vt, int) else None)
        if parsed:
            parsed["raw_formatted"] = data["raw"]
            parsed["issue_epoch"] = parse_time(it.get("issueTime")) or parse_time(it.get("bulletinTime")) or parsed["valid_from"]
            data["taf"] = parsed
    if len(_cache) > 200:
        _cache.clear()
    _cache[icao] = (time.time(), data)
    return data
