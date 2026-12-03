"""Gestionnaire : enregistrement des positions et accès aux données."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import date, datetime, timedelta, tzinfo
from functools import partial
import logging
from typing import TYPE_CHECKING, Any

from homeassistant.components.recorder import get_instance, history
from homeassistant.const import (
    ATTR_FRIENDLY_NAME,
    ATTR_GPS_ACCURACY,
    ATTR_LATITUDE,
    ATTR_LONGITUDE,
)
from homeassistant.core import (
    CALLBACK_TYPE,
    Event,
    EventStateChangedData,
    HomeAssistant,
    State,
    callback,
)
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import (
    async_call_later,
    async_track_state_change_event,
    async_track_time_change,
)
from homeassistant.util import dt as dt_util

from .analysis import (
    Context,
    build_gpx,
    build_heat,
    build_view,
    compute_days,
    day_bounds,
)
from .const import (
    CONF_ENTITIES,
    CONF_MAX_ACCURACY,
    CONF_MIN_DISTANCE,
    CONF_RETENTION_DAYS,
    CONF_STOP_MIN_DURATION,
    CONF_STOP_RADIUS,
    DEFAULT_MAX_ACCURACY,
    DEFAULT_MIN_DISTANCE,
    DEFAULT_RETENTION_DAYS,
    DEFAULT_STOP_MIN_DURATION,
    DEFAULT_STOP_RADIUS,
    HEARTBEAT_SECONDS,
    SIGNAL_TODAY_UPDATED,
)
from .geo import Params, Zone, haversine
from .store import PointRow, PointStore

if TYPE_CHECKING:
    from homeassistant.config_entries import ConfigEntry

_LOGGER = logging.getLogger(__name__)

TODAY_REFRESH_DELAY = 5  # s : regroupe les mises à jour du capteur


def _to_float(value: Any) -> float | None:
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


def extract_position(state: State) -> tuple[float, float] | None:
    """Coordonnées valides d'un état, ou None."""
    lat = _to_float(state.attributes.get(ATTR_LATITUDE))
    lon = _to_float(state.attributes.get(ATTR_LONGITUDE))
    if lat is None or lon is None:
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
        return None
    return lat, lon


class TrackManager:
    """Enregistre les positions des entités suivies et calcule les vues."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, store: PointStore
    ) -> None:
        """Initialise le gestionnaire."""
        self.hass = hass
        self.entry = entry
        self.store = store
        options = entry.options
        self.entities: list[str] = list(options.get(CONF_ENTITIES, []))
        self.min_distance = float(options.get(CONF_MIN_DISTANCE, DEFAULT_MIN_DISTANCE))
        self.retention_days = int(
            options.get(CONF_RETENTION_DAYS, DEFAULT_RETENTION_DAYS)
        )
        self.params = Params(
            max_accuracy=float(options.get(CONF_MAX_ACCURACY, DEFAULT_MAX_ACCURACY)),
            stop_radius=float(options.get(CONF_STOP_RADIUS, DEFAULT_STOP_RADIUS)),
            stop_min_duration=60.0
            * float(options.get(CONF_STOP_MIN_DURATION, DEFAULT_STOP_MIN_DURATION)),
        )
        self.today: dict[str, dict[str, Any]] = {}
        self._last: dict[str, tuple[float, float, float]] = {}
        self._pending: dict[str, CALLBACK_TYPE] = {}
        self._unsubs: list[CALLBACK_TYPE] = []

    # ------------------------------------------------------------ cycle de vie
    @property
    def tz(self) -> tzinfo:
        """Fuseau horaire de Home Assistant."""
        return dt_util.get_default_time_zone()

    async def async_start(self) -> None:
        """Démarre l'enregistrement."""
        summaries = await self.hass.async_add_executor_job(
            self._summaries, self.entities
        )
        empty = [e for e in self.entities if summaries[e]["count"] == 0]
        last = await self.hass.async_add_executor_job(self._load_last, self.entities)
        self._last.update(last)

        self._unsubs.append(
            async_track_state_change_event(
                self.hass, self.entities, self._async_state_changed
            )
        )
        for entity_id in self.entities:
            if (state := self.hass.states.get(entity_id)) is not None:
                self._record_state(entity_id, state)

        self._unsubs.append(
            async_track_time_change(
                self.hass, self._async_new_day, hour=0, minute=0, second=5
            )
        )
        if self.retention_days > 0:
            self._unsubs.append(
                async_track_time_change(
                    self.hass, self._async_retention, hour=3, minute=17, second=0
                )
            )
        self.entry.async_create_background_task(
            self.hass, self._async_initial_tasks(empty), "deplacements_initialisation"
        )

    @callback
    def async_stop(self) -> None:
        """Arrête l'enregistrement."""
        for unsub in self._unsubs:
            unsub()
        self._unsubs.clear()
        for cancel in self._pending.values():
            cancel()
        self._pending.clear()

    async def _async_initial_tasks(self, empty: list[str]) -> None:
        if empty:
            try:
                await self.async_import_history(empty)
            except Exception:  # noqa: BLE001 - l'import initial est facultatif
                _LOGGER.exception("Import initial de l'historique impossible")
        await self.async_refresh_today_all()
        # Préchauffe le cache des 13 derniers mois : la vue année s'ouvre vite.
        ctx = self.context()
        first = ctx.today - timedelta(days=400)
        days = [first + timedelta(days=i) for i in range(401)]
        for entity_id in self.entities:
            await self.hass.async_add_executor_job(
                compute_days, self.store, entity_id, days, ctx
            )

    def _summaries(self, entity_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        return {e: self.store.summary(e) for e in entity_ids}

    def _load_last(
        self, entity_ids: Sequence[str]
    ) -> dict[str, tuple[float, float, float]]:
        result = {}
        for entity_id in entity_ids:
            if (last := self.store.last_point(entity_id)) is not None:
                result[entity_id] = last
        return result

    # ------------------------------------------------------------ enregistrement
    @callback
    def _async_state_changed(self, event: Event[EventStateChangedData]) -> None:
        if (state := event.data["new_state"]) is not None:
            self._record_state(event.data["entity_id"], state)

    @callback
    def _record_state(self, entity_id: str, state: State) -> bool:
        """Enregistre l'état s'il apporte une nouvelle position."""
        if (position := extract_position(state)) is None:
            return False
        lat, lon = position
        ts = state.last_updated.timestamp()
        if (last := self._last.get(entity_id)) is not None:
            if ts <= last[0]:
                return False
            moved = haversine(last[1], last[2], lat, lon)
            if moved < self.min_distance and ts - last[0] < HEARTBEAT_SECONDS:
                return False
        self._last[entity_id] = (ts, lat, lon)
        row: PointRow = (
            entity_id,
            ts,
            lat,
            lon,
            _to_float(state.attributes.get(ATTR_GPS_ACCURACY)),
            _to_float(state.attributes.get("altitude")),
            _to_float(state.attributes.get("speed")),
            state.state,
        )
        self.entry.async_create_task(
            self.hass, self._async_insert(entity_id, [row]), "deplacements_insert"
        )
        return True

    async def _async_insert(self, entity_id: str, rows: list[PointRow]) -> None:
        await self.hass.async_add_executor_job(self.store.insert_points, rows)
        self._schedule_today(entity_id)

    def rows_from_states(
        self, entity_id: str, states: Iterable[State | dict[str, Any]]
    ) -> list[PointRow]:
        """Convertit un historique d'états en points (avec le même filtrage)."""
        rows: list[PointRow] = []
        last: tuple[float, float, float] | None = None
        for state in states:
            if not isinstance(state, State):
                continue
            if (position := extract_position(state)) is None:
                continue
            lat, lon = position
            ts = state.last_updated.timestamp()
            if last is not None:
                if ts <= last[0]:
                    continue
                moved = haversine(last[1], last[2], lat, lon)
                if moved < self.min_distance and ts - last[0] < HEARTBEAT_SECONDS:
                    continue
            last = (ts, lat, lon)
            rows.append(
                (
                    entity_id,
                    ts,
                    lat,
                    lon,
                    _to_float(state.attributes.get(ATTR_GPS_ACCURACY)),
                    _to_float(state.attributes.get("altitude")),
                    _to_float(state.attributes.get("speed")),
                    state.state,
                )
            )
        return rows

    async def async_import_history(
        self, entity_ids: Sequence[str] | None = None, days: int | None = None
    ) -> dict[str, int]:
        """Importe les positions présentes dans l'historique (recorder) de HA."""
        targets = [e for e in (entity_ids or self.entities) if e in self.entities]
        if not targets or "recorder" not in self.hass.config.components:
            return {}
        instance = get_instance(self.hass)
        if not await instance.async_db_ready:
            return {}
        start = dt_util.utcnow() - timedelta(days=days or 3650)
        states = await instance.async_add_executor_job(
            partial(
                history.get_significant_states,
                self.hass,
                start,
                None,
                targets,
                include_start_time_state=False,
                significant_changes_only=False,
                minimal_response=False,
                no_attributes=False,
            )
        )
        counts: dict[str, int] = {}
        for entity_id in targets:
            rows = self.rows_from_states(entity_id, states.get(entity_id, []))
            counts[entity_id] = await self.hass.async_add_executor_job(
                self.store.insert_points, rows
            )
        changed = [e for e, n in counts.items() if n]
        if changed:
            await self.hass.async_add_executor_job(self.store.clear_cache, changed)
            self._last.update(
                await self.hass.async_add_executor_job(self._load_last, changed)
            )
            for entity_id in changed:
                self._schedule_today(entity_id, 0)
        _LOGGER.info("Import de l'historique : %s", counts)
        return counts

    async def async_delete(
        self, entity_ids: Sequence[str] | None, first_day: date, last_day: date
    ) -> dict[str, int]:
        """Supprime les positions entre deux dates locales incluses."""
        start, _ = day_bounds(first_day, self.tz)
        _, end = day_bounds(last_day, self.tz)
        return await self._async_delete(
            entity_ids,
            start,
            end,
            first_day.isoformat(),
            (last_day + timedelta(days=1)).isoformat(),
        )

    async def async_count_before(
        self, entity_ids: Sequence[str] | None, day: date
    ) -> int:
        """Nombre de positions antérieures à `day`."""
        start, _ = day_bounds(day, self.tz)
        return await self.hass.async_add_executor_job(
            self.store.count_points, entity_ids, 0.0, start
        )

    async def async_purge_before(
        self, entity_ids: Sequence[str] | None, day: date
    ) -> dict[str, int]:
        """Supprime les positions antérieures à `day` (ce jour est conservé)."""
        start, _ = day_bounds(day, self.tz)
        # Le jour `day` est aussi recalculé : sa position de départ (la veille)
        # n'existe plus.
        return await self._async_delete(entity_ids, 0.0, start, None, day.isoformat())

    async def _async_delete(
        self,
        entity_ids: Sequence[str] | None,
        start_ts: float,
        end_ts: float,
        cache_from: str | None,
        cache_to: str | None,
    ) -> dict[str, int]:
        size_before = await self.hass.async_add_executor_job(self.store.size)
        deleted = await self.hass.async_add_executor_job(
            self.store.delete_points, entity_ids, start_ts, end_ts
        )
        await self.hass.async_add_executor_job(
            partial(self.store.clear_cache, entity_ids, cache_from, cache_to)
        )
        if deleted:
            await self.hass.async_add_executor_job(self.store.vacuum)
        targets = [e for e in (entity_ids or self.entities) if e in self.entities]
        for entity_id in targets:
            self._last.pop(entity_id, None)
        self._last.update(
            await self.hass.async_add_executor_job(self._load_last, targets)
        )
        for entity_id in targets:
            self._schedule_today(entity_id, 0)
        size_after = await self.hass.async_add_executor_job(self.store.size)
        _LOGGER.info(
            "%s position(s) supprimée(s), base : %s → %s octets",
            deleted,
            size_before,
            size_after,
        )
        return {"deleted": deleted, "size_before": size_before, "size_after": size_after}

    async def async_storage_info(self, entity_ids: Sequence[str]) -> dict[str, Any]:
        """Taille de la base et volume par entité."""

        def _collect() -> dict[str, Any]:
            return {
                "size": self.store.size(),
                "total_points": self.store.total_points(),
                "summaries": self._summaries(entity_ids),
            }

        info = await self.hass.async_add_executor_job(_collect)
        info["entities"] = [
            {"entity_id": e, "name": self.entity_name(e), **info["summaries"][e]}
            for e in entity_ids
        ]
        del info["summaries"]
        return info

    async def _async_retention(self, _now: datetime) -> None:
        cutoff = dt_util.utcnow() - timedelta(days=self.retention_days)
        deleted = await self.hass.async_add_executor_job(
            self.store.delete_points, None, 0.0, cutoff.timestamp()
        )
        if deleted:
            cutoff_day = dt_util.as_local(cutoff).date() + timedelta(days=1)
            await self.hass.async_add_executor_job(
                partial(self.store.clear_cache, None, None, cutoff_day.isoformat())
            )
            _LOGGER.info("Rétention : %s position(s) ancienne(s) supprimée(s)", deleted)

    # ------------------------------------------------------------ capteurs
    @callback
    def _schedule_today(self, entity_id: str, delay: float = TODAY_REFRESH_DELAY) -> None:
        if entity_id in self._pending:
            return

        @callback
        def _fire(_now: datetime) -> None:
            self._pending.pop(entity_id, None)
            self.entry.async_create_background_task(
                self.hass,
                self.async_refresh_today(entity_id),
                "deplacements_distance_du_jour",
            )

        self._pending[entity_id] = async_call_later(self.hass, delay, _fire)

    async def _async_new_day(self, _now: datetime) -> None:
        await self.async_refresh_today_all()

    async def async_refresh_today_all(self) -> None:
        """Recalcule les statistiques du jour de toutes les entités."""
        for entity_id in self.entities:
            await self.async_refresh_today(entity_id)

    async def async_refresh_today(self, entity_id: str) -> None:
        """Recalcule les statistiques du jour d'une entité."""
        ctx = self.context()
        day = ctx.today
        data = await self.hass.async_add_executor_job(
            compute_days, self.store, entity_id, [day], ctx
        )
        stats = data.get(day.isoformat(), {})
        self.today[entity_id] = {
            "date": day.isoformat(),
            "distance": stats.get("distance", 0.0),
            "moving": stats.get("moving", 0),
            "points": stats.get("points", 0),
            "stops": len(stats.get("stops", [])),
        }
        async_dispatcher_send(self.hass, f"{SIGNAL_TODAY_UPDATED}_{entity_id}")

    # ------------------------------------------------------------ consultation
    @callback
    def zones(self) -> tuple[Zone, ...]:
        """Zones Home Assistant (pour nommer les arrêts)."""
        zones: list[Zone] = []
        for state in self.hass.states.async_all("zone"):
            lat = _to_float(state.attributes.get(ATTR_LATITUDE))
            lon = _to_float(state.attributes.get(ATTR_LONGITUDE))
            if lat is None or lon is None:
                continue
            radius = _to_float(state.attributes.get("radius")) or 100.0
            if state.entity_id == "zone.home":
                # La zone « home » porte le nom de l'installation : on la renomme.
                name = "Maison"
            else:
                name = state.attributes.get(ATTR_FRIENDLY_NAME) or state.name
            zones.append(Zone(str(name), lat, lon, radius))
        return tuple(zones)

    @callback
    def context(self) -> Context:
        """Contexte de calcul courant."""
        return Context(
            tz=self.tz,
            params=self.params,
            zones=self.zones(),
            now=dt_util.utcnow().timestamp(),
        )

    @callback
    def entity_name(self, entity_id: str) -> str:
        """Nom lisible d'une entité suivie."""
        if (state := self.hass.states.get(entity_id)) is not None:
            return state.name
        return entity_id.split(".", 1)[-1].replace("_", " ").title()

    async def async_entities_info(
        self, entity_ids: Sequence[str]
    ) -> list[dict[str, Any]]:
        """Description des entités pour le panneau."""
        summaries = await self.hass.async_add_executor_job(self._summaries, entity_ids)
        return [
            {"entity_id": e, "name": self.entity_name(e), **summaries[e]}
            for e in entity_ids
        ]

    async def async_view(self, entity_id: str, period: str, day: date) -> dict[str, Any]:
        """Données d'une période pour le panneau."""
        ctx = self.context()
        return await self.hass.async_add_executor_job(
            build_view, self.store, entity_id, period, day, ctx
        )

    async def async_heat(
        self, entity_id: str, period: str, day: date, lines: bool = False
    ) -> dict[str, Any]:
        """Carte de chaleur d'une période (avec les traces par jour si demandé)."""
        ctx = self.context()
        return await self.hass.async_add_executor_job(
            build_heat, self.store, entity_id, period, day, ctx, lines
        )

    async def async_gpx(self, entity_id: str, period: str, day: date) -> str:
        """Export GPX d'une période."""
        return await self.hass.async_add_executor_job(
            build_gpx,
            self.store,
            entity_id,
            self.entity_name(entity_id),
            period,
            day,
            self.tz,
            self.params.max_accuracy,
        )
