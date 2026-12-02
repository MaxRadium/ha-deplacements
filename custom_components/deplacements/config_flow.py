"""Assistant de configuration de l'intégration Déplacements."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import callback
from homeassistant.helpers import selector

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
    DOMAIN,
    PANEL_TITLE,
)

_NUMBER_FIELDS = (
    CONF_MAX_ACCURACY,
    CONF_MIN_DISTANCE,
    CONF_STOP_RADIUS,
    CONF_STOP_MIN_DURATION,
    CONF_RETENTION_DAYS,
)


def _number(minimum: float, maximum: float, step: float, unit: str) -> selector.NumberSelector:
    return selector.NumberSelector(
        selector.NumberSelectorConfig(
            min=minimum,
            max=maximum,
            step=step,
            unit_of_measurement=unit,
            mode=selector.NumberSelectorMode.BOX,
        )
    )


def _schema(defaults: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(
                CONF_ENTITIES, default=defaults.get(CONF_ENTITIES, [])
            ): selector.EntitySelector(
                selector.EntitySelectorConfig(
                    domain=["person", "device_tracker"], multiple=True
                )
            ),
            vol.Required(
                CONF_MAX_ACCURACY,
                default=defaults.get(CONF_MAX_ACCURACY, DEFAULT_MAX_ACCURACY),
            ): _number(5, 5000, 5, "m"),
            vol.Required(
                CONF_MIN_DISTANCE,
                default=defaults.get(CONF_MIN_DISTANCE, DEFAULT_MIN_DISTANCE),
            ): _number(0, 500, 1, "m"),
            vol.Required(
                CONF_STOP_RADIUS,
                default=defaults.get(CONF_STOP_RADIUS, DEFAULT_STOP_RADIUS),
            ): _number(20, 1000, 5, "m"),
            vol.Required(
                CONF_STOP_MIN_DURATION,
                default=defaults.get(CONF_STOP_MIN_DURATION, DEFAULT_STOP_MIN_DURATION),
            ): _number(1, 240, 1, "min"),
            vol.Required(
                CONF_RETENTION_DAYS,
                default=defaults.get(CONF_RETENTION_DAYS, DEFAULT_RETENTION_DAYS),
            ): _number(0, 36500, 1, "j"),
        }
    )


def _normalize(user_input: dict[str, Any]) -> dict[str, Any]:
    data = dict(user_input)
    for key in _NUMBER_FIELDS:
        if key in data:
            data[key] = int(data[key])
    data[CONF_ENTITIES] = list(dict.fromkeys(data.get(CONF_ENTITIES, [])))
    return data


class DeplacementsConfigFlow(ConfigFlow, domain=DOMAIN):
    """Configuration initiale."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Choix des entités et des réglages."""
        errors: dict[str, str] = {}
        if user_input is not None:
            if not user_input.get(CONF_ENTITIES):
                errors[CONF_ENTITIES] = "no_entities"
            else:
                return self.async_create_entry(
                    title=PANEL_TITLE, data={}, options=_normalize(user_input)
                )
        defaults = dict(user_input or {})
        defaults.setdefault(
            CONF_ENTITIES,
            [state.entity_id for state in self.hass.states.async_all("person")],
        )
        return self.async_show_form(
            step_id="user", data_schema=_schema(defaults), errors=errors
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """Options modifiables après installation."""
        return DeplacementsOptionsFlow()


class DeplacementsOptionsFlow(OptionsFlow):
    """Modification des réglages."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Formulaire des options."""
        errors: dict[str, str] = {}
        if user_input is not None:
            if not user_input.get(CONF_ENTITIES):
                errors[CONF_ENTITIES] = "no_entities"
            else:
                return self.async_create_entry(data=_normalize(user_input))
        defaults = dict(user_input or self.config_entry.options)
        return self.async_show_form(
            step_id="init", data_schema=_schema(defaults), errors=errors
        )
