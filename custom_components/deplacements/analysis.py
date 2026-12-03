"""Construction des vues jour / semaine / mois / année et de l'export GPX.

Fonctions bloquantes, à exécuter dans un exécuteur.
"""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta, tzinfo
from typing import Any
from xml.sax.saxutils import escape, quoteattr

from .const import CACHE_VERSION
from .geo import (
    Params,
    Zone,
    aggregate_places,
    compute_day,
    heat_grid,
    remove_spikes,
    round_coords,
    simplify,
    zone_name,
)
from .store import PointStore

ACTIVE_DAY_MIN_DISTANCE = 200.0  # m
TRACK_TOLERANCE = {"week": 10.0, "month": 20.0, "year": 60.0}
HEAT_CELL_M = {"day": 15.0, "week": 20.0, "month": 30.0, "year": 40.0}
# Traces du style « Traces » : plus fines que celles de la vue, pour que les
# passages répétés se superposent au lieu de former des lignes parallèles.
HEAT_LINE_TOLERANCE = {"day": 10.0, "week": 10.0, "month": 10.0, "year": 15.0}


@dataclass(frozen=True)
class Context:
    """Contexte de calcul."""

    tz: tzinfo
    params: Params
    zones: tuple[Zone, ...]
    now: float

    @property
    def cache_key(self) -> str:
        """Clé de validité du cache."""
        return f"v{CACHE_VERSION}|{self.params.key}"

    @property
    def today(self) -> date:
        """Date locale du jour."""
        return datetime.fromtimestamp(self.now, self.tz).date()


def day_bounds(day: date, tz: tzinfo) -> tuple[float, float]:
    """Début et fin (timestamps) d'une journée locale."""
    nxt = day + timedelta(days=1)
    start = datetime(day.year, day.month, day.day, tzinfo=tz)
    end = datetime(nxt.year, nxt.month, nxt.day, tzinfo=tz)
    return start.timestamp(), end.timestamp()


def period_days(period: str, day: date) -> list[date]:
    """Liste des journées d'une période contenant `day`."""
    if period == "day":
        first, count = day, 1
    elif period == "week":
        first, count = day - timedelta(days=day.weekday()), 7
    elif period == "month":
        first = day.replace(day=1)
        nxt = (first + timedelta(days=32)).replace(day=1)
        count = (nxt - first).days
    elif period == "year":
        first = date(day.year, 1, 1)
        count = (date(day.year + 1, 1, 1) - first).days
    else:
        raise ValueError(f"Période inconnue : {period}")
    return [first + timedelta(days=i) for i in range(count)]


def _label(item: dict[str, Any], zones: Sequence[Zone]) -> dict[str, Any]:
    if item.get("type", "stop") == "stop" and "lat" in item:
        return {**item, "name": zone_name(item["lat"], item["lon"], zones)}
    return item


def build_day_view(
    store: PointStore, entity_id: str, day: date, ctx: Context
) -> dict[str, Any]:
    """Vue détaillée d'une journée (trace complète, arrêts, chronologie)."""
    start, end = day_bounds(day, ctx.tz)
    result: dict[str, Any] = {
        "period": "day",
        "first_day": day.isoformat(),
        "last_day": day.isoformat(),
    }
    if start > ctx.now:
        data = compute_day([], None, None, start, end, ctx.now, ctx.tz, ctx.params)
    else:
        max_acc = ctx.params.max_accuracy
        data = compute_day(
            store.points_between(entity_id, start, end, max_acc),
            store.prev_point(entity_id, start, max_acc),
            store.next_ts(entity_id, end, max_acc),
            start,
            end,
            ctx.now,
            ctx.tz,
            ctx.params,
            track_tolerance=0,
            with_points=True,
        )
    result["summary"] = {
        "distance": data["distance"],
        "moving": data["moving"],
        "points": data["points"],
        "stops": len(data["stops"]),
        "first": data["first"],
        "last": data["last"],
    }
    result["path"] = data.get("path", [])
    result["breaks"] = data.get("breaks", [])
    result["stops"] = [_label(s, ctx.zones) for s in data["stops"]]
    result["timeline"] = [_label(t, ctx.zones) for t in data["timeline"]]
    result["hours"] = data["hours"]
    return result


def compute_days(
    store: PointStore, entity_id: str, days: Sequence[date], ctx: Context
) -> dict[str, dict[str, Any]]:
    """Statistiques par journée (avec cache pour les journées terminées)."""
    today = ctx.today
    elapsed = [d for d in days if d <= today]
    if not elapsed:
        return {}
    results = store.cached_days(
        entity_id, elapsed[0].isoformat(), elapsed[-1].isoformat(), ctx.cache_key
    )
    missing = [d for d in elapsed if d.isoformat() not in results]
    if not missing:
        return results

    max_acc = ctx.params.max_accuracy
    fetch_start, _ = day_bounds(missing[0], ctx.tz)
    _, fetch_end = day_bounds(missing[-1], ctx.tz)
    points = store.points_between(entity_id, fetch_start, fetch_end, max_acc)
    prev = store.prev_point(entity_id, fetch_start, max_acc)
    next_after = store.next_ts(entity_id, fetch_end, max_acc)
    stamps = [p.ts for p in points]

    to_cache: dict[str, dict[str, Any]] = {}
    current = missing[0]
    while current <= missing[-1]:
        key = current.isoformat()
        if key not in results:
            start, end = day_bounds(current, ctx.tz)
            lo = bisect_left(stamps, start)
            hi = bisect_left(stamps, end)
            day_prev = points[lo - 1] if lo > 0 else prev
            day_next = points[hi].ts if hi < len(points) else next_after
            data = compute_day(
                points[lo:hi], day_prev, day_next, start, end, ctx.now, ctx.tz, ctx.params
            )
            results[key] = data
            # Une journée n'est définitive que lorsqu'elle est terminée et
            # qu'une position postérieure est connue.
            if end <= ctx.now and day_next is not None:
                to_cache[key] = data
        current += timedelta(days=1)
    store.store_days(entity_id, ctx.cache_key, to_cache)
    return results


def build_period_view(
    store: PointStore, entity_id: str, period: str, day: date, ctx: Context
) -> dict[str, Any]:
    """Vue agrégée d'une semaine, d'un mois ou d'une année."""
    days = period_days(period, day)
    results = compute_days(store, entity_id, days, ctx)
    tolerance = TRACK_TOLERANCE.get(period, 20.0)

    day_entries: list[dict[str, Any]] = []
    tracks: list[dict[str, Any]] = []
    all_stops: list[dict[str, Any]] = []
    total = {"distance": 0.0, "moving": 0, "points": 0}
    active_days = 0
    best: dict[str, Any] | None = None
    months = [
        {"month": m, "distance": 0.0, "moving": 0, "active_days": 0}
        for m in range(1, 13)
    ]

    for current in days:
        key = current.isoformat()
        data = results.get(key)
        if data is None:  # journée future
            day_entries.append(
                {"date": key, "distance": None, "moving": None, "points": None}
            )
            continue
        day_entries.append(
            {
                "date": key,
                "distance": data["distance"],
                "moving": data["moving"],
                "points": data["points"],
            }
        )
        total["distance"] += data["distance"]
        total["moving"] += data["moving"]
        total["points"] += data["points"]
        month = months[current.month - 1]
        month["distance"] += data["distance"]
        month["moving"] += data["moving"]
        if data["distance"] >= ACTIVE_DAY_MIN_DISTANCE:
            active_days += 1
            month["active_days"] += 1
        if best is None or data["distance"] > best["distance"]:
            best = {"date": key, "distance": data["distance"]}
        lines = [round_coords(simplify(line, tolerance)) for line in data["track"]]
        if data["distance"] >= 1 and any(len(line) >= 2 for line in lines):
            tracks.append(
                {
                    "date": key,
                    "distance": data["distance"],
                    "lines": lines,
                    # Ancien format (panneau 1.1 resté en mémoire après une mise à jour)
                    "coords": [c for line in lines for c in line],
                }
            )
        all_stops.extend(data["stops"])

    result: dict[str, Any] = {
        "period": period,
        "first_day": days[0].isoformat(),
        "last_day": days[-1].isoformat(),
        "summary": {
            "distance": round(total["distance"], 1),
            "moving": total["moving"],
            "points": total["points"],
            "active_days": active_days,
            "days": len(results),
            "best_day": best if best and best["distance"] > 0 else None,
        },
        "days": day_entries,
        "tracks": tracks,
        "places": aggregate_places(all_stops, ctx.zones, ctx.params.stop_radius),
    }
    if period == "year":
        for month in months:
            month["distance"] = round(month["distance"], 1)
        result["months"] = months
    return result


def build_heat(
    store: PointStore,
    entity_id: str,
    period: str,
    day: date,
    ctx: Context,
    with_lines: bool = False,
) -> dict[str, Any]:
    """Carte de chaleur d'une période (jours de passage par cellule).

    Avec ``with_lines``, ajoute les traces de chaque journée (une liste de
    polylignes par jour) pour le style « Traces » du panneau.
    """
    days = period_days(period, day)
    results = compute_days(store, entity_id, days, ctx)
    days_lines = [results[k]["track"] for k in sorted(results) if results[k]["track"]]
    cells, cell_m = heat_grid(days_lines, HEAT_CELL_M.get(period, 20.0))
    heat: dict[str, Any] = {
        "period": period,
        "first_day": days[0].isoformat(),
        "last_day": days[-1].isoformat(),
        "cell_m": cell_m,
        "days": len(days_lines),
        "max": max((c[2] for c in cells), default=0),
        "cells": cells,
    }
    if with_lines:
        tolerance = HEAT_LINE_TOLERANCE.get(period, 10.0)
        # Un point isolé (entre deux trous de positions) ne trace rien : on l'omet.
        heat["lines"] = [
            [round_coords(simplify(line, tolerance)) for line in lines if len(line) > 1]
            for lines in days_lines
        ]
    return heat


def build_view(
    store: PointStore, entity_id: str, period: str, day: date, ctx: Context
) -> dict[str, Any]:
    """Point d'entrée : vue d'une période."""
    if period == "day":
        return build_day_view(store, entity_id, day, ctx)
    return build_period_view(store, entity_id, period, day, ctx)


def _iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_gpx(
    store: PointStore,
    entity_id: str,
    name: str,
    period: str,
    day: date,
    tz: tzinfo,
    max_accuracy: float,
) -> str:
    """Export GPX d'une période (une trace par journée)."""
    days = period_days(period, day)
    start, _ = day_bounds(days[0], tz)
    _, end = day_bounds(days[-1], tz)
    points = remove_spikes(store.points_between(entity_id, start, end, max_accuracy))

    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="Home Assistant - Déplacements"'
        ' xmlns="http://www.topografix.com/GPX/1/1">',
        f"  <metadata><name>{escape(name)}</name></metadata>",
    ]
    current_day: str | None = None
    for point in points:
        day_key = datetime.fromtimestamp(point.ts, tz).date().isoformat()
        if day_key != current_day:
            if current_day is not None:
                lines.append("    </trkseg>\n  </trk>")
            lines.append(
                f"  <trk>\n    <name>{escape(name)} {day_key}</name>\n    <trkseg>"
            )
            current_day = day_key
        lines.append(
            f"      <trkpt lat={quoteattr(f'{point.lat:.7f}')}"
            f" lon={quoteattr(f'{point.lon:.7f}')}>"
            f"<time>{_iso_utc(point.ts)}</time></trkpt>"
        )
    if current_day is not None:
        lines.append("    </trkseg>\n  </trk>")
    lines.append("</gpx>")
    return "\n".join(lines) + "\n"
