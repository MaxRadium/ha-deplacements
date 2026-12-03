"""Tests des calculs purs."""

from __future__ import annotations

from datetime import date, datetime, timedelta

import pytest

from custom_components.deplacements.analysis import (
    Context,
    build_gpx,
    build_heat,
    build_view,
    compute_days,
    day_bounds,
    period_days,
)
from custom_components.deplacements.geo import (
    Params,
    Point,
    Zone,
    aggregate_places,
    compute_day,
    haversine,
    heat_grid,
    remove_spikes,
    simplify,
)
from custom_components.deplacements.store import PointStore

from .helpers import HOME, PARIS, WORK, synthetic_day

PARAMS = Params(max_accuracy=100, stop_radius=100, stop_min_duration=600)
DAY = datetime(2026, 11, 30, tzinfo=PARIS)  # lundi
ZONES = (Zone("Maison", *HOME, 100), Zone("Travail", *WORK, 150))
COMMUTE = haversine(*HOME, *WORK)


def test_haversine_paris_lyon():
    """Paris – Lyon ≈ 392 km."""
    assert haversine(48.8566, 2.3522, 45.7640, 4.8357) == pytest.approx(392_000, rel=0.01)


def test_spike_removed_but_real_trip_kept():
    """Un saut isolé est supprimé, un vrai trajet rapide (avion) est conservé."""
    t0 = DAY.timestamp()
    pts = [
        Point(t0, *WORK, 10),
        Point(t0 + 300, WORK[0] + 0.03, WORK[1], 10),  # saut de 3,3 km
        Point(t0 + 330, *WORK, 10),
    ]
    assert len(remove_spikes(pts)) == 2
    flight = [
        Point(t0, 48.72, 2.38, 10),  # Orly
        Point(t0 + 2 * 3600, 43.66, 7.21, 10),  # Nice
        Point(t0 + 13 * 3600, 48.72, 2.38, 10),  # retour
    ]
    assert len(remove_spikes(flight)) == 3


def test_simplify_straight_line():
    """Une ligne droite se réduit à ses extrémités."""
    coords = [[48.0 + i * 0.001, 2.0] for i in range(100)]
    assert simplify(coords, 5) == [coords[0], coords[-1]]


def test_period_days():
    """Bornes des périodes."""
    d = date(2028, 2, 16)  # mercredi, année bissextile
    assert [x.isoformat() for x in period_days("week", d)][0] == "2028-02-14"
    assert len(period_days("week", d)) == 7
    assert len(period_days("month", d)) == 29
    assert len(period_days("year", d)) == 366
    assert period_days("day", d) == [d]


def test_day_bounds_dst():
    """Le jour du passage à l'heure d'hiver dure 25 h."""
    start, end = day_bounds(date(2026, 10, 25), PARIS)
    assert end - start == 25 * 3600


def test_compute_synthetic_day():
    """Maison → travail → maison."""
    start, end = day_bounds(DAY.date(), PARIS)
    pts = synthetic_day(DAY)
    prev = Point(start - 600, *HOME, 10)
    result = compute_day(pts, prev, end + 600, start, end, end + 3600, PARIS, PARAMS)

    assert result["distance"] == pytest.approx(2 * COMMUTE, rel=0.03)
    assert result["moving"] == pytest.approx(3600, rel=0.1)
    kinds = [t["type"] for t in result["timeline"]]
    assert kinds == ["stop", "move", "stop", "move", "stop"]
    stops = result["stops"]
    assert stops[0]["start"] == start  # à la maison depuis minuit
    assert stops[-1]["end"] == end  # jusqu'à minuit
    assert haversine(stops[1]["lat"], stops[1]["lon"], *WORK) < 50
    assert sum(result["hours"]) == pytest.approx(result["distance"], rel=0.001)
    # Les trajets du matin et du soir sont dans les bonnes heures
    assert result["hours"][7] > 0 and result["hours"][8] > 0
    assert result["hours"][17] > 0
    assert result["hours"][12] == 0  # le saut GPS de midi est ignoré


def test_day_without_points_is_a_full_stop():
    """Sans nouvelle position, on est resté au même endroit toute la journée."""
    start, end = day_bounds(DAY.date(), PARIS)
    prev = Point(start - 3600, *HOME, 10)
    result = compute_day([], prev, end + 60, start, end, end + 3600, PARIS, PARAMS)
    assert result["distance"] == 0
    assert len(result["stops"]) == 1
    assert result["stops"][0]["end"] - result["stops"][0]["start"] == 24 * 3600


def test_aggregate_places():
    """Les arrêts sont regroupés par zone."""
    stops = [
        {"lat": HOME[0], "lon": HOME[1], "start": 0, "end": 3600},
        {"lat": WORK[0], "lon": WORK[1], "start": 4000, "end": 8000},
        {"lat": HOME[0] + 0.0002, "lon": HOME[1], "start": 9000, "end": 12600},
        {"lat": 48.9, "lon": 2.3, "start": 13000, "end": 13700},
    ]
    places = aggregate_places(stops, ZONES, 100)
    assert places[0]["name"] == "Maison"
    assert places[0]["visits"] == 2
    assert places[0]["duration"] == 7200
    assert {p["name"] for p in places} == {"Maison", "Travail", None}


def _fill_store(tmp_path, days: int) -> PointStore:
    store = PointStore(str(tmp_path / "test.db"))
    store.init()
    rows = []
    for i in range(days):
        for p in synthetic_day(DAY + timedelta(days=i), seed=i):
            rows.append(("person.test", p.ts, p.lat, p.lon, p.acc, None, None, "x"))
    assert store.insert_points(rows) == len(rows)
    assert store.insert_points(rows) == 0  # doublons ignorés
    return store


def test_week_view_and_cache(tmp_path):
    """Vue semaine : 4 jours de données, le 4e jour est le jour courant."""
    store = _fill_store(tmp_path, 4)
    now = (DAY + timedelta(days=3, hours=20)).timestamp()
    ctx = Context(tz=PARIS, params=PARAMS, zones=ZONES, now=now)

    view = build_view(store, "person.test", "week", DAY.date(), ctx)
    assert view["first_day"] == "2026-11-30"
    assert view["last_day"] == "2026-12-06"
    distances = [d["distance"] for d in view["days"]]
    assert distances[4:] == [None, None, None]  # jours futurs
    for value in distances[:4]:
        assert value == pytest.approx(2 * COMMUTE, rel=0.03)
    assert view["summary"]["active_days"] == 4
    assert len(view["tracks"]) == 4
    assert view["places"][0]["name"] == "Maison"
    assert view["places"][1]["name"] == "Travail"
    assert view["places"][1]["visits"] == 4

    # Seules les journées terminées et suivies d'une position sont en cache
    cached = store.cached_days("person.test", "2026-11-30", "2026-12-06", ctx.cache_key)
    assert sorted(cached) == ["2026-11-30", "2026-12-01", "2026-12-02"]
    again = compute_days(store, "person.test", period_days("week", DAY.date()), ctx)
    assert again["2026-11-30"]["distance"] == view["days"][0]["distance"]

    # Changer les paramètres invalide le cache
    other = Context(
        tz=PARIS,
        params=Params(max_accuracy=50, stop_radius=100, stop_min_duration=600),
        zones=ZONES,
        now=now,
    )
    assert store.cached_days("person.test", "2026-11-30", "2026-12-06", other.cache_key) == {}


def test_day_and_year_views(tmp_path):
    """Vue jour détaillée et vue année."""
    store = _fill_store(tmp_path, 2)
    ctx = Context(tz=PARIS, params=PARAMS, zones=ZONES, now=(DAY + timedelta(days=5)).timestamp())

    day = build_view(store, "person.test", "day", DAY.date(), ctx)
    assert day["summary"]["stops"] == 3
    assert [s["name"] for s in day["stops"]] == ["Maison", "Travail", "Maison"]
    assert len(day["path"]) > 100
    assert day["summary"]["distance"] == pytest.approx(2 * COMMUTE, rel=0.03)

    year = build_view(store, "person.test", "year", DAY.date(), ctx)
    assert len(year["days"]) == 365
    assert year["months"][10]["active_days"] == 1  # novembre
    assert year["months"][11]["active_days"] == 1  # décembre
    assert year["summary"]["distance"] == pytest.approx(4 * COMMUTE, rel=0.03)

    gpx = build_gpx(store, "person.test", "Test <&>", "week", DAY.date(), PARIS, 100)
    assert gpx.count("<trk>") == 2
    assert "Test &lt;&amp;&gt;" in gpx
    assert "<trkpt lat=" in gpx


def test_visit_split_at_midnight_counts_once():
    """Un séjour coupé à minuit ne compte qu'une visite."""
    stops = [
        {"lat": HOME[0], "lon": HOME[1], "start": 0, "end": 86400},  # jusqu'à minuit
        {"lat": HOME[0], "lon": HOME[1], "start": 86400, "end": 100000},  # depuis minuit
        {"lat": WORK[0], "lon": WORK[1], "start": 101000, "end": 120000},
        {"lat": HOME[0], "lon": HOME[1], "start": 121000, "end": 130000},
    ]
    places = {p["name"]: p for p in aggregate_places(stops, ZONES, 100)}
    assert places["Maison"]["visits"] == 2
    assert places["Maison"]["duration"] == 100000 + 9000


def test_vacuum_frees_disk_space(tmp_path):
    """Après suppression + compactage, le fichier rétrécit vraiment."""
    store = _fill_store(tmp_path, 20)
    store.vacuum()
    before = store.size()
    start, _ = day_bounds(DAY.date() + timedelta(days=15), PARIS)
    assert store.count_points(None, 0, start) == store.delete_points(None, 0, start)
    assert store.size() >= before * 0.9  # sans compactage : pas de gain
    assert store.vacuum() is True
    assert store.size() < before * 0.5


def test_track_split_at_gaps():
    """Un vol (aucune position pendant 2 h) coupe la trace en deux tronçons."""
    start, end = day_bounds(DAY.date(), PARIS)
    t = start + 8 * 3600
    paris = [Point(t + 60 * i, 48.85 + 0.001 * i, 2.35, 10) for i in range(5)]
    nice = [Point(t + 3 * 3600 + 60 * i, 43.70 + 0.001 * i, 7.26, 10) for i in range(5)]
    res = compute_day(paris + nice, None, None, start, end, end, PARIS, PARAMS, with_points=True)
    assert len(res["track"]) == 2
    assert res["breaks"] == [5]
    # La distance reste comptée (on est bien allé à Nice)
    assert res["distance"] > 680_000


def test_heat_grid_counts_days_not_points():
    """Chaque cellule compte au plus une fois par jour."""
    home = [list(HOME)] * 50  # beaucoup de points au même endroit
    commute = [[HOME[0] + (WORK[0] - HOME[0]) * k / 20, HOME[1] + (WORK[1] - HOME[1]) * k / 20] for k in range(21)]
    trip = [[48.90, 2.30], [48.91, 2.31]]
    days = [[home, commute], [home, commute], [home, commute, trip]]
    cells, cell_m = heat_grid(days, 30)
    assert cell_m == 30
    weights = sorted({c[2] for c in cells})
    assert weights == [1, 3]  # trajet ponctuel : 1 jour ; maison et trajet quotidien : 3 jours
    home_cells = [c for c in cells if haversine(c[0], c[1], *HOME) < 30]
    assert home_cells and all(c[2] == 3 for c in home_cells)
    # Le trajet de 12,6 km est couvert sans trou (cellules de 30 m)
    assert sum(1 for c in cells if c[2] == 3) >= COMMUTE / 30


def test_heat_ignores_gaps(tmp_path):
    """Pas de chaleur le long de la ligne droite d'un vol."""
    store = PointStore(str(tmp_path / "t.db"))
    store.init()
    start, end = day_bounds(DAY.date(), PARIS)
    t = start + 8 * 3600
    rows = [("person.x", t + 60 * i, 48.85 + 0.001 * i, 2.35, 10.0, None, None, "x") for i in range(5)]
    rows += [("person.x", t + 3 * 3600 + 60 * i, 43.70 + 0.001 * i, 7.26, 10.0, None, None, "x") for i in range(5)]
    store.insert_points(rows)
    ctx = Context(tz=PARIS, params=PARAMS, zones=ZONES, now=end - 60)  # le 30 au soir
    heat = build_heat(store, "person.x", "week", DAY.date(), ctx)
    assert heat["max"] == 1 and heat["days"] == 1
    # Aucune cellule au milieu du trajet Paris–Nice (vers Dijon / Lyon)
    assert not [c for c in heat["cells"] if 44.5 < c[0] < 48.0]
    view = build_view(store, "person.x", "week", DAY.date(), ctx)
    assert len(view["tracks"][0]["lines"]) == 2
    # Traces du style « Traces » : la coupure est conservée (pas de ligne droite)
    lines = build_heat(store, "person.x", "week", DAY.date(), ctx, with_lines=True)["lines"]
    assert len(lines) == 1 and len(lines[0]) == 2


def test_panel_version_matches_integration():
    """Le panneau et l'intégration annoncent la même version."""
    import re
    from pathlib import Path

    from custom_components.deplacements.const import VERSION

    js = Path("custom_components/deplacements/frontend/deplacements-panel.js").read_text()
    assert re.search(r'const PANEL_VERSION = "([^"]+)"', js).group(1) == VERSION
    manifest = Path("custom_components/deplacements/manifest.json").read_text()
    assert f'"version": "{VERSION}"' in manifest


def test_period_tracks_keep_legacy_format(tmp_path):
    """Les traces existent aussi à l'ancien format (panneau resté en mémoire)."""
    store = _fill_store(tmp_path, 1)
    ctx = Context(tz=PARIS, params=PARAMS, zones=ZONES, now=(DAY + timedelta(days=2)).timestamp())
    track = build_view(store, "person.test", "week", DAY.date(), ctx)["tracks"][0]
    assert track["lines"] and track["coords"]
    assert track["coords"] == [c for line in track["lines"] for c in line]
