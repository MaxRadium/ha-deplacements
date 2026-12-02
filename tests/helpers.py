"""Génération de journées synthétiques."""

from __future__ import annotations

from datetime import datetime, timedelta
import random
from zoneinfo import ZoneInfo

from custom_components.deplacements.geo import Point

PARIS = ZoneInfo("Europe/Paris")
HOME = (48.8200, 1.9500)
WORK = (48.8050, 2.1200)


def _lerp(a, b, t):
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def synthetic_day(day: datetime, seed: int = 1, glitch: bool = True) -> list[Point]:
    """Maison → travail → maison, avec bruit GPS et un saut aberrant."""
    rnd = random.Random(seed)

    def at(h, m, s=0):
        return (day + timedelta(hours=h, minutes=m, seconds=s)).timestamp()

    def jitter(pos, meters=3.0):
        d = meters / 111_000
        return (pos[0] + rnd.uniform(-d, d), pos[1] + rnd.uniform(-d, d))

    pts: list[Point] = []
    t = at(0, 0, 30)
    while t < at(7, 45):
        lat, lon = jitter(HOME)
        pts.append(Point(t, lat, lon, 10.0))
        t += 15 * 60
    for i in range(61):  # 07:45 → 08:15, toutes les 30 s
        lat, lon = _lerp(HOME, WORK, i / 60)
        pts.append(Point(at(7, 45) + 30 * i, lat, lon, 8.0))
    t = at(8, 35)
    while t < at(17, 0):
        lat, lon = jitter(WORK)
        pts.append(Point(t, lat, lon, 15.0))
        t += 20 * 60
    if glitch:
        pts.append(Point(at(12, 0, 0), WORK[0] + 0.03, WORK[1], 20.0))  # ~3,3 km
        pts.append(Point(at(12, 0, 30), *jitter(WORK), 15.0))
    for i in range(61):  # 17:00 → 17:30
        lat, lon = _lerp(WORK, HOME, i / 60)
        pts.append(Point(at(17, 0) + 30 * i, lat, lon, 8.0))
    t = at(18, 0)
    while t < at(23, 55):
        lat, lon = jitter(HOME)
        pts.append(Point(t, lat, lon, 10.0))
        t += 30 * 60
    pts.sort(key=lambda p: p.ts)
    return pts
