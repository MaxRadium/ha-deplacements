"""Calculs géographiques (fonctions pures, sans dépendance à Home Assistant)."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, tzinfo
import math
from typing import Any, NamedTuple

EARTH_RADIUS_M = 6371008.8

# Un déplacement plus petit que ce seuil (ou que la précision GPS, plafonnée)
# est considéré comme du bruit GPS et n'est pas compté dans la distance.
JITTER_MIN_M = 10.0
JITTER_MAX_M = 50.0

# Vitesse minimale d'un segment pour qu'il compte comme « en déplacement ».
MOVING_SPEED_MS = 0.5

# Détection des sauts GPS aberrants (aller-retour éclair vers un point lointain) :
# - les deux segments sont rapides (> 90 km/h), ou
# - l'un est très rapide (> 180 km/h) et l'aller-retour dure moins de 15 min.
SPIKE_MIN_DIST_M = 250.0
SPIKE_MIN_SPEED_MS = 25.0
SPIKE_FAST_SPEED_MS = 50.0
SPIKE_MAX_WINDOW_S = 900.0

# Marge ajoutée au rayon des zones Home Assistant pour nommer un arrêt.
ZONE_MARGIN_M = 30.0

# Trou dans les positions (téléphone éteint, tunnel, avion…) : la ligne droite
# entre les deux points n'est pas un trajet connu. Elle est dessinée en
# pointillés et ignorée par la carte de chaleur.
GAP_MIN_DURATION_S = 900.0
GAP_MIN_DISTANCE_M = 1000.0
GAP_FAST_DISTANCE_M = 5000.0
GAP_FAST_SPEED_MS = 70.0

# La carte de chaleur est limitée en nombre de cellules (taille des échanges).
HEAT_MAX_CELLS = 60000


class Point(NamedTuple):
    """Une position horodatée (ts = timestamp Unix en secondes)."""

    ts: float
    lat: float
    lon: float
    acc: float | None


class Zone(NamedTuple):
    """Une zone Home Assistant."""

    name: str
    lat: float
    lon: float
    radius: float


@dataclass(frozen=True)
class Params:
    """Paramètres de calcul."""

    max_accuracy: float
    stop_radius: float
    stop_min_duration: float  # secondes

    @property
    def key(self) -> str:
        """Identifiant des paramètres (sert à invalider le cache)."""
        return f"{self.max_accuracy:g}|{self.stop_radius:g}|{self.stop_min_duration:g}"


def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Distance orthodromique en mètres."""
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def _speed(distance: float, duration: float) -> float:
    return math.inf if duration <= 0 else distance / duration


def remove_spikes(points: Sequence[Point]) -> list[Point]:
    """Supprime les sauts GPS isolés (A → B lointain → retour près de A, très vite)."""
    if len(points) < 3:
        return list(points)
    out = [points[0]]
    for i in range(1, len(points) - 1):
        a, b, c = out[-1], points[i], points[i + 1]
        dab = haversine(a.lat, a.lon, b.lat, b.lon)
        dbc = haversine(b.lat, b.lon, c.lat, c.lon)
        if dab > SPIKE_MIN_DIST_M and dbc > SPIKE_MIN_DIST_M:
            dac = haversine(a.lat, a.lon, c.lat, c.lon)
            if dac < 0.5 * min(dab, dbc):
                v_ab = _speed(dab, b.ts - a.ts)
                v_bc = _speed(dbc, c.ts - b.ts)
                if (v_ab > SPIKE_MIN_SPEED_MS and v_bc > SPIKE_MIN_SPEED_MS) or (
                    max(v_ab, v_bc) > SPIKE_FAST_SPEED_MS
                    and c.ts - a.ts <= SPIKE_MAX_WINDOW_S
                ):
                    continue
        out.append(b)
    out.append(points[-1])
    return out


def simplify(
    coords: Sequence[Sequence[float]], tolerance_m: float
) -> list[list[float]]:
    """Simplification Douglas-Peucker d'une liste de [lat, lon] (tolérance en m)."""
    n = len(coords)
    if n <= 2 or tolerance_m <= 0:
        return [[c[0], c[1]] for c in coords]
    lat0 = math.radians(sum(c[0] for c in coords) / n)
    ky = math.pi / 180 * EARTH_RADIUS_M
    kx = ky * math.cos(lat0)
    xy = [(c[1] * kx, c[0] * ky) for c in coords]
    keep = [False] * n
    keep[0] = keep[-1] = True
    tol2 = tolerance_m * tolerance_m
    stack = [(0, n - 1)]
    while stack:
        start, end = stack.pop()
        if end <= start + 1:
            continue
        x1, y1 = xy[start]
        x2, y2 = xy[end]
        dx, dy = x2 - x1, y2 - y1
        seg2 = dx * dx + dy * dy
        max_d2, idx = -1.0, -1
        for i in range(start + 1, end):
            px, py = xy[i]
            if seg2 == 0:
                d2 = (px - x1) ** 2 + (py - y1) ** 2
            else:
                t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / seg2))
                d2 = (px - x1 - t * dx) ** 2 + (py - y1 - t * dy) ** 2
            if d2 > max_d2:
                max_d2, idx = d2, i
        if max_d2 > tol2:
            keep[idx] = True
            stack.append((start, idx))
            stack.append((idx, end))
    return [[c[0], c[1]] for c, k in zip(coords, keep, strict=True) if k]


def is_gap(a: Point, b: Point) -> bool:
    """Vrai si rien ne permet de savoir par où on est passé entre a et b."""
    d = haversine(a.lat, a.lon, b.lat, b.lon)
    dt = b.ts - a.ts
    return (dt > GAP_MIN_DURATION_S and d > GAP_MIN_DISTANCE_M) or (
        d > GAP_FAST_DISTANCE_M and _speed(d, dt) > GAP_FAST_SPEED_MS
    )


def gap_breaks(points: Sequence[Point]) -> list[int]:
    """Indices des points qui commencent un nouveau tronçon après un trou."""
    return [i for i in range(1, len(points)) if is_gap(points[i - 1], points[i])]


def split_lines(
    coords: Sequence[Sequence[float]], breaks: Sequence[int]
) -> list[list[list[float]]]:
    """Découpe une liste de coordonnées aux indices donnés."""
    bounds = [0, *breaks, len(coords)]
    return [
        [[c[0], c[1]] for c in coords[a:b]]
        for a, b in zip(bounds, bounds[1:], strict=False)
        if b > a
    ]


def heat_grid(
    days_lines: Iterable[Sequence[Sequence[Sequence[float]]]], cell_m: float
) -> tuple[list[list[float]], float]:
    """Carte de chaleur : nombre de jours de passage par cellule.

    days_lines : pour chaque jour, ses tronçons (listes de [lat, lon]).
    Chaque cellule traversée compte au plus une fois par jour : la fréquence
    ne dépend pas du rythme d'envoi des positions par le téléphone.
    """
    days = [list(lines) for lines in days_lines]
    lat0 = next((line[0][0] for lines in days for line in lines if line), None)
    if lat0 is None:
        return [], cell_m
    while True:
        dlat = cell_m / 111_320.0
        dlon = cell_m / (111_320.0 * max(0.2, math.cos(math.radians(round(lat0, 1)))))
        step = cell_m / 2
        counts: dict[tuple[int, int], int] = {}
        # Barycentre des passages dans chaque cellule : la tache suit la route
        # réelle au lieu d'être posée au centre d'une grille (effet d'escalier).
        sums: dict[tuple[int, int], list[float]] = {}
        for lines in days:
            seen: set[tuple[int, int]] = set()
            for line in lines:
                if not line:
                    continue
                samples = [(line[0][0], line[0][1])]
                for a, b in zip(line, line[1:], strict=False):
                    n = max(1, math.ceil(haversine(a[0], a[1], b[0], b[1]) / step))
                    for k in range(1, n + 1):
                        t = k / n
                        samples.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
                for lat, lon in samples:
                    cell = (math.floor(lat / dlat), math.floor(lon / dlon))
                    seen.add(cell)
                    acc = sums.setdefault(cell, [0.0, 0.0, 0])
                    acc[0] += lat
                    acc[1] += lon
                    acc[2] += 1
            for cell in seen:
                counts[cell] = counts.get(cell, 0) + 1
        if len(counts) <= HEAT_MAX_CELLS:
            break
        cell_m *= 1.5
    cells = [
        [round(sums[c][0] / sums[c][2], 5), round(sums[c][1] / sums[c][2], 5), w]
        for c, w in counts.items()
    ]
    return cells, cell_m


def round_coords(coords: Iterable[Sequence[float]]) -> list[list[float]]:
    """Arrondit à 5 décimales (~1 m) pour alléger les échanges."""
    return [[round(c[0], 5), round(c[1], 5)] for c in coords]


def empty_day() -> dict[str, Any]:
    """Résultat d'une journée sans donnée."""
    return {
        "distance": 0.0,
        "moving": 0,
        "points": 0,
        "first": None,
        "last": None,
        "stops": [],
        "timeline": [],
        "hours": [0.0] * 24,
        "track": [],
    }


def compute_day(
    points: Sequence[Point],
    prev: Point | None,
    next_ts: float | None,
    day_start: float,
    day_end: float,
    now: float,
    tz: tzinfo,
    params: Params,
    *,
    track_tolerance: float = 10.0,
    with_points: bool = False,
) -> dict[str, Any]:
    """Calcule les statistiques d'une journée.

    points  : positions de la journée (déjà filtrées sur la précision), triées.
    prev    : dernière position connue avant le début de la journée.
    next_ts : horodatage de la première position après la fin de la journée.
    """
    real = remove_spikes(points)
    seq: list[Point] = []
    if prev is not None:
        # La journée commence là où la précédente s'est terminée.
        seq.append(Point(day_start, prev.lat, prev.lon, prev.acc))
    seq.extend(real)
    if not seq:
        return empty_day()

    # --- Distance, temps en déplacement, distance par heure -------------------
    n = len(seq)
    cum = [0.0] * n
    hours = [0.0] * 24
    distance = 0.0
    moving = 0.0
    anchor = 0
    for k in range(1, n):
        a, b = seq[anchor], seq[k]
        d = haversine(a.lat, a.lon, b.lat, b.lon)
        accuracy = max(a.acc or 0.0, b.acc or 0.0)
        threshold = max(JITTER_MIN_M, min(accuracy, JITTER_MAX_M))
        if d >= threshold:
            distance += d
            dt = b.ts - a.ts
            if dt > 0 and d / dt >= MOVING_SPEED_MS:
                moving += dt
            hours[datetime.fromtimestamp(b.ts, tz).hour] += d
            anchor = k
        cum[k] = distance

    # --- Arrêts ----------------------------------------------------------------
    # La dernière position est prolongée jusqu'à la position suivante connue
    # (ou la fin de journée / maintenant), pour mesurer la durée du dernier arrêt.
    end_ts = min(day_end, now) if next_ts is None else min(next_ts, day_end)
    ext = list(seq)
    ext_cum = list(cum)
    if end_ts > seq[-1].ts:
        last = seq[-1]
        ext.append(Point(end_ts, last.lat, last.lon, last.acc))
        ext_cum.append(cum[-1])

    radius = params.stop_radius
    stops: list[dict[str, Any]] = []
    m = len(ext)
    i = 0
    while i < m:
        clat, clon, count = ext[i].lat, ext[i].lon, 1
        j = i
        while j + 1 < m:
            p = ext[j + 1]
            if haversine(clat, clon, p.lat, p.lon) > radius:
                break
            j += 1
            count += 1
            clat += (p.lat - clat) / count
            clon += (p.lon - clon) / count
        start = ext[i].ts
        # On part au moment de la première position hors de l'arrêt.
        end = ext[j + 1].ts if j + 1 < m else ext[j].ts
        if end - start >= params.stop_min_duration:
            stops.append(
                {"lat": clat, "lon": clon, "start": start, "end": end, "i": i, "j": j}
            )
        i = j + 1

    # Fusion des arrêts successifs au même endroit (petite sortie GPS).
    merged: list[dict[str, Any]] = []
    for stop in stops:
        if merged and (
            haversine(merged[-1]["lat"], merged[-1]["lon"], stop["lat"], stop["lon"])
            <= radius
        ):
            merged[-1]["end"] = stop["end"]
            merged[-1]["j"] = stop["j"]
        else:
            merged.append(stop)

    # --- Chronologie : arrêts et trajets --------------------------------------
    timeline: list[dict[str, Any]] = []
    prev_idx, prev_time = 0, ext[0].ts
    for stop in merged:
        dist = ext_cum[stop["i"]] - ext_cum[prev_idx]
        if dist > 0:
            timeline.append(
                {
                    "type": "move",
                    "start": prev_time,
                    "end": max(prev_time, stop["start"]),
                    "distance": round(dist, 1),
                }
            )
        timeline.append(
            {
                "type": "stop",
                "start": stop["start"],
                "end": stop["end"],
                "lat": round(stop["lat"], 6),
                "lon": round(stop["lon"], 6),
            }
        )
        prev_idx, prev_time = stop["j"], stop["end"]
    dist = ext_cum[-1] - ext_cum[prev_idx]
    if dist > 0:
        timeline.append(
            {
                "type": "move",
                "start": prev_time,
                "end": max(prev_time, seq[-1].ts),
                "distance": round(dist, 1),
            }
        )

    breaks = gap_breaks(seq)
    lines = split_lines([(p.lat, p.lon) for p in seq], breaks)
    result: dict[str, Any] = {
        "distance": round(distance, 1),
        "moving": round(moving),
        "points": len(real),
        "first": real[0].ts if real else None,
        "last": real[-1].ts if real else None,
        "stops": [
            {
                "lat": round(s["lat"], 6),
                "lon": round(s["lon"], 6),
                "start": s["start"],
                "end": s["end"],
            }
            for s in merged
        ],
        "timeline": timeline,
        "hours": [round(h, 1) for h in hours],
        # Tronçons séparés par des trous ; ils se suivent dans l'ordre.
        "track": [round_coords(simplify(line, track_tolerance)) for line in lines],
    }
    if with_points:
        result["path"] = [[round(p.lat, 6), round(p.lon, 6), p.ts] for p in seq]
        result["breaks"] = breaks
    return result


def zone_name(lat: float, lon: float, zones: Sequence[Zone]) -> str | None:
    """Nom de la zone Home Assistant contenant la position (la plus proche)."""
    best: str | None = None
    best_d = math.inf
    for zone in zones:
        d = haversine(lat, lon, zone.lat, zone.lon)
        if d <= zone.radius + ZONE_MARGIN_M and d < best_d:
            best, best_d = zone.name, d
    return best


def aggregate_places(
    stops: Iterable[dict[str, Any]],
    zones: Sequence[Zone],
    radius: float,
    limit: int = 20,
) -> list[dict[str, Any]]:
    """Regroupe les arrêts par lieu (zone HA ou regroupement géographique)."""
    merge_radius = max(radius * 1.5, 150.0)
    places: list[dict[str, Any]] = []
    for stop in stops:
        duration = max(0.0, stop["end"] - stop["start"])
        name = zone_name(stop["lat"], stop["lon"], zones)
        target = None
        for place in places:
            if name is not None:
                if place["name"] == name:
                    target = place
                    break
            elif place["name"] is None and (
                haversine(place["lat"], place["lon"], stop["lat"], stop["lon"])
                <= merge_radius
            ):
                target = place
                break
        if target is None:
            places.append(
                {
                    "name": name,
                    "lat": stop["lat"],
                    "lon": stop["lon"],
                    "duration": duration,
                    "visits": 1,
                    "stops": 1,
                    "last_end": stop["end"],
                }
            )
            continue
        # Un séjour coupé à minuit (fin d'une journée = début de la suivante)
        # ne compte que pour une visite.
        if abs(stop["start"] - target["last_end"]) > 1:
            target["visits"] += 1
        target["last_end"] = stop["end"]
        target["duration"] += duration
        if name is None:
            # Barycentre de tous les arrêts regroupés
            target["stops"] += 1
            n = target["stops"]
            target["lat"] += (stop["lat"] - target["lat"]) / n
            target["lon"] += (stop["lon"] - target["lon"]) / n
    places.sort(key=lambda p: p["duration"], reverse=True)
    return [
        {
            "name": p["name"],
            "lat": round(p["lat"], 6),
            "lon": round(p["lon"], 6),
            "duration": round(p["duration"]),
            "visits": p["visits"],
        }
        for p in places[:limit]
    ]
