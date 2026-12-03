"""Déplacements : enregistre et visualise les déplacements des personnes."""

from __future__ import annotations

from datetime import date
import hashlib
from http import HTTPStatus
import logging
from pathlib import Path
from typing import Any

from aiohttp import web
import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import (
    KEY_HASS,
    KEY_HASS_USER,
    HomeAssistantView,
    StaticPathConfig,
)
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import ATTR_ENTITY_ID, Platform
from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse
from homeassistant.exceptions import ServiceValidationError, Unauthorized, UnknownUser
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

from .const import (
    DB_FILENAME,
    DOMAIN,
    GPX_URL,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_TITLE,
    PANEL_URL_PATH,
    PERIODS,
    SERVICE_DELETE_DATA,
    SERVICE_IMPORT_HISTORY,
    SERVICE_PURGE_BEFORE,
    STATIC_URL,
    VERSION,
)
from .manager import TrackManager
from .store import PointStore

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
PLATFORMS = [Platform.SENSOR]
FRONTEND_DIR = Path(__file__).parent / "frontend"
DATA_STATIC_REGISTERED = f"{DOMAIN}_static_registered"

type DeplacementsConfigEntry = ConfigEntry[TrackManager]


# ---------------------------------------------------------------- utilitaires
def get_manager(hass: HomeAssistant) -> TrackManager | None:
    """Gestionnaire de l'entrée chargée, s'il y en a une."""
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.state is ConfigEntryState.LOADED:
            return entry.runtime_data
    return None


def can_access(hass: HomeAssistant, user: Any, entity_id: str) -> bool:
    """Un administrateur voit tout ; un utilisateur seulement sa propre personne."""
    if user is None:
        return False
    if user.is_admin:
        return True
    if not entity_id.startswith("person."):
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.attributes.get("user_id") == user.id


def _panel_hash() -> str:
    digest = hashlib.sha1(usedforsecurity=False)
    for path in sorted(FRONTEND_DIR.glob("*.js")):
        digest.update(path.read_bytes())
    return digest.hexdigest()[:10]


# ---------------------------------------------------------------- configuration
async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Enregistre les commandes websocket, la vue GPX et les services."""
    websocket_api.async_register_command(hass, ws_config)
    websocket_api.async_register_command(hass, ws_view)
    websocket_api.async_register_command(hass, ws_heat)
    websocket_api.async_register_command(hass, ws_storage)
    websocket_api.async_register_command(hass, ws_purge)
    hass.http.register_view(GpxView())

    async def _import_history(call: ServiceCall) -> ServiceResponse:
        await _require_admin(hass, call)
        manager = _require_manager(hass)
        counts = await manager.async_import_history(
            call.data.get(ATTR_ENTITY_ID), call.data.get("days")
        )
        return {"imported": counts}

    async def _delete_data(call: ServiceCall) -> ServiceResponse:
        await _require_admin(hass, call)
        manager = _require_manager(hass)
        start: date = call.data["start"]
        end: date = call.data["end"]
        if end < start:
            raise ServiceValidationError(
                "La date de fin doit être postérieure à la date de début"
            )
        return await manager.async_delete(call.data.get(ATTR_ENTITY_ID), start, end)

    async def _purge_before(call: ServiceCall) -> ServiceResponse:
        await _require_admin(hass, call)
        manager = _require_manager(hass)
        return await manager.async_purge_before(
            call.data.get(ATTR_ENTITY_ID), call.data["date"]
        )

    hass.services.async_register(
        DOMAIN,
        SERVICE_IMPORT_HISTORY,
        _import_history,
        vol.Schema(
            {
                vol.Optional(ATTR_ENTITY_ID): cv.entity_ids,
                vol.Optional("days"): vol.All(vol.Coerce(int), vol.Range(min=1)),
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_DELETE_DATA,
        _delete_data,
        vol.Schema(
            {
                vol.Optional(ATTR_ENTITY_ID): cv.entity_ids,
                vol.Required("start"): cv.date,
                vol.Required("end"): cv.date,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_PURGE_BEFORE,
        _purge_before,
        vol.Schema(
            {
                vol.Optional(ATTR_ENTITY_ID): cv.entity_ids,
                vol.Required("date"): cv.date,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    return True


async def _require_admin(hass: HomeAssistant, call: ServiceCall) -> None:
    """Services réservés aux administrateurs (comme async_register_admin_service)."""
    if call.context.user_id:
        user = await hass.auth.async_get_user(call.context.user_id)
        if user is None:
            raise UnknownUser(context=call.context)
        if not user.is_admin:
            raise Unauthorized(context=call.context)


def _require_manager(hass: HomeAssistant) -> TrackManager:
    if (manager := get_manager(hass)) is None:
        raise ServiceValidationError("L'intégration Déplacements n'est pas chargée")
    return manager


async def async_setup_entry(hass: HomeAssistant, entry: DeplacementsConfigEntry) -> bool:
    """Démarre l'enregistrement et ajoute le panneau."""
    store = PointStore(hass.config.path(DB_FILENAME))
    await hass.async_add_executor_job(store.init)
    manager = TrackManager(hass, entry, store)
    entry.runtime_data = manager
    await manager.async_start()
    await _async_register_panel(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_update_listener))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: DeplacementsConfigEntry) -> bool:
    """Arrête l'enregistrement et retire le panneau."""
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unload_ok:
        entry.runtime_data.async_stop()
        frontend.async_remove_panel(hass, PANEL_URL_PATH, warn_if_unknown=False)
    return unload_ok


async def _async_update_listener(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def _async_register_panel(hass: HomeAssistant) -> None:
    if not hass.data.get(DATA_STATIC_REGISTERED):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL, str(FRONTEND_DIR), cache_headers=False)]
        )
        hass.data[DATA_STATIC_REGISTERED] = True
    version = await hass.async_add_executor_job(_panel_hash)
    # Un nom d'élément par version du panneau : après une mise à jour, Home
    # Assistant charge le nouveau code au lieu de réutiliser l'ancien en mémoire.
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=f"{PANEL_ELEMENT}-{version}",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        module_url=f"{STATIC_URL}/deplacements-panel.js?v={version}",
        embed_iframe=False,
        require_admin=False,
        config={"version": VERSION},
    )


# ---------------------------------------------------------------- websocket
@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/config"})
@websocket_api.async_response
async def ws_config(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Liste des entités consultables par l'utilisateur."""
    if (manager := get_manager(hass)) is None:
        connection.send_error(
            msg["id"], "not_loaded", "L'intégration Déplacements n'est pas chargée"
        )
        return
    allowed = [e for e in manager.entities if can_access(hass, connection.user, e)]
    connection.send_result(
        msg["id"],
        {"version": VERSION, "entities": await manager.async_entities_info(allowed)},
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/view",
        vol.Required("entity_id"): str,
        vol.Required("period"): vol.In(PERIODS),
        vol.Required("date"): str,
    }
)
@websocket_api.async_response
async def ws_view(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Données d'une période."""
    if (manager := get_manager(hass)) is None:
        connection.send_error(
            msg["id"], "not_loaded", "L'intégration Déplacements n'est pas chargée"
        )
        return
    entity_id = msg["entity_id"]
    if entity_id not in manager.entities or not can_access(
        hass, connection.user, entity_id
    ):
        connection.send_error(msg["id"], "not_found", "Entité inconnue ou non autorisée")
        return
    try:
        day = date.fromisoformat(msg["date"])
    except ValueError:
        connection.send_error(msg["id"], "invalid_format", "Date invalide")
        return
    result = await manager.async_view(entity_id, msg["period"], day)
    result["entity_id"] = entity_id
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/heat",
        vol.Required("entity_id"): str,
        vol.Required("period"): vol.In(PERIODS),
        vol.Required("date"): str,
        vol.Optional("lines", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_heat(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Carte de chaleur d'une période (jours de passage par cellule)."""
    if (manager := get_manager(hass)) is None:
        connection.send_error(
            msg["id"], "not_loaded", "L'intégration Déplacements n'est pas chargée"
        )
        return
    entity_id = msg["entity_id"]
    if entity_id not in manager.entities or not can_access(
        hass, connection.user, entity_id
    ):
        connection.send_error(msg["id"], "not_found", "Entité inconnue ou non autorisée")
        return
    try:
        day = date.fromisoformat(msg["date"])
    except ValueError:
        connection.send_error(msg["id"], "invalid_format", "Date invalide")
        return
    result = await manager.async_heat(entity_id, msg["period"], day, msg["lines"])
    result["entity_id"] = entity_id
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/storage"})
@websocket_api.async_response
async def ws_storage(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Volume des données (taille de la base réservée aux administrateurs)."""
    if (manager := get_manager(hass)) is None:
        connection.send_error(
            msg["id"], "not_loaded", "L'intégration Déplacements n'est pas chargée"
        )
        return
    allowed = [e for e in manager.entities if can_access(hass, connection.user, e)]
    info = await manager.async_storage_info(allowed)
    if not connection.user.is_admin:
        info.pop("size")
        info.pop("total_points")
    info["is_admin"] = connection.user.is_admin
    connection.send_result(msg["id"], info)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/purge",
        vol.Optional("entity_id"): vol.Any(str, None),
        vol.Required("before"): str,
        vol.Optional("dry_run", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_purge(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Supprime l'historique antérieur à une date (une entité ou toutes)."""
    if (manager := get_manager(hass)) is None:
        connection.send_error(
            msg["id"], "not_loaded", "L'intégration Déplacements n'est pas chargée"
        )
        return
    entity_id = msg.get("entity_id")
    if entity_id is not None and entity_id not in manager.entities:
        connection.send_error(msg["id"], "not_found", "Entité inconnue")
        return
    try:
        day = date.fromisoformat(msg["before"])
    except ValueError:
        connection.send_error(msg["id"], "invalid_format", "Date invalide")
        return
    targets = [entity_id] if entity_id else None
    if msg["dry_run"]:
        count = await manager.async_count_before(targets, day)
        connection.send_result(msg["id"], {"count": count})
        return
    result = await manager.async_purge_before(targets, day)
    connection.send_result(msg["id"], result)


# ---------------------------------------------------------------- export GPX
class GpxView(HomeAssistantView):
    """Téléchargement GPX (URL signée via auth/sign_path)."""

    url = GPX_URL
    name = "api:deplacements:gpx"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:
        """Renvoie le fichier GPX d'une période."""
        hass = request.app[KEY_HASS]
        user = request.get(KEY_HASS_USER)
        if (manager := get_manager(hass)) is None:
            return web.Response(status=HTTPStatus.NOT_FOUND)
        entity_id = request.query.get("entity_id", "")
        period = request.query.get("period", "day")
        try:
            day = date.fromisoformat(request.query.get("date", ""))
        except ValueError:
            return web.Response(status=HTTPStatus.BAD_REQUEST, text="Date invalide")
        if period not in PERIODS:
            return web.Response(status=HTTPStatus.BAD_REQUEST, text="Période invalide")
        if entity_id not in manager.entities or not can_access(hass, user, entity_id):
            return web.Response(status=HTTPStatus.NOT_FOUND)
        gpx = await manager.async_gpx(entity_id, period, day)
        filename = f"deplacements_{entity_id.split('.', 1)[-1]}_{period}_{day.isoformat()}.gpx"
        return web.Response(
            body=gpx.encode("utf-8"),
            content_type="application/gpx+xml",
            charset="utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
