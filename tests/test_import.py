"""Import des positions depuis l'historique (recorder)."""

from __future__ import annotations

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.components.recorder.common import (
    async_wait_recording_done,
)

from homeassistant.core import HomeAssistant

from custom_components.deplacements.const import CONF_ENTITIES, DOMAIN

from .helpers import HOME, WORK
from .test_init import OPTIONS, attrs, lerp


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(recorder_mock, enable_custom_integrations):
    """Le recorder doit être prêt avant Home Assistant."""
    yield


async def test_initial_import_from_recorder(hass: HomeAssistant, tmp_path, freezer) -> None:
    """À la première installation, l'historique existant est importé."""
    hass.config.config_dir = str(tmp_path)
    freezer.tick(-3 * 3600)
    for i in range(30):
        # Changements d'attributs seulement (l'état reste "not_home")
        hass.states.async_set("person.alice", "not_home", attrs(lerp(HOME, WORK, i / 29)))
        freezer.tick(60)
    await async_wait_recording_done(hass)

    entry = MockConfigEntry(domain=DOMAIN, data={}, options=OPTIONS)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    store = entry.runtime_data.store
    summary = await hass.async_add_executor_job(store.summary, "person.alice")
    assert summary["count"] == 30

    # Un nouvel import ne crée pas de doublons
    response = await hass.services.async_call(
        DOMAIN, "import_history", {}, blocking=True, return_response=True
    )
    assert response == {"imported": {"person.alice": 0}}
    assert entry.options[CONF_ENTITIES] == ["person.alice"]
