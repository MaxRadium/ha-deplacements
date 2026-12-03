"""Tests d'intégration dans Home Assistant."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)

from homeassistant import config_entries
from homeassistant.components.frontend import DATA_PANELS
from homeassistant.components.http.auth import async_sign_path
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from custom_components.deplacements.const import (
    CONF_ENTITIES,
    CONF_MAX_ACCURACY,
    CONF_MIN_DISTANCE,
    CONF_RETENTION_DAYS,
    CONF_STOP_MIN_DURATION,
    CONF_STOP_RADIUS,
    DOMAIN,
)
from custom_components.deplacements.geo import haversine

from .helpers import HOME, WORK

COMMUTE = haversine(*HOME, *WORK)
OPTIONS = {
    CONF_ENTITIES: ["person.alice"],
    CONF_MAX_ACCURACY: 100,
    CONF_MIN_DISTANCE: 10,
    CONF_STOP_RADIUS: 100,
    CONF_STOP_MIN_DURATION: 10,
    CONF_RETENTION_DAYS: 0,
}


def attrs(pos, acc=10.0, **extra) -> dict[str, Any]:
    """Attributs d'une entité person."""
    return {
        "latitude": pos[0],
        "longitude": pos[1],
        "gps_accuracy": acc,
        "friendly_name": "Alice",
        **extra,
    }


def lerp(a, b, t):
    """Interpolation linéaire."""
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


@pytest.fixture
async def paris(hass: HomeAssistant, tmp_path):
    """Fuseau de Paris et base de données dans un dossier temporaire."""
    hass.config.config_dir = str(tmp_path)
    await hass.config.async_update(time_zone="Europe/Paris")
    hass.states.async_set(
        "zone.home",
        "0",
        {"latitude": HOME[0], "longitude": HOME[1], "radius": 100, "friendly_name": "Maison"},
    )
    hass.states.async_set(
        "zone.travail",
        "0",
        {"latitude": WORK[0], "longitude": WORK[1], "radius": 150, "friendly_name": "Travail"},
    )


async def _setup(hass: HomeAssistant, options=None) -> MockConfigEntry:
    entry = MockConfigEntry(
        domain=DOMAIN, title="Déplacements", data={}, options=options or OPTIONS
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    return entry


async def _drive(hass, freezer, start, end, steps=60, step_s=30, state="not_home"):
    for i in range(1, steps + 1):
        freezer.tick(step_s)
        hass.states.async_set("person.alice", state, attrs(lerp(start, end, i / steps), 8.0))
        await hass.async_block_till_done()


async def _flush_sensor(hass, freezer):
    freezer.tick(10)
    async_fire_time_changed(hass, dt_util.utcnow())
    await hass.async_block_till_done(wait_background_tasks=True)


async def test_config_flow(hass: HomeAssistant, paris) -> None:
    """Création via l'assistant, puis instance unique."""
    hass.states.async_set("person.alice", "home", attrs(HOME))
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM

    bad = await hass.config_entries.flow.async_configure(
        result["flow_id"], {**OPTIONS, CONF_ENTITIES: []}
    )
    assert bad["errors"] == {CONF_ENTITIES: "no_entities"}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {**OPTIONS, CONF_MAX_ACCURACY: 75.0}
    )
    await hass.async_block_till_done(wait_background_tasks=True)
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["result"].state is ConfigEntryState.LOADED
    assert result["options"][CONF_ENTITIES] == ["person.alice"]
    assert result["options"][CONF_MAX_ACCURACY] == 75

    again = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert again["type"] is FlowResultType.ABORT
    assert again["reason"] == "single_instance_allowed"


async def test_recording_views_sensor_gpx(
    hass: HomeAssistant,
    paris,
    freezer,
    hass_ws_client,
    hass_client,
    hass_client_no_auth,
    hass_access_token,
) -> None:
    """Enregistrement d'un trajet, vues websocket, capteur, panneau et GPX."""
    real_now = dt_util.utcnow()
    freezer.move_to("2026-11-30T06:00:00+00:00")  # 07:00 à Paris
    hass.states.async_set("person.alice", "home", attrs(HOME))
    entry = await _setup(hass)
    manager = entry.runtime_data

    # Panneau et fichiers statiques
    panel = hass.data[DATA_PANELS]["deplacements"]
    module_url = panel.config["_panel_custom"]["module_url"]
    assert module_url.startswith("/deplacements_static/deplacements-panel.js?v=")
    # Nom d'élément propre à la version du fichier (même empreinte que ?v=)
    assert panel.config["_panel_custom"]["name"] == "deplacements-panel-" + module_url.split("?v=")[1]
    client = await hass_client()
    resp = await client.get("/deplacements_static/leaflet/leaflet.css")
    assert resp.status == 200

    # Toujours à la maison : un changement d'attribut sans déplacement est ignoré...
    freezer.tick(60)
    hass.states.async_set("person.alice", "home", attrs(HOME, battery=90))
    await hass.async_block_till_done()
    # ... sauf toutes les 5 minutes (battement de cœur)
    freezer.tick(300)
    hass.states.async_set("person.alice", "home", attrs(HOME, battery=89))
    await hass.async_block_till_done()
    summary = await hass.async_add_executor_job(manager.store.summary, "person.alice")
    assert summary["count"] == 2
    freezer.tick(600)  # 16 min à la maison : c'est un arrêt (seuil 10 min)
    hass.states.async_set("person.alice", "home", attrs(HOME, battery=88))
    await hass.async_block_till_done()

    # Trajet maison → travail (30 min), puis travail, puis une position imprécise
    await _drive(hass, freezer, HOME, WORK)
    for i in range(6):
        freezer.tick(600)
        hass.states.async_set("person.alice", "Travail", attrs(WORK, 15.0, battery=80 - i))
        await hass.async_block_till_done()
    freezer.tick(60)
    hass.states.async_set("person.alice", "Travail", attrs((48.9, 2.3), 2000.0))
    await hass.async_block_till_done()
    await _flush_sensor(hass, freezer)

    # Capteur « distance aujourd'hui »
    registry = er.async_get(hass)
    sensor_id = registry.async_get_entity_id(
        "sensor", DOMAIN, "deplacements_person.alice_distance_today"
    )
    assert sensor_id == "sensor.distance_aujourd_hui_alice"
    state = hass.states.get(sensor_id)
    assert float(state.state) == pytest.approx(COMMUTE / 1000, rel=0.02)
    assert state.attributes["unit_of_measurement"] == "km"
    assert state.attributes["state_class"] == "total"
    assert state.attributes["arrets"] == 2

    # Retour à la date réelle (jetons d'authentification) : le 30/11 est passé.
    freezer.move_to(real_now)

    # Websocket : configuration
    ws = await hass_ws_client(hass)
    await ws.send_json_auto_id({"type": "deplacements/config"})
    msg = await ws.receive_json()
    assert msg["success"], msg
    [info] = msg["result"]["entities"]
    assert info["entity_id"] == "person.alice"
    assert info["name"] == "Alice"
    assert info["count"] > 60

    # Vue jour
    await ws.send_json_auto_id(
        {"type": "deplacements/view", "entity_id": "person.alice", "period": "day", "date": "2026-11-30"}
    )
    msg = await ws.receive_json()
    assert msg["success"], msg
    day = msg["result"]
    assert day["summary"]["distance"] == pytest.approx(COMMUTE, rel=0.02)
    assert [s["name"] for s in day["stops"]] == ["Maison", "Travail"]
    assert [t["type"] for t in day["timeline"]] == ["stop", "move", "stop"]
    assert len(day["path"]) > 60
    assert all(p[0] < 48.85 for p in day["path"])  # la position imprécise est exclue

    # Vues semaine / mois / année
    for period, ndays in (("week", 7), ("month", 30), ("year", 365)):
        await ws.send_json_auto_id(
            {"type": "deplacements/view", "entity_id": "person.alice", "period": period, "date": "2026-11-30"}
        )
        msg = await ws.receive_json()
        assert msg["success"], msg
        assert len(msg["result"]["days"]) == ndays
        assert msg["result"]["summary"]["distance"] == pytest.approx(COMMUTE, rel=0.02)
        assert msg["result"]["tracks"][0]["date"] == "2026-11-30"

    # Carte de chaleur
    await ws.send_json_auto_id(
        {"type": "deplacements/heat", "entity_id": "person.alice", "period": "week", "date": "2026-11-30"}
    )
    msg = await ws.receive_json()
    assert msg["success"], msg
    heat = msg["result"]
    assert heat["days"] >= 1 and heat["max"] >= 1
    assert len(heat["cells"]) > COMMUTE / heat["cell_m"]
    assert "lines" not in heat
    # Style « Traces » : une liste de polylignes par journée avec trajet
    await ws.send_json_auto_id(
        {"type": "deplacements/heat", "entity_id": "person.alice", "period": "week",
         "date": "2026-11-30", "lines": True}
    )
    msg = await ws.receive_json()
    assert msg["success"], msg
    lines = msg["result"]["lines"]
    assert len(lines) == heat["days"]
    assert all(len(line) >= 2 for day_lines in lines for line in day_lines)

    # Erreurs
    await ws.send_json_auto_id(
        {"type": "deplacements/view", "entity_id": "person.bob", "period": "day", "date": "2026-11-30"}
    )
    msg = await ws.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "not_found"
    await ws.send_json_auto_id(
        {"type": "deplacements/view", "entity_id": "person.alice", "period": "day", "date": "30/11"}
    )
    msg = await ws.receive_json()
    assert msg["error"]["code"] == "invalid_format"

    # Export GPX par URL signée
    refresh_token = hass.auth.async_validate_access_token(hass_access_token)
    path = "/api/deplacements/gpx?entity_id=person.alice&period=week&date=2026-11-30"
    signed = async_sign_path(
        hass, path, timedelta(minutes=1), refresh_token_id=refresh_token.id
    )
    anon = await hass_client_no_auth()
    assert (await anon.get(path)).status == 401
    resp = await anon.get(signed)
    assert resp.status == 200
    assert "attachment" in resp.headers["Content-Disposition"]
    body = await resp.text()
    assert body.count("<trkpt") > 60
    assert "2026-11-30" in body


async def test_non_admin_sees_only_own_person(
    hass: HomeAssistant,
    paris,
    hass_ws_client,
    hass_read_only_access_token,
    hass_read_only_user,
) -> None:
    """Un utilisateur non administrateur ne voit que sa propre personne."""
    hass.states.async_set("person.alice", "home", attrs(HOME))
    await _setup(hass)
    ws = await hass_ws_client(hass, hass_read_only_access_token)
    await ws.send_json_auto_id({"type": "deplacements/config"})
    assert (await ws.receive_json())["result"]["entities"] == []
    await ws.send_json_auto_id(
        {"type": "deplacements/view", "entity_id": "person.alice", "period": "day", "date": "2026-11-30"}
    )
    assert (await ws.receive_json())["error"]["code"] == "not_found"

    hass.states.async_set(
        "person.alice", "home", attrs(HOME, user_id=hass_read_only_user.id)
    )
    await ws.send_json_auto_id({"type": "deplacements/config"})
    result = (await ws.receive_json())["result"]
    assert [e["entity_id"] for e in result["entities"]] == ["person.alice"]


async def test_options_reload_and_unload(hass: HomeAssistant, paris, hass_ws_client) -> None:
    """Les options rechargent l'intégration ; le déchargement retire le panneau."""
    hass.states.async_set("person.alice", "home", attrs(HOME))
    hass.states.async_set(
        "device_tracker.phone_bob",
        "home",
        {"latitude": WORK[0], "longitude": WORK[1], "gps_accuracy": 5, "friendly_name": "Bob"},
    )
    entry = await _setup(hass)

    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {**OPTIONS, CONF_ENTITIES: ["person.alice", "device_tracker.phone_bob"]},
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.state is ConfigEntryState.LOADED
    assert entry.runtime_data.entities == ["person.alice", "device_tracker.phone_bob"]
    assert hass.states.get("sensor.distance_aujourd_hui_bob") is not None

    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    assert "deplacements" not in hass.data[DATA_PANELS]
    ws = await hass_ws_client(hass)
    await ws.send_json_auto_id({"type": "deplacements/config"})
    assert (await ws.receive_json())["error"]["code"] == "not_loaded"

    # Rechargement possible (chemins statiques déjà enregistrés)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert "deplacements" in hass.data[DATA_PANELS]


async def test_delete_data_service(hass: HomeAssistant, paris, freezer) -> None:
    """Suppression d'une période."""
    freezer.move_to("2026-11-30T06:00:00+00:00")
    hass.states.async_set("person.alice", "home", attrs(HOME))
    entry = await _setup(hass)
    await _drive(hass, freezer, HOME, WORK, steps=10)
    store = entry.runtime_data.store
    assert (await hass.async_add_executor_job(store.summary, "person.alice"))["count"] == 11

    response = await hass.services.async_call(
        DOMAIN,
        "delete_data",
        {"entity_id": "person.alice", "start": "2026-11-30", "end": "2026-11-30"},
        blocking=True,
        return_response=True,
    )
    assert response["deleted"] == 11
    assert response["size_after"] <= response["size_before"]
    assert (await hass.async_add_executor_job(store.summary, "person.alice"))["count"] == 0


async def test_services_admin_only(
    hass: HomeAssistant, paris, hass_read_only_user
) -> None:
    """Les services sont réservés aux administrateurs."""
    from homeassistant.core import Context
    from homeassistant.exceptions import Unauthorized

    hass.states.async_set("person.alice", "home", attrs(HOME))
    await _setup(hass)
    with pytest.raises(Unauthorized):
        await hass.services.async_call(
            DOMAIN,
            "delete_data",
            {"start": "2026-11-30", "end": "2026-11-30"},
            blocking=True,
            context=Context(user_id=hass_read_only_user.id),
        )


async def test_purge_before(
    hass: HomeAssistant,
    paris,
    freezer,
    hass_ws_client,
    hass_read_only_access_token,
) -> None:
    """Suppression de l'historique antérieur à une date (service et websocket)."""
    real_now = dt_util.utcnow()
    freezer.move_to("2026-11-28T08:00:00+00:00")
    hass.states.async_set("person.alice", "home", attrs(HOME))
    entry = await _setup(hass)
    store = entry.runtime_data.store
    for _ in range(3):  # 3 journées de trajets : 28, 29 et 30 novembre
        await _drive(hass, freezer, HOME, WORK, steps=30)  # ~50 km/h
        await _drive(hass, freezer, WORK, HOME, steps=30)
        freezer.tick(86400 - 1800)
    total = (await hass.async_add_executor_job(store.summary, "person.alice"))["count"]
    assert total == 181
    freezer.move_to(real_now)

    ws = await hass_ws_client(hass)
    # Taille de la base (administrateur)
    await ws.send_json_auto_id({"type": "deplacements/storage"})
    info = (await ws.receive_json())["result"]
    assert info["is_admin"] is True
    assert info["size"] > 0 and info["total_points"] == total
    assert info["entities"][0]["count"] == total

    # Simulation : rien n'est supprimé
    await ws.send_json_auto_id(
        {"type": "deplacements/purge", "entity_id": "person.alice", "before": "2026-11-30", "dry_run": True}
    )
    assert (await ws.receive_json())["result"] == {"count": 121}
    assert (await hass.async_add_executor_job(store.summary, "person.alice"))["count"] == total

    # Suppression réelle avant le 30/11 : seul le 30 reste
    await ws.send_json_auto_id(
        {"type": "deplacements/purge", "entity_id": None, "before": "2026-11-30"}
    )
    result = (await ws.receive_json())["result"]
    assert result["deleted"] == 121
    summary = await hass.async_add_executor_job(store.summary, "person.alice")
    assert summary["count"] == 60
    first_local = dt_util.as_local(dt_util.utc_from_timestamp(summary["first"]))
    assert first_local.date().isoformat() == "2026-11-30"

    # Le 30 est recalculé : la position de la veille n'existe plus, le tout
    # premier segment (maison → 1er point du 30) n'est donc plus compté.
    await ws.send_json_auto_id(
        {"type": "deplacements/view", "entity_id": "person.alice", "period": "day", "date": "2026-11-30"}
    )
    day = (await ws.receive_json())["result"]
    assert day["summary"]["distance"] == pytest.approx(2 * COMMUTE - COMMUTE / 30, rel=0.005)

    # Service équivalent
    response = await hass.services.async_call(
        DOMAIN, "purge_before", {"date": "2026-12-01"}, blocking=True, return_response=True
    )
    assert response["deleted"] == 60

    # Réservé aux administrateurs
    user_ws = await hass_ws_client(hass, hass_read_only_access_token)
    await user_ws.send_json_auto_id(
        {"type": "deplacements/purge", "before": "2026-12-01", "dry_run": True}
    )
    assert (await user_ws.receive_json())["error"]["code"] == "unauthorized"
    await user_ws.send_json_auto_id({"type": "deplacements/storage"})
    info = (await user_ws.receive_json())["result"]
    assert info["is_admin"] is False and "size" not in info
