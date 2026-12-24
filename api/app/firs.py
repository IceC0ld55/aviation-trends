"""firs.py - flight information regions (FIRs): which one a place is in, and all of them for the Map tab.

The data file firs.json lists the smallest area first, so where outlines overlap the more specific FIR wins.
"""
import json
import math
from pathlib import Path

from fastapi import APIRouter, Response

router = APIRouter()

NEAREST_DEG = 1.0             # a place in a gap between outlines gets the closest FIR, if it is this near
_TEXT = (Path(__file__).parent / "firs.json").read_text(encoding="utf-8")
FIRS = json.loads(_TEXT)["firs"]
for _f in FIRS:
    _xs = [x for poly in _f["polygons"] for x, _ in poly[0]]
    _ys = [y for poly in _f["polygons"] for _, y in poly[0]]
    _f["bbox"] = (min(_xs), min(_ys), max(_xs), max(_ys))


def _in_ring(x, y, ring):
    inside = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        if (y0 > y) != (y1 > y) and x < (x1 - x0) * (y - y0) / (y1 - y0) + x0:
            inside = not inside
    return inside


def _edge_distance(x, y, ring):
    k = math.cos(math.radians(y))       # degrees of longitude are shorter away from the equator
    best = math.inf
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        ax, ay, dx, dy = (x0 - x) * k, y0 - y, (x1 - x0) * k, y1 - y0
        length = dx * dx + dy * dy
        t = 0 if length == 0 else max(0, min(1, -(ax * dx + ay * dy) / length))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def find_fir(lat, lon):
    """The FIR at a position, as {code, name}, or None."""
    if lat is None or lon is None:
        return None
    best, best_distance = None, NEAREST_DEG
    for f in FIRS:
        west, south, east, north = f["bbox"]
        if west <= lon <= east and south <= lat <= north and any(
                _in_ring(lon, lat, p[0]) and not any(_in_ring(lon, lat, hole) for hole in p[1:]) for p in f["polygons"]):
            return f
    for f in FIRS:
        west, south, east, north = f["bbox"]
        margin = NEAREST_DEG / max(0.1, math.cos(math.radians(lat)))
        if west - margin <= lon <= east + margin and south - NEAREST_DEG <= lat <= north + NEAREST_DEG:
            distance = min(_edge_distance(lon, lat, p[0]) for p in f["polygons"])
            if distance < best_distance:
                best, best_distance = f, distance
    return best


@router.get("/api/map/firs")
def map_firs():
    return Response(_TEXT, media_type="application/json", headers={"Cache-Control": "max-age=86400"})
