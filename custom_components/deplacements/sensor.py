"""Capteur « distance parcourue aujourd'hui » pour chaque entité suivie."""

from __future__ import annotations

from datetime import date
from typing import TYPE_CHECKING, Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorStateClass,
)
from homeassistant.const import UnitOfLength
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.util import dt as dt_util

from .const import DOMAIN, SIGNAL_TODAY_UPDATED

if TYPE_CHECKING:
    from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

    from . import DeplacementsConfigEntry
    from .manager import TrackManager


async def async_setup_entry(
    hass: HomeAssistant,
    entry: DeplacementsConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Crée un capteur par entité suivie."""
    manager = entry.runtime_data
    async_add_entities(
        DistanceTodaySensor(manager, entity_id) for entity_id in manager.entities
    )


class DistanceTodaySensor(SensorEntity):
    """Distance parcourue depuis minuit."""

    _attr_device_class = SensorDeviceClass.DISTANCE
    _attr_state_class = SensorStateClass.TOTAL
    _attr_native_unit_of_measurement = UnitOfLength.KILOMETERS
    _attr_suggested_display_precision = 1
    _attr_icon = "mdi:map-marker-distance"
    _attr_should_poll = False

    def __init__(self, manager: TrackManager, tracked: str) -> None:
        """Initialise le capteur."""
        self._manager = manager
        self._tracked = tracked
        self._attr_unique_id = f"{DOMAIN}_{tracked}_distance_today"
        self._attr_name = f"Distance aujourd'hui {manager.entity_name(tracked)}"
        self._apply()

    @callback
    def _apply(self) -> None:
        data: dict[str, Any] | None = self._manager.today.get(self._tracked)
        if data is None:
            self._attr_native_value = None
            return
        day = date.fromisoformat(data["date"])
        self._attr_native_value = round(data["distance"] / 1000, 3)
        self._attr_last_reset = dt_util.start_of_local_day(day)
        self._attr_extra_state_attributes = {
            "entite_suivie": self._tracked,
            "date": data["date"],
            "temps_en_deplacement_min": round(data["moving"] / 60),
            "arrets": data["stops"],
            "positions": data["points"],
        }

    async def async_added_to_hass(self) -> None:
        """Abonnement aux mises à jour."""
        self.async_on_remove(
            async_dispatcher_connect(
                self.hass,
                f"{SIGNAL_TODAY_UPDATED}_{self._tracked}",
                self._handle_update,
            )
        )
        self._apply()

    @callback
    def _handle_update(self) -> None:
        self._apply()
        self.async_write_ha_state()
